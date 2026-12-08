import { randomUUID } from "node:crypto";
import {
	existsSync,
	promises as fs,
	readdirSync,
	readFileSync,
	renameSync,
	statSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { SessionTreeEntry } from "@earendil-works/pi-agent-core";
import { getCurrentSystemMessage, type TextSignatureV1 } from "@earendil-works/pi-ai";
import { getSession, getSessionBranch, listSessions, type SessionState } from "./session-store.ts";
import type {
	ObserverSubagent,
	ObserverUpdate,
	ThreadSummary,
	ViewerCatalog,
	ViewerContent,
	ViewerMessage,
	ViewerProject,
	ViewerRound,
	ViewerSubagent,
	ViewerThread,
	ViewerUpdate,
} from "./viewer-types.ts";

interface RoundOffset {
	id: string;
	start: number;
	end: number;
}
interface StoredThread {
	fileId: string;
	logId: string;
	thread: ViewerThread;
	serverLastActiveAt: number | null;
	rounds: RoundOffset[];
	length: number;
	subagents?: ObserverSubagent[];
}

interface ProjectIndex {
	project: ViewerProject;
	threads: ThreadSummary[];
}

function latestActivity(left: number | null, right: number | null): number | null {
	return left === null ? right : right === null ? left : Math.max(left, right);
}

function messageActivity(messages: ViewerMessage[]): number | null {
	let lastActiveAt: number | null = null;
	for (const message of messages)
		if (message.role !== "system") lastActiveAt = latestActivity(lastActiveAt, message.timestamp);
	return lastActiveAt;
}

function browserMessage(message: ViewerMessage): ViewerMessage {
	return message.role === "toolResult" || message.role === "bashExecution"
		? { ...message, content: [], contentDeferred: true }
		: message;
}

function compareThreads(
	left: Pick<ThreadSummary, "id" | "lastActiveAt">,
	right: Pick<ThreadSummary, "id" | "lastActiveAt">,
): number {
	return (right.lastActiveAt ?? -Infinity) - (left.lastActiveAt ?? -Infinity) || left.id.localeCompare(right.id);
}

function threadOffset(
	threads: ThreadSummary[],
	target: Pick<ThreadSummary, "id" | "lastActiveAt">,
	after = false,
): number {
	let start = 0;
	let end = threads.length;
	while (start < end) {
		const middle = (start + end) >>> 1;
		const order = compareThreads(threads[middle], target);
		if (order < 0 || (after && order === 0)) start = middle + 1;
		else end = middle;
	}
	return start;
}

function normalizeProjectPath(path: string): string {
	return path.replaceAll("\\", "/");
}

function staticPromptCwd(prompt: string): string | undefined {
	const legacy = /\r?\nCurrent working directory: ([^\r\n]+)(?:\r?\n)*$/.exec(prompt)?.[1];
	if (legacy !== undefined) return legacy;
	const sections: string[] = [];
	let cwd: string | undefined;
	let cwdStart = 0;
	let cwdCount = 0;
	for (const tag of prompt.matchAll(/^<(\/?)([a-z][a-z0-9_-]*)(?:[ \t][^<>\r\n]*)?>\r?$/gm)) {
		const name = tag[2];
		if (tag[1] === "") {
			if (sections.length === 0 && name === "cwd") {
				if (tag[0].trimEnd() !== "<cwd>") return undefined;
				cwdCount++;
				cwdStart = tag.index + tag[0].length;
			}
			if (!tag[0].trimEnd().endsWith("/>")) sections.push(name);
		} else {
			if (sections.pop() !== name) return undefined;
			if (sections.length === 0 && name === "cwd")
				cwd = /^\r?\n([^\r\n]+)\r?\n$/.exec(prompt.slice(cwdStart, tag.index))?.[1];
		}
	}
	if (sections.length > 0 || cwdCount > 1) return undefined;
	return cwdCount === 1 ? cwd : undefined;
}

export class ViewerStore {
	private readonly directory: string;
	private readonly threads = new Map<string, StoredThread>();
	private readonly observers = new Map<string, { id: string; sequence: number }>();
	private readonly parents = new Map<string, Set<string>>();
	private readonly indexedSubagents = new Map<string, ObserverSubagent[]>();
	private readonly archiveMetadata = new Map<
		string,
		{
			revision: number;
			title: string | undefined;
			cwd: string | null;
			lastActiveAt: number | null;
			subagents?: ObserverSubagent[];
		}
	>();
	private readonly listeners = new Map<string, Set<(update: ViewerUpdate) => void>>();
	private readonly catalogEpoch = randomUUID();
	private catalogSequence = 0;
	private catalogInitialized = false;
	private catalog: ViewerCatalog | undefined;
	private readonly indexedSummaries = new Map<string, ThreadSummary>();
	private readonly projectIndex = new Map<string, ProjectIndex>();
	private readonly running = new Map<string, ThreadSummary>();
	readonly catalogListeners = new Set<() => void>();
	readonly removedListeners = new Set<(id: string) => void>();
	readonly watchStartListeners = new Set<(id: string) => void>();
	private readonly pendingOperations = new Map<string, Promise<unknown>>();
	private dirReady = false;

	constructor(sessionStoreDir: string) {
		this.directory = join(sessionStoreDir, ".viewer", "threads");
		if (!existsSync(this.directory)) return;
		for (const file of readdirSync(this.directory)) {
			if (!/^[a-f0-9-]+\.json$/.test(file)) continue;
			const stored = JSON.parse(readFileSync(join(this.directory, file), "utf8")) as StoredThread & {
				thread: { updatedAt?: number };
			};
			const log = join(this.directory, `${stored.logId}.jsonl`);
			if (statSync(log).size < stored.length) throw new Error("Viewer log is shorter than committed index");
			truncateSync(log, stored.length);
			if (stored.thread.status === "running") stored.thread.status = "unknown";
			stored.thread.live = { message: null, tools: [] };
			if (stored.serverLastActiveAt === undefined) {
				const lines = readFileSync(log, "utf8").trimEnd();
				const session = getSession(stored.thread.id);
				stored.serverLastActiveAt = latestActivity(
					session ? this.sessionMetadata(session).lastActiveAt : null,
					messageActivity(lines ? lines.split("\n").map((line) => JSON.parse(line) as ViewerMessage) : []),
				);
				stored.thread.lastActiveAt = stored.serverLastActiveAt;
				delete stored.thread.updatedAt;
				const path = join(this.directory, `${stored.fileId}.json`);
				writeFileSync(`${path}.tmp`, this.serialize(stored));
				renameSync(`${path}.tmp`, path);
			}
			this.threads.set(stored.thread.id, stored);
			this.indexSubagents(stored.thread.id, stored.subagents ?? []);
		}
	}

	projects(): ViewerCatalog {
		this.initializeCatalog();
		this.catalog ??= {
			projects: [...this.projectIndex.values()].map(({ project }) => project).sort(compareThreads),
			running: [...this.running.values()].sort(compareThreads),
			revision: `${this.catalogEpoch}:${this.catalogSequence}`,
		};
		return this.catalog;
	}

	projectThreadIds(project: string): string[] {
		const ids = new Set([...listSessions().map((session) => session.sessionId), ...this.threads.keys()]);
		return [...ids]
			.map((id) => this.summary(id)!)
			.filter((summary) => summary.projectId === project)
			.sort(compareThreads)
			.map((summary) => summary.id);
	}

	page(project: string, cursor: string | null): { threads: ThreadSummary[]; nextCursor: string | null } {
		this.initializeCatalog();
		const threads = this.projectIndex.get(project)?.threads ?? [];
		let start = 0;
		if (cursor !== null) {
			const anchor = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as {
				id: string;
				lastActiveAt: number | null;
			};
			if (
				typeof anchor.id !== "string" ||
				(anchor.lastActiveAt !== null &&
					(typeof anchor.lastActiveAt !== "number" || !Number.isFinite(anchor.lastActiveAt)))
			)
				throw new Error("Invalid pagination cursor");
			start = threadOffset(threads, anchor, true);
		}
		const page = threads.slice(start, start + 5);
		const last = page.at(-1);
		return {
			threads: page,
			nextCursor:
				threads.length > start + 5 && last
					? Buffer.from(JSON.stringify({ id: last.id, lastActiveAt: last.lastActiveAt })).toString("base64url")
					: null,
		};
	}

	get(id: string): ViewerThread | undefined {
		const summary = this.summary(id);
		if (!summary) return undefined;
		const stored = this.threads.get(id);
		const session = getSession(id);
		const relations = this.subagentRelations(id);
		if (stored?.subagents === undefined && relations) this.indexSubagents(id, relations);
		const subagents = relations?.flatMap((relation): ViewerSubagent[] => {
			const child = this.summary(relation.sessionId);
			if (!child) return [];
			const active = relation.taskStatus === "queued" || relation.taskStatus === "running";
			return [
				{
					id: child.id,
					title: relation.title,
					status: child.status,
					taskStatus: relation.taskStatus,
					lifecycle: active ? "active" : "completed",
					...(!active
						? ({
								outcome:
									relation.taskStatus === "error"
										? "failed"
										: relation.taskStatus === "stopped" || relation.taskStatus === "aborted"
											? "aborted"
											: "completed",
							} as const)
						: {}),
				},
			];
		});
		return {
			...summary,
			legacy: !stored || (stored.length === 0 && Boolean(session?.entries.length)),
			live: stored
				? {
						message: stored.thread.live.message,
						tools: stored.thread.live.tools.map((tool) => ({ ...tool })),
					}
				: { message: null, tools: [] },
			...(subagents !== undefined ? { subagents } : {}),
		};
	}

	recordActivity(id: string): void {
		let stored = this.threads.get(id);
		let initialLog: string | undefined;
		if (!stored) {
			stored = this.createThread(id, null);
			this.threads.set(id, stored);
			initialLog = join(this.directory, `${stored.logId}.jsonl`);
		}
		stored.serverLastActiveAt = Date.now();
		stored.thread.lastActiveAt = stored.serverLastActiveAt;
		void this.enqueue(id, async () => {
			await this.ensureDir();
			const committed = this.threads.get(id);
			if (initialLog && committed?.logId === stored.logId) await fs.writeFile(initialLog, "");
			if (committed) {
				await this.persist(committed);
				await this.emit(committed);
			}
		}).catch((error: unknown) => {
			console.error(`Failed to persist viewer activity for session ${id}:`, error);
		});
	}

	async flush(): Promise<void> {
		while (this.pendingOperations.size) await Promise.allSettled(this.pendingOperations.values());
	}

	refreshSession(id: string): Promise<void> {
		return this.enqueue(id, async () => {
			const session = getSession(id);
			const changedChildren =
				session && this.threads.get(id)?.subagents === undefined
					? this.indexSubagents(id, this.sessionMetadata(session).subagents ?? [], false)
					: [];
			const ancestors = this.ancestors(id);
			this.refreshCatalogEntries([id, ...changedChildren, ...ancestors]);
			const listeners = this.listeners.get(id);
			if (listeners?.size) {
				const thread = this.get(id);
				if (thread) {
					const update: ViewerUpdate = {
						thread,
						replace: true,
						refresh: true,
						...(await this.readThreadRounds(id, null)),
					};
					for (const listener of listeners) listener(update);
				}
			}
			this.emitAncestors(ancestors);
		});
	}

	hasListeners(id: string): boolean {
		return (this.listeners.get(id)?.size ?? 0) > 0;
	}

	subscribe(id: string, listener: (update: ViewerUpdate) => void): () => void {
		let listeners = this.listeners.get(id);
		const startedWatching = !listeners || listeners.size === 0;
		if (!listeners) {
			listeners = new Set();
			this.listeners.set(id, listeners);
		}
		listeners.add(listener);
		if (startedWatching) {
			for (const onWatchStart of this.watchStartListeners) onWatchStart(id);
		}
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0) this.listeners.delete(id);
		};
	}

	subscribeWithSnapshot(id: string, listener: (update: ViewerUpdate) => void): Promise<() => void> {
		return this.enqueue(id, async () => {
			const rounds = await this.readThreadRounds(id, null);
			const thread = this.get(id)!;
			const unsubscribe = this.subscribe(id, listener);
			listener({ thread, replace: true, refresh: true, ...rounds });
			return unsubscribe;
		});
	}

	remove(id: string): Promise<void> {
		return this.enqueue(id, async () => {
			this.observers.delete(id);
			const stored = this.threads.get(id);
			if (stored) {
				await fs.rm(join(this.directory, `${stored.fileId}.json`), { force: true });
				await fs.rm(join(this.directory, `${stored.logId}.jsonl`), { force: true });
				this.threads.delete(id);
			}
			const changedChildren = this.indexSubagents(id, [], false);
			const ancestors = this.ancestors(id);
			this.archiveMetadata.delete(id);
			for (const listener of this.removedListeners) listener(id);
			this.refreshCatalogEntries([id, ...changedChildren, ...ancestors], id);
			this.emitAncestors(ancestors);
			this.indexedSubagents.delete(id);
		});
	}

	rounds(id: string, before: string | null): Promise<{ rounds: ViewerRound[]; nextCursor: string | null }> {
		return this.enqueue(id, () => this.readThreadRounds(id, before));
	}

	private async readThreadRounds(
		id: string,
		before: string | null,
	): Promise<{ rounds: ViewerRound[]; nextCursor: string | null }> {
		const stored = this.threads.get(id);
		const session = getSession(id);
		if (!stored || (stored.length === 0 && session?.entries.length)) {
			if (!session) throw new Error("Thread not found");
			const branch = getSessionBranch(session).filter(
				(entry): entry is Extract<SessionTreeEntry, { type: "message" }> =>
					entry.type === "message" && entry.message.role !== "system",
			);
			const boundaries: { id: string; offset: number }[] = [];
			for (const [offset, entry] of branch.entries()) {
				if (!boundaries.length || (entry.message as Record<string, unknown>).role === "user")
					boundaries.push({ id: entry.id, offset });
			}
			const end = before === null ? boundaries.length : this.roundCursor(before, boundaries);
			const start = Math.max(0, end - 5);
			const rounds: ViewerRound[] = boundaries.slice(start, end).map((boundary, index) => ({
				id: boundary.id,
				messages: branch
					.slice(boundary.offset, boundaries[start + index + 1]?.offset ?? branch.length)
					.map((entry) =>
						projectMessage({
							...(entry.message as Record<string, unknown>),
							id: entry.id,
							timestamp: new Date(entry.timestamp).getTime(),
						}),
					)
					.map(browserMessage),
			}));
			return { rounds, nextCursor: start > 0 ? boundaries[start].id : null };
		}
		const end = before === null ? stored.rounds.length : this.roundCursor(before, stored.rounds);
		const start = Math.max(0, end - 5);
		const offsets = stored.rounds.slice(start, end);
		const rounds = (await this.readRounds(stored, offsets)).map((round) => ({
			...round,
			messages: round.messages.map(browserMessage),
		}));
		return { rounds, nextCursor: start > 0 ? stored.rounds[start].id : null };
	}

	message(id: string, roundId: string, messageId: string): Promise<ViewerMessage | undefined> {
		return this.enqueue(id, () => this.readThreadMessage(id, roundId, messageId));
	}

	private async readThreadMessage(id: string, roundId: string, messageId: string): Promise<ViewerMessage | undefined> {
		const stored = this.threads.get(id);
		const session = getSession(id);
		if (!stored || (stored.length === 0 && session?.entries.length)) {
			if (!session) return undefined;
			let currentRound: string | undefined;
			for (const entry of getSessionBranch(session)) {
				if (entry.type !== "message" || entry.message.role === "system") continue;
				if (currentRound === undefined || entry.message.role === "user") currentRound = entry.id;
				if (entry.id === messageId && currentRound === roundId)
					return projectMessage({ ...entry.message, id: entry.id, timestamp: Date.parse(entry.timestamp) });
			}
			return undefined;
		}
		const round = stored.rounds.find((round) => round.id === roundId);
		return round
			? (await this.readRounds(stored, [round]))[0].messages.find((message) => message.id === messageId)
			: undefined;
	}

	private async readRounds(stored: StoredThread, rounds: RoundOffset[]): Promise<ViewerRound[]> {
		if (rounds.length === 0) return [];
		const file = await fs.open(join(this.directory, `${stored.logId}.jsonl`), "r");
		try {
			const result: ViewerRound[] = [];
			for (const round of rounds) {
				const buffer = Buffer.alloc(round.end - round.start);
				await file.read(buffer, 0, buffer.length, round.start);
				result.push({
					id: round.id,
					messages: buffer
						.toString("utf8")
						.trimEnd()
						.split("\n")
						.map((line) => JSON.parse(line) as ViewerMessage),
				});
			}
			return result;
		} finally {
			await file.close();
		}
	}

	update(body: ObserverUpdate, isDeleted?: () => boolean): Promise<void> {
		return this.enqueue(body.sessionId, async () => {
			if (isDeleted?.()) throw new Error("Observer session deleted");
			const committed = this.threads.get(body.sessionId);
			if (!committed && !getSession(body.sessionId) && !body.create) throw new Error("Observer session deleted");
			const observer = this.observers.get(body.sessionId);
			if (observer?.id !== body.observerId && body.replace === undefined)
				throw new Error("Observer snapshot required");
			if (observer?.id === body.observerId && body.sequence <= observer.sequence) return;
			const created = !committed;
			if (!committed && (!body.replace || !body.cwd))
				throw new Error("First observer update requires cwd and replace");
			const stored = committed
				? {
						...committed,
						thread: { ...committed.thread },
						rounds: body.append?.length ? committed.rounds.map((round) => ({ ...round })) : committed.rounds,
					}
				: this.createThread(body.sessionId, body.cwd!, body.title);
			const metadataChanged =
				(body.cwd !== undefined && body.cwd !== stored.thread.cwd) ||
				(body.title !== undefined && body.title !== stored.thread.title);
			const statusChanged = body.status !== undefined && body.status !== stored.thread.status;
			if (body.cwd !== undefined) {
				stored.thread.cwd = body.cwd;
				stored.thread.projectId = body.cwd;
			}
			if (body.title !== undefined) stored.thread.title = body.title;
			if (body.status !== undefined) stored.thread.status = body.status;
			if (body.live !== undefined) stored.thread.live = body.live;
			if (body.subagents !== undefined) stored.subagents = body.subagents;
			const messages = body.replace ?? body.append ?? [];
			const replacesArchive =
				stored.length === 0 && messages.length > 0 && Boolean(getSession(body.sessionId)?.entries.length);
			const oldLogId = stored.logId;
			if (body.replace) {
				stored.logId = randomUUID();
				stored.rounds = [];
				stored.length = 0;
			}
			const log = join(this.directory, `${stored.logId}.jsonl`);
			const persisted =
				created ||
				messages.length > 0 ||
				body.replace !== undefined ||
				metadataChanged ||
				statusChanged ||
				body.subagents !== undefined;
			if (persisted) await this.ensureDir();
			const lines: string[] = [];
			for (const message of messages) {
				if (!stored.rounds.length || message.role === "user")
					stored.rounds.push({ id: message.id, start: stored.length, end: stored.length });
				const line = `${JSON.stringify(message)}\n`;
				lines.push(line);
				stored.length += Buffer.byteLength(line);
				stored.rounds[stored.rounds.length - 1].end = stored.length;
			}
			try {
				if (body.replace) await fs.writeFile(log, lines.join(""));
				else if (lines.length) await fs.appendFile(log, lines.join(""));
				if (persisted) await this.persist(stored);
			} catch (error) {
				try {
					if (body.replace) await fs.rm(log, { force: true });
					else if (lines.length) await fs.truncate(log, committed!.length);
				} catch (rollbackError) {
					throw new AggregateError(
						[error, rollbackError],
						"Viewer update failed to roll back its uncommitted log",
					);
				}
				throw error;
			}
			const latest = this.threads.get(body.sessionId);
			if (latest) {
				stored.serverLastActiveAt = latest.serverLastActiveAt;
				stored.thread.lastActiveAt = latest.thread.lastActiveAt;
			}
			this.threads.set(body.sessionId, stored);
			const changedChildren =
				body.subagents !== undefined ? this.indexSubagents(body.sessionId, body.subagents, false) : [];
			this.observers.set(body.sessionId, { id: body.observerId, sequence: body.sequence });
			await this.emit(
				stored,
				body.append,
				body.replace !== undefined || replacesArchive,
				created ||
					messages.length > 0 ||
					body.replace !== undefined ||
					metadataChanged ||
					statusChanged ||
					body.subagents !== undefined,
				changedChildren,
			);
			if (body.replace && oldLogId !== stored.logId)
				await fs.rm(join(this.directory, `${oldLogId}.jsonl`), { force: true });
		});
	}

	private createThread(id: string, cwd: string | null, title = id): StoredThread {
		const stored: StoredThread = {
			fileId: randomUUID(),
			logId: randomUUID(),
			serverLastActiveAt: null,
			thread: {
				id,
				title,
				cwd,
				projectId: cwd ?? "unassigned",
				status: "unknown",
				lastActiveAt: null,
				legacy: false,
				live: { message: null, tools: [] },
			},
			rounds: [],
			length: 0,
		};
		return stored;
	}

	private serialize(stored: StoredThread): string {
		return JSON.stringify({
			...stored,
			thread: { ...stored.thread, live: { message: null, tools: [] } },
		});
	}

	private async persist(stored: StoredThread): Promise<void> {
		const path = join(this.directory, `${stored.fileId}.json`);
		await fs.writeFile(`${path}.tmp`, this.serialize(stored));
		await fs.rename(`${path}.tmp`, path);
	}

	private async ensureDir(): Promise<void> {
		if (this.dirReady) return;
		await fs.mkdir(this.directory, { recursive: true });
		this.dirReady = true;
	}

	private enqueue<T>(id: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.pendingOperations.get(id);
		const next = previous ? previous.then(operation, operation) : Promise.resolve().then(operation);
		this.pendingOperations.set(id, next);
		void next.then(
			() => {
				if (this.pendingOperations.get(id) === next) this.pendingOperations.delete(id);
			},
			() => {
				if (this.pendingOperations.get(id) === next) this.pendingOperations.delete(id);
			},
		);
		return next;
	}

	private initializeCatalog(): void {
		if (this.catalogInitialized) return;
		const ids = new Set([...listSessions().map((session) => session.sessionId), ...this.threads.keys()]);
		for (const id of ids) {
			const session = getSession(id);
			this.indexSubagents(
				id,
				this.threads.get(id)?.subagents ?? (session ? this.sessionMetadata(session).subagents : undefined) ?? [],
			);
		}
		this.catalogInitialized = true;
		for (const id of ids) {
			if (this.parents.has(id)) continue;
			const summary = this.summary(id)!;
			this.indexedSummaries.set(id, summary);
			let project = this.projectIndex.get(summary.projectId);
			if (!project) {
				project = this.createProjectIndex(summary);
				this.projectIndex.set(summary.projectId, project);
			}
			project.threads.push(summary);
			project.project.threadCount++;
			if (summary.status === "running") this.running.set(id, summary);
		}
		for (const indexed of this.projectIndex.values()) {
			indexed.threads.sort(compareThreads);
			indexed.project.lastActiveAt = indexed.threads[0].lastActiveAt;
		}
	}

	private createProjectIndex(summary: ThreadSummary): ProjectIndex {
		return {
			project: {
				id: summary.projectId,
				path: summary.cwd,
				name: summary.cwd?.split("/").filter(Boolean).at(-1) ?? "Unassigned archives",
				threadCount: 0,
				revision: `${this.catalogEpoch}:${this.catalogSequence}`,
				lastActiveAt: summary.lastActiveAt,
			},
			threads: [],
		};
	}

	private refreshCatalogEntries(ids: Iterable<string>, removedId?: string): void {
		if (!this.catalogInitialized) {
			if (this.catalogListeners.size === 0) return;
			this.initializeCatalog();
			for (const listener of this.catalogListeners) listener();
			return;
		}
		const seen = new Set<string>();
		let revision: string | undefined;
		for (const id of ids) {
			if (seen.has(id)) continue;
			seen.add(id);
			const previous = this.indexedSummaries.get(id);
			const next = id === removedId || this.parents.has(id) ? undefined : this.summary(id);
			if (
				previous?.title === next?.title &&
				previous?.projectId === next?.projectId &&
				previous?.cwd === next?.cwd &&
				previous?.status === next?.status &&
				previous?.lastActiveAt === next?.lastActiveAt
			)
				continue;
			revision ??= `${this.catalogEpoch}:${++this.catalogSequence}`;
			if (previous) {
				const project = this.projectIndex.get(previous.projectId)!;
				project.threads.splice(threadOffset(project.threads, previous), 1);
				project.project = {
					...project.project,
					threadCount: project.threads.length,
					lastActiveAt: project.threads[0]?.lastActiveAt ?? null,
					revision,
				};
				if (project.threads.length === 0) this.projectIndex.delete(previous.projectId);
			}
			this.indexedSummaries.delete(id);
			this.running.delete(id);
			if (next) {
				this.indexedSummaries.set(id, next);
				let project = this.projectIndex.get(next.projectId);
				if (!project) {
					project = this.createProjectIndex(next);
					this.projectIndex.set(next.projectId, project);
				}
				project.threads.splice(threadOffset(project.threads, next), 0, next);
				project.project = {
					...project.project,
					threadCount: project.threads.length,
					lastActiveAt: project.threads[0].lastActiveAt,
					revision,
				};
				if (next.status === "running") this.running.set(id, next);
			}
		}
		if (revision === undefined) return;
		this.catalog = undefined;
		for (const listener of this.catalogListeners) listener();
	}

	private subagentRelations(id: string): ObserverSubagent[] | undefined {
		const stored = this.threads.get(id);
		if (stored?.subagents !== undefined) return stored.subagents;
		const session = getSession(id);
		return session ? this.sessionMetadata(session).subagents : undefined;
	}

	private effectiveStatus(id: string, visited = new Set<string>()): ThreadSummary["status"] {
		const own = this.threads.get(id)?.thread.status ?? "unknown";
		if (own === "running") return "running";
		if (visited.has(id)) return own;
		visited.add(id);
		for (const relation of this.subagentRelations(id) ?? []) {
			if (this.effectiveStatus(relation.sessionId, visited) === "running") return "running";
		}
		return own;
	}

	private summary(id: string): ThreadSummary | undefined {
		const projection = this.threads.get(id);
		const stored = projection?.thread;
		const session = getSession(id);
		if (!session && !stored) return undefined;
		const metadata = session ? this.sessionMetadata(session) : undefined;
		const cwd = metadata?.cwd ?? (stored?.cwd ? normalizeProjectPath(stored.cwd) : null);
		return {
			id,
			title: metadata?.title ?? stored?.title ?? id,
			cwd,
			projectId: cwd ?? "unassigned",
			status: this.effectiveStatus(id),
			lastActiveAt: projection?.serverLastActiveAt ?? metadata?.lastActiveAt ?? null,
		};
	}

	private async emit(
		stored: StoredThread,
		append?: ViewerMessage[],
		replace = false,
		catalog = true,
		extraCatalogIds: readonly string[] = [],
	): Promise<void> {
		const ancestors = catalog ? this.ancestors(stored.thread.id) : [];
		if (catalog) this.refreshCatalogEntries([stored.thread.id, ...extraCatalogIds, ...ancestors]);
		const listeners = this.listeners.get(stored.thread.id);
		if (listeners?.size) {
			const thread = this.get(stored.thread.id)!;
			const update: ViewerUpdate = replace
				? { thread, replace: true, ...(await this.readThreadRounds(thread.id, null)) }
				: { thread, ...(append?.length ? { append: append.map(browserMessage) } : {}) };
			for (const listener of listeners) listener(update);
		}
		if (catalog) this.emitAncestors(ancestors);
	}

	private indexSubagents(id: string, next: ObserverSubagent[], refresh = true): string[] {
		if (this.indexedSubagents.get(id) === next) return [];
		const previous = this.indexedSubagents.get(id) ?? [];
		const children = new Map(
			[...previous, ...next].map((child) => [child.sessionId, this.parents.has(child.sessionId)]),
		);
		for (const child of previous) {
			const parents = this.parents.get(child.sessionId);
			parents?.delete(id);
			if (parents?.size === 0) this.parents.delete(child.sessionId);
		}
		for (const child of next) {
			let parents = this.parents.get(child.sessionId);
			if (!parents) {
				parents = new Set();
				this.parents.set(child.sessionId, parents);
			}
			parents.add(id);
		}
		this.indexedSubagents.set(id, next);
		const changedChildren: string[] = [];
		for (const [childId, wasChild] of children) {
			if (wasChild !== this.parents.has(childId)) changedChildren.push(childId);
		}
		if (refresh && this.catalogInitialized && changedChildren.length) {
			this.refreshCatalogEntries([id, ...changedChildren, ...this.ancestors(id)]);
		}
		return changedChildren;
	}

	private ancestors(id: string): string[] {
		const result: string[] = [];
		const visited = new Set<string>([id]);
		const queue = [...(this.parents.get(id) ?? [])];
		while (queue.length > 0) {
			const parentId = queue.shift()!;
			if (visited.has(parentId)) continue;
			visited.add(parentId);
			result.push(parentId);
			for (const nextParent of this.parents.get(parentId) ?? []) {
				if (!visited.has(nextParent)) queue.push(nextParent);
			}
		}
		return result;
	}

	private emitAncestors(ancestorIds: readonly string[]): void {
		for (const ancestorId of ancestorIds) {
			const listeners = this.listeners.get(ancestorId);
			if (!listeners?.size) continue;
			const thread = this.get(ancestorId);
			if (thread) for (const listener of listeners) listener({ thread });
		}
	}

	private roundCursor(value: string, rounds: { id: string }[]): number {
		const index = rounds.findIndex((round) => round.id === value);
		if (index < 0) throw new Error("Round cursor is no longer available");
		return index;
	}

	private sessionMetadata(session: SessionState): {
		title: string | undefined;
		cwd: string | null;
		lastActiveAt: number | null;
		subagents?: ObserverSubagent[];
	} {
		const cached = this.archiveMetadata.get(session.sessionId);
		if (cached?.revision === session.revision) return cached;
		let name: string | undefined;
		let firstUser: string | undefined;
		let subagents: ObserverSubagent[] | undefined;
		for (const entry of getSessionBranch(session)) {
			if (entry.type === "session_info") name = entry.name;
			if (firstUser !== undefined || entry.type !== "message" || !entry.message) continue;
			const message = entry.message as Record<string, unknown>;
			if (message.role !== "user") continue;
			if (typeof message.content === "string") firstUser = message.content.slice(0, 120);
			else if (Array.isArray(message.content))
				firstUser = message.content
					.map((part: Record<string, unknown>) =>
						part.type === "text" && typeof part.text === "string" ? part.text : "",
					)
					.join("")
					.slice(0, 120);
		}
		const section = getCurrentSystemMessage(session.messages)?.sections?.cwd;
		const prompt = session.staticContext?.systemPrompt ?? "";
		const cwd =
			(typeof section === "string" ? /^<cwd>\r?\n([^\r\n]+)\r?\n<\/cwd>$/.exec(section)?.[1] : undefined) ??
			staticPromptCwd(prompt);
		let lastActiveAt: number | null = null;
		for (const entry of session.entries) {
			if (entry.type === "custom" && entry.customType === "pi-server-subagent")
				subagents = (entry.data as { subagents: ObserverSubagent[] }).subagents;
			const message = entry.type === "message" ? (entry.message as Record<string, unknown>) : undefined;
			const active =
				(message !== undefined && message.role !== "system" && !(message.role === "custom" && !message.display)) ||
				(entry.type === "custom_message" && entry.display) ||
				entry.type === "compaction" ||
				entry.type === "branch_summary";
			if (active) lastActiveAt = latestActivity(lastActiveAt, Date.parse(entry.timestamp));
		}
		const metadata = {
			revision: session.revision,
			lastActiveAt,
			title: name ?? firstUser,
			cwd: cwd ? normalizeProjectPath(cwd) : null,
			...(subagents !== undefined ? { subagents } : {}),
		};
		this.archiveMetadata.set(session.sessionId, metadata);
		return metadata;
	}
}

