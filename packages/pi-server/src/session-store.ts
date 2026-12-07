import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { buildLegacySessionContext, convertToLlm, type SessionTreeEntry } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type Message, type Tool } from "@earendil-works/pi-ai";
import {
	appendPiServerTreeHash,
	buildPiServerTreePrefixHashes,
	hashPiServerSessionEntries,
	hashPiServerStaticContext,
	hashPiServerTreeEntry,
} from "@earendil-works/pi-coding-agent/pi-server-protocol";
import { PiServerError, PiServerErrorCode } from "./error-codes.ts";

export interface SessionStaticContext {
	systemPrompt?: string;
	tools?: Tool[];
}

export interface SessionState {
	sessionId: string;
	staticContext: SessionStaticContext | undefined;
	staticContextHash: string;
	entries: SessionTreeEntry[];
	entriesById: Map<string, SessionTreeEntry>;
	leafId: string | null;
	treeHash: string;
	prefixHashes: string[];
	messages: Message[];
	revision: number;
	createdAt: number;
	updatedAt: number;
	persistenceChange: SessionPersistenceChange | undefined;
}

export interface SessionSummary {
	sessionId: string;
	staticContextHash: string;
	treeHash: string;
	messageCount: number;
	entryCount: number;
	leafId: string | null;
	revision: number;
	createdAt: number;
	updatedAt: number;
}

export interface PersistedSessionState {
	sessionId: string;
	staticContext: SessionStaticContext | undefined;
	entries: SessionTreeEntry[];
	leafId: string | null;
	revision: number;
	createdAt: number;
	updatedAt: number;
}

export type SessionPersistenceChange = { kind: "snapshot" } | { kind: "wal"; entries: SessionTreeEntry[] };

const sessions = new Map<string, SessionState>();

function hashStaticContext(ctx: SessionStaticContext | undefined): string {
	return hashPiServerStaticContext(ctx);
}

export function getOrCreateSession(sessionId: string): SessionState {
	let session = sessions.get(sessionId);
	if (!session) {
		const now = Date.now();
		session = {
			sessionId,
			staticContext: undefined,
			staticContextHash: "",
			entries: [],
			entriesById: new Map(),
			leafId: null,
			treeHash: hashPiServerSessionEntries([]),
			prefixHashes: buildPiServerTreePrefixHashes([]),
			messages: [],
			revision: 0,
			createdAt: now,
			updatedAt: now,
			persistenceChange: { kind: "snapshot" },
		};
		sessions.set(sessionId, session);
	}
	return session;
}

export function getSession(sessionId: string): SessionState | undefined {
	return sessions.get(sessionId);
}

export function hashSessionEntries(entries: SessionTreeEntry[]): string {
	return hashPiServerSessionEntries(entries);
}

export function listSessions(): SessionSummary[] {
	return Array.from(sessions.values())
		.map((session) => ({
			sessionId: session.sessionId,
			staticContextHash: session.staticContextHash,
			treeHash: session.treeHash,
			messageCount: session.messages.length,
			entryCount: session.entries.length,
			leafId: session.leafId,
			revision: session.revision,
			createdAt: session.createdAt,
			updatedAt: session.updatedAt,
		}))
		.sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId));
}

export function exportSessionState(session: SessionState): PersistedSessionState {
	return {
		sessionId: session.sessionId,
		staticContext: session.staticContext,
		entries: session.entries.map((entry) => ({ ...entry })),
		leafId: session.leafId,
		revision: session.revision,
		createdAt: session.createdAt,
		updatedAt: session.updatedAt,
	};
}

export function restoreSessionState(persisted: PersistedSessionState): SessionState {
	const entries = persisted.entries.map((entry) => ({ ...entry }));
	const entriesById = new Map(entries.map((entry) => [entry.id, entry]));
	assertValidLeaf(entriesById, persisted.leafId);
	const session: SessionState = {
		sessionId: persisted.sessionId,
		staticContext: persisted.staticContext,
		staticContextHash: hashStaticContext(persisted.staticContext),
		entries,
		entriesById,
		leafId: persisted.leafId,
		treeHash: hashSessionEntries(entries),
		prefixHashes: buildPiServerTreePrefixHashes(entries),
		messages: [],
		revision: persisted.revision,
		createdAt: persisted.createdAt,
		updatedAt: persisted.updatedAt,
		persistenceChange: undefined,
	};
	refreshActiveMessages(session);
	sessions.set(session.sessionId, session);
	return session;
}

export function setStaticContext(sessionId: string, context: SessionStaticContext): SessionState {
	const session = getOrCreateSession(sessionId);
	const newHash = hashStaticContext(context);
	if (session.staticContextHash === newHash) return session;
	session.staticContext = context;
	session.staticContextHash = newHash;
	session.revision++;
	session.updatedAt = Date.now();
	markWalPersistenceChange(session, []);
	return session;
}

export function getSessionBranch(session: SessionState): SessionTreeEntry[] {
	const branch: SessionTreeEntry[] = [];
	let current = session.leafId ? session.entriesById.get(session.leafId) : undefined;
	const seen = new Set<string>();
	while (current) {
		if (seen.has(current.id)) {
			throw new Error(`session tree contains a parent cycle at entry ${current.id}`);
		}
		seen.add(current.id);
		branch.push(current);
		current = current.parentId ? session.entriesById.get(current.parentId) : undefined;
	}
	branch.reverse();
	return branch;
}

function deriveActiveMessages(session: SessionState): Message[] {
	const branch = getSessionBranch(session);
	return convertToLlm(buildLegacySessionContext(branch).messages);
}

function refreshActiveMessages(session: SessionState): void {
	session.messages = deriveActiveMessages(session);
}

