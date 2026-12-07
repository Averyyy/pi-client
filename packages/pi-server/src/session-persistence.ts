import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, truncateSync } from "node:fs";
import { appendFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SessionTreeEntry } from "@earendil-works/pi-agent-core";
import {
	exportSessionState,
	markSessionPersisted,
	type PersistedSessionState,
	restoreSessionState,
	type SessionState,
	type SessionStaticContext,
} from "./session-store.ts";

const PERSISTED_SESSION_VERSION = 1;
const WAL_SNAPSHOT_INTERVAL = 32;
const REPLACE_RETRY_DELAYS_MS = [25, 50, 100, 200, 400];

interface PersistedSessionFile {
	version: 1;
	session: PersistedSessionState;
}

interface PersistedSessionWalRecord {
	version: 1;
	sessionId: string;
	baseEntryCount: number;
	entries: SessionTreeEntry[];
	leafId: string | null;
	revision: number;
	updatedAt: number;
	staticContext: SessionStaticContext | undefined;
}

interface PersistedSessionMeta {
	entryCount: number;
	walRecords: number;
}

const persistedSessions = new Map<string, PersistedSessionMeta>();
const writeQueues = new Map<string, Promise<void>>();
const generations = new Map<string, number>();
const ensuredDirs = new Set<string>();

function sessionFileName(sessionId: string): string {
	return `${createHash("sha256").update(sessionId).digest("hex")}.json`;
}

function sessionPath(sessionStoreDir: string, sessionId: string): string {
	return join(sessionStoreDir, sessionFileName(sessionId));
}

function walPath(sessionStoreDir: string, sessionId: string): string {
	return `${sessionPath(sessionStoreDir, sessionId)}.wal`;
}

function persistedSessionKey(sessionStoreDir: string, sessionId: string): string {
	return `${sessionStoreDir}\0${sessionId}`;
}

function enqueuePersistence(key: string, task: () => Promise<void>): Promise<void> {
	const previous = writeQueues.get(key) ?? Promise.resolve();
	const op = previous.then(task);
	const settled = op
		.then(
			() => {},
			() => {},
		)
		.finally(() => {
			if (writeQueues.get(key) === settled) {
				writeQueues.delete(key);
			}
		});
	writeQueues.set(key, settled);
	return op;
}

async function ensureDir(sessionStoreDir: string): Promise<void> {
	if (ensuredDirs.has(sessionStoreDir)) return;
	await mkdir(sessionStoreDir, { recursive: true });
	ensuredDirs.add(sessionStoreDir);
}

function isRetryableRenameError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as NodeJS.ErrnoException).code;
	return process.platform === "win32" && code === "EPERM";
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function replaceFile(sourcePath: string, targetPath: string): Promise<void> {
	for (let attempt = 0; attempt <= REPLACE_RETRY_DELAYS_MS.length; attempt++) {
		try {
			await rename(sourcePath, targetPath);
			return;
		} catch (error) {
			if (!isRetryableRenameError(error) || attempt === REPLACE_RETRY_DELAYS_MS.length) {
				throw error;
			}
			await delay(REPLACE_RETRY_DELAYS_MS[attempt]);
		}
	}
}

function parsePersistedSessionFile(raw: string, sourcePath: string): PersistedSessionFile {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new Error(`Persisted session file contains invalid JSON: ${sourcePath}`, { cause: error });
	}
	const file = parsed as Partial<PersistedSessionFile>;
	if (!file || typeof file !== "object" || file.version !== PERSISTED_SESSION_VERSION || !file.session?.sessionId) {
		throw new Error(`Unsupported persisted session file in ${sourcePath}`);
	}
	return file as PersistedSessionFile;
}

class PersistedSessionWalSyntaxError extends Error {
	constructor(sourcePath: string, lineNumber: number, cause: unknown) {
		super(`Persisted session WAL contains invalid JSON: ${sourcePath}:${lineNumber}`, { cause });
		this.name = "PersistedSessionWalSyntaxError";
	}
}

function parseWalLine(raw: string, sourcePath: string, lineNumber: number): PersistedSessionWalRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		throw new PersistedSessionWalSyntaxError(sourcePath, lineNumber, error);
	}
	const record = parsed as Partial<PersistedSessionWalRecord>;
	if (!record || typeof record !== "object" || record.version !== PERSISTED_SESSION_VERSION || !record.sessionId) {
		throw new Error(`Unsupported persisted session WAL version in ${sourcePath}:${lineNumber}`);
	}
	return record as PersistedSessionWalRecord;
}

function applyWalRecord(session: PersistedSessionState, record: PersistedSessionWalRecord): void {
	if (record.sessionId !== session.sessionId) {
		throw new Error(`Persisted session WAL sessionId does not match snapshot: ${record.sessionId}`);
	}
	if (record.revision <= session.revision) return;
	if (record.baseEntryCount < session.entries.length) {
		throw new Error(`Persisted session WAL overlaps snapshot for ${record.sessionId}`);
	}
	if (record.baseEntryCount !== session.entries.length) {
		throw new Error(`Persisted session WAL has a gap for ${record.sessionId}`);
	}
	session.entries.push(...record.entries.map((entry) => ({ ...entry })));
	session.leafId = record.leafId;
	session.revision = record.revision;
	session.updatedAt = record.updatedAt;
	session.staticContext = record.staticContext;
}