export function projectMessage(value: Record<string, unknown>): ViewerMessage {
	if (
		typeof value.id !== "string" ||
		typeof value.role !== "string" ||
		typeof value.timestamp !== "number" ||
		!Number.isFinite(value.timestamp)
	)
		throw new Error("Invalid observer message identity");
	let content: ViewerMessage["content"];
	if (typeof value.content === "string") content = value.content;
	else if (Array.isArray(value.content)) content = projectContent(value.content);
	else throw new Error("Invalid observer message content");
	let phase = typeof value.phase === "string" ? value.phase : undefined;
	if (typeof content !== "string")
		for (const part of content) if (part.type === "text" && part.phase) phase = part.phase;
	return {
		id: value.id,
		role: value.role,
		timestamp: value.timestamp,
		content,
		...(typeof value.stopReason === "string" ? { stopReason: value.stopReason } : {}),
		...(phase !== undefined ? { phase } : {}),
		...(typeof value.errorMessage === "string" ? { errorMessage: value.errorMessage } : {}),
	};
}

export function projectContent(value: unknown): ViewerContent[] {
	if (!Array.isArray(value)) throw new Error("Content must be an array");
	return value.map((block: unknown): ViewerContent => {
		if (!block || typeof block !== "object") throw new Error("Invalid message content");
		const part = block as Record<string, unknown>;
		if (part.type === "text" && typeof part.text === "string") {
			let phase: TextSignatureV1["phase"] =
				part.phase === "commentary" || part.phase === "final_answer" ? part.phase : undefined;
			if (typeof part.textSignature === "string" && part.textSignature.startsWith("{")) {
				try {
					const signature = JSON.parse(part.textSignature) as Partial<TextSignatureV1>;
					if (
						signature.v === 1 &&
						typeof signature.id === "string" &&
						(signature.phase === "commentary" || signature.phase === "final_answer")
					)
						phase = signature.phase;
				} catch {
					/* Other provider signatures carry no display phase. */
				}
			}
			return { type: "text", text: part.text, ...(phase ? { phase } : {}) };
		}
		if (part.type === "thinking" && typeof part.thinking === "string")
			return { type: "thinking", thinking: part.thinking };
		if (part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string")
			return { type: "toolCall", id: part.id, name: part.name, arguments: part.arguments };
		if (part.type === "attachment" && typeof part.label === "string")
			return { type: "attachment", label: part.label };
		if (part.type === "image" || part.type === "audio" || part.type === "video" || part.type === "file")
			return { type: "attachment", label: part.type };
		throw new Error("Unsupported observer content block");
	});
}