function refreshTreeHashes(session: SessionState): void {
	session.prefixHashes = buildPiServerTreePrefixHashes(session.entries);
	session.treeHash = session.prefixHashes[session.prefixHashes.length - 1];
}

function appendTreeHashes(session: SessionState, entries: SessionTreeEntry[]): void {
	for (const entry of entries) {
		session.treeHash = appendPiServerTreeHash(session.treeHash, hashPiServerTreeEntry(entry));
		session.prefixHashes.push(session.treeHash);
	}
}

function assertValidLeaf(entriesById: Map<string, SessionTreeEntry>, leafId: string | null): void {
	if (leafId === null) return;
	if (!entriesById.has(leafId)) {
		throw new PiServerError(`leafId ${leafId} does not exist in session tree`, PiServerErrorCode.LEAF_ID_NOT_FOUND, {
			leafId,
		});
	}
}

export function replaceSessionTree(
	sessionId: string,
	entries: SessionTreeEntry[],
	leafId: string | null,
): SessionState {
	const nextEntries = entries.map((entry) => ({ ...entry }));
	const nextById = new Map(nextEntries.map((entry) => [entry.id, entry]));
	assertValidLeaf(nextById, leafId);
	const session = getOrCreateSession(sessionId);
	session.entries = nextEntries;
	session.entriesById = nextById;
	session.leafId = leafId;
	refreshTreeHashes(session);
	session.revision++;
	session.updatedAt = Date.now();
	refreshActiveMessages(session);
	session.persistenceChange = { kind: "snapshot" };
	return session;
}

export function appendSessionEntries(
	sessionId: string,
	entries: SessionTreeEntry[],
	leafId: string | null,
): SessionState {
	const session = getOrCreateSession(sessionId);
	const stagedById = new Map<string, SessionTreeEntry>();
	const entriesToAppend: SessionTreeEntry[] = [];
	for (const entry of entries) {
		const knownEntry = session.entriesById.get(entry.id) ?? stagedById.get(entry.id);
		if (knownEntry) {
			if (!isDeepStrictEqual(knownEntry, entry)) {
				throw new PiServerError(`entry ${entry.id} already exists`, PiServerErrorCode.ENTRY_ALREADY_EXISTS, {
					entryId: entry.id,
				});
			}
			continue;
		}
		if (entry.parentId !== null && !session.entriesById.has(entry.parentId) && !stagedById.has(entry.parentId)) {
			throw new PiServerError(
				`parent entry ${entry.parentId} does not exist`,
				PiServerErrorCode.PARENT_ENTRY_NOT_FOUND,
				{ parentId: entry.parentId },
			);
		}
		const entryToAppend = { ...entry };
		entriesToAppend.push(entryToAppend);
		stagedById.set(entryToAppend.id, entryToAppend);
	}
	if (leafId !== null && !session.entriesById.has(leafId) && !stagedById.has(leafId)) {
		throw new PiServerError(`leafId ${leafId} does not exist in session tree`, PiServerErrorCode.LEAF_ID_NOT_FOUND, {
			leafId,
		});
	}
	if (entriesToAppend.length === 0 && session.leafId === leafId) {
		return session;
	}
	session.entries.push(...entriesToAppend);
	for (const entry of entriesToAppend) session.entriesById.set(entry.id, entry);
	session.leafId = leafId;
	appendTreeHashes(session, entriesToAppend);
	session.revision++;
	session.updatedAt = Date.now();
	refreshActiveMessages(session);
	markWalPersistenceChange(session, entriesToAppend);
	return session;
}

export function switchSessionLeaf(sessionId: string, leafId: string | null): SessionState {
	const session = getOrCreateSession(sessionId);
	assertValidLeaf(session.entriesById, leafId);
	session.leafId = leafId;
	session.revision++;
	session.updatedAt = Date.now();
	refreshActiveMessages(session);
	markWalPersistenceChange(session, []);
	return session;
}

export function appendCompactionEntry(
	sessionId: string,
	compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number; details?: unknown },
): { session: SessionState; entry: SessionTreeEntry } {
	const session = getOrCreateSession(sessionId);
	const timestamp = new Date().toISOString();
	const systemMessage = getCurrentSystemMessage(buildLegacySessionContext(getSessionBranch(session)).messages);
	const entry: SessionTreeEntry = {
		type: "compaction",
		id: randomUUID(),
		parentId: session.leafId,
		timestamp,
		summary: compaction.summary,
		firstKeptEntryId: compaction.firstKeptEntryId,
		tokensBefore: compaction.tokensBefore,
		details: compaction.details,
		...(systemMessage ? { systemMessage: { ...systemMessage, timestamp: new Date(timestamp).getTime() } } : {}),
	};
	session.entries.push(entry);
	session.entriesById.set(entry.id, entry);
	session.leafId = entry.id;
	appendTreeHashes(session, [entry]);
	session.revision++;
	session.updatedAt = Date.now();
	refreshActiveMessages(session);
	markWalPersistenceChange(session, [entry]);
	return { session, entry };
}

export function deleteSession(sessionId: string): boolean {
	return sessions.delete(sessionId);
}

export function clearAllSessions(): void {
	sessions.clear();
}

function markWalPersistenceChange(session: SessionState, entries: SessionTreeEntry[]): void {
	if (session.persistenceChange?.kind === "snapshot") return;
	session.persistenceChange = {
		kind: "wal",
		entries: [...(session.persistenceChange?.entries ?? []), ...entries.map((entry) => ({ ...entry }))],
	};
}

export function markSessionPersisted(session: SessionState): void {
	session.persistenceChange = undefined;
}