function applyPersistedWal(sessionStoreDir: string, session: PersistedSessionState): number {
	const filePath = walPath(sessionStoreDir, session.sessionId);
	if (!existsSync(filePath)) return 0;
	const lines = readFileSync(filePath, "utf-8").split("\n");
	let applied = 0;
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue;
		try {
			applyWalRecord(session, parseWalLine(line, filePath, index + 1));
			applied++;
		} catch (error) {
			const isPhysicalTail = lines.slice(index + 1).every((remainingLine) => !remainingLine.trim());
			if (isPhysicalTail && error instanceof PersistedSessionWalSyntaxError) {
				const prefix = lines.slice(0, index).join("\n");
				const truncateAt = Buffer.byteLength(prefix, "utf8") + (index > 0 ? 1 : 0);
				truncateSync(filePath, truncateAt);
				console.warn(`Discarding torn WAL tail line at ${filePath}:${index + 1}`);
				break;
			}
			throw error;
		}
	}
	return applied;
}

export function loadPersistedSessions(sessionStoreDir: string): void {
	if (!existsSync(sessionStoreDir)) return;
	const entries = readdirSync(sessionStoreDir, { withFileTypes: true });
	for (const entry of entries) {
		if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
		const filePath = join(sessionStoreDir, entry.name);
		try {
			const persisted = parsePersistedSessionFile(readFileSync(filePath, "utf-8"), filePath);
			const expectedFileName = sessionFileName(persisted.session.sessionId);
			if (entry.name !== expectedFileName) {
				throw new Error(`Persisted session file name does not match sessionId: ${filePath}`);
			}
			const walRecords = applyPersistedWal(sessionStoreDir, persisted.session);
			restoreSessionState(persisted.session);
			persistedSessions.set(persistedSessionKey(sessionStoreDir, persisted.session.sessionId), {
				entryCount: persisted.session.entries.length,
				walRecords,
			});
		} catch (error) {
			console.error(`Failed to load session from ${filePath}, skipping:`, error);
		}
	}
}

export function savePersistedSession(sessionStoreDir: string, session: SessionState): Promise<void> {
	const key = persistedSessionKey(sessionStoreDir, session.sessionId);
	const meta = persistedSessions.get(key);
	if (meta && !session.persistenceChange) return Promise.resolve();

	const gen = generations.get(key) ?? 0;
	if (!meta || session.persistenceChange?.kind === "snapshot" || meta.walRecords >= WAL_SNAPSHOT_INTERVAL) {
		const payload = JSON.stringify({
			version: PERSISTED_SESSION_VERSION,
			session: exportSessionState(session),
		} satisfies PersistedSessionFile);
		const filePath = sessionPath(sessionStoreDir, session.sessionId);
		const walFile = walPath(sessionStoreDir, session.sessionId);
		persistedSessions.set(key, { entryCount: session.entries.length, walRecords: 0 });
		markSessionPersisted(session);
		return enqueuePersistence(key, async () => {
			if ((generations.get(key) ?? 0) !== gen) return;
			await ensureDir(sessionStoreDir);
			const tempPath = `${filePath}.${randomUUID()}.tmp`;
			try {
				await writeFile(tempPath, payload, "utf-8");
				await replaceFile(tempPath, filePath);
				await rm(walFile, { force: true });
			} catch (error) {
				await rm(tempPath, { force: true });
				throw error;
			}
		});
	}

	const walLine = `${JSON.stringify({
		version: PERSISTED_SESSION_VERSION,
		sessionId: session.sessionId,
		baseEntryCount: meta.entryCount,
		entries: session.persistenceChange?.kind === "wal" ? session.persistenceChange.entries : [],
		leafId: session.leafId,
		revision: session.revision,
		updatedAt: session.updatedAt,
		staticContext: session.staticContext,
	} satisfies PersistedSessionWalRecord)}\n`;
	const walFile = walPath(sessionStoreDir, session.sessionId);
	persistedSessions.set(key, { entryCount: session.entries.length, walRecords: meta.walRecords + 1 });
	markSessionPersisted(session);
	return enqueuePersistence(key, async () => {
		if ((generations.get(key) ?? 0) !== gen) return;
		await ensureDir(sessionStoreDir);
		await appendFile(walFile, walLine, "utf-8");
	});
}

export function deletePersistedSession(sessionStoreDir: string, sessionId: string): Promise<void> {
	const key = persistedSessionKey(sessionStoreDir, sessionId);
	generations.set(key, (generations.get(key) ?? 0) + 1);
	persistedSessions.delete(key);
	const filePath = sessionPath(sessionStoreDir, sessionId);
	const walFile = walPath(sessionStoreDir, sessionId);
	return enqueuePersistence(key, async () => {
		await rm(filePath, { force: true });
		await rm(walFile, { force: true });
	});
}

export async function flushPersistedSessions(): Promise<void> {
	while (writeQueues.size > 0) {
		await Promise.all([...writeQueues.values()]);
	}
}
