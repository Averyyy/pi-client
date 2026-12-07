// Per-session store of projected provider messages, so clients upload each message once.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, truncateSync } from "node:fs";
import { appendFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import {
	appendPiServerContextHash,
	hashPiServerContextJson,
	PI_SERVER_EMPTY_CONTEXT_HASH,
	type PiServerContextDelta,
} from "@earendil-works/pi-coding-agent/pi-server-protocol";

/** One line of a session's append-only context file. */
type ContextRecord = { hash: string; message: Message } | { parent: string; hash: string };

interface SessionContexts {
	messages: Map<string, Message>;
	/** Each known prefix hash with its parent prefix and last message. */
	prefixes: Map<string, { parent: string; hash: string }>;
}

/**
 * Messages are stored by the hash of their exact JSON, and every context prefix a client has
 * sent is a node in a hash chain. A request names the longest prefix it knows the server holds
 * and sends the rest as messages or message hashes. Sessions load lazily and stay in memory.
 */
export class ContextStore {
	private readonly directory: string;
	private readonly sessions = new Map<string, SessionContexts>();
	private readonly writeQueues = new Map<string, Promise<void>>();
	private readonly generations = new Map<string, number>();
	private readonly deleted = new Set<string>();
	private dirReady = false;

	constructor(directory: string) {
		this.directory = directory;
	}

	/** Rebuild the full context and record its new messages and prefixes; undefined when the base or a hash is unknown. */
	resolve(sessionId: string, delta: PiServerContextDelta): Message[] | undefined {
		const store = this.load(sessionId);
		const messages = delta.base === undefined ? [] : walkPrefix(store, delta.base);
		if (!messages) return undefined;
		for (const item of delta.messages) {
			if (typeof item === "string" && !store.messages.has(item)) return undefined;
		}
		const records: string[] = [];
		let prefix = delta.base ?? PI_SERVER_EMPTY_CONTEXT_HASH;
		for (const item of delta.messages) {
			let hash: string;
			let message: Message;
			if (typeof item === "string") {
				hash = item;
				message = store.messages.get(item)!;
			} else {
				const json = JSON.stringify(item);
				hash = hashPiServerContextJson(json);
				message = item;
				if (!store.messages.has(hash)) {
					store.messages.set(hash, item);
					records.push(`{"hash":"${hash}","message":${json}}`);
				}
			}
			const next = appendPiServerContextHash(prefix, hash);
			if (!store.prefixes.has(next)) {
				store.prefixes.set(next, { parent: prefix, hash });
				records.push(JSON.stringify({ parent: prefix, hash }));
			}
			prefix = next;
			messages.push(message);
		}
		this.append(sessionId, records);
		return messages;
	}

	/** Rebuild the full context without recording anything; undefined when the base or a hash is unknown. */
	read(sessionId: string, delta: PiServerContextDelta): Message[] | undefined {
		const store = this.load(sessionId);
		const messages = delta.base === undefined ? [] : walkPrefix(store, delta.base);
		if (!messages) return undefined;
		for (const item of delta.messages) {
			const message = typeof item === "string" ? store.messages.get(item) : item;
			if (!message) return undefined;
			messages.push(message);
		}
		return messages;
	}

	/** Store messages the server produced for the client, such as tool results it relayed. */
	add(sessionId: string, messages: readonly Message[]): void {
		const store = this.load(sessionId);
		const records: string[] = [];
		for (const message of messages) {
			const json = JSON.stringify(message);
			const hash = hashPiServerContextJson(json);
			if (store.messages.has(hash)) continue;
			store.messages.set(hash, message);
			records.push(`{"hash":"${hash}","message":${json}}`);
		}
		this.append(sessionId, records);
	}

	/** Forget a deleted session's messages. */
	delete(sessionId: string): Promise<void> {
		this.sessions.delete(sessionId);
		this.deleted.add(sessionId);
		this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
		const filePath = this.path(sessionId);
		return this.enqueue(sessionId, async () => {
			await rm(filePath, { force: true });
		});
	}

	/** Drain all pending asynchronous disk writes and deletes. */
	async flush(): Promise<void> {
		while (this.writeQueues.size > 0) {
			await Promise.all([...this.writeQueues.values()]);
		}
	}

	private path(sessionId: string): string {
		return join(this.directory, `${createHash("sha256").update(sessionId).digest("hex")}.context.jsonl`);
	}

	private enqueue(sessionId: string, task: () => Promise<void>): Promise<void> {
		const previous = this.writeQueues.get(sessionId) ?? Promise.resolve();
		const op = previous.then(task);
		const settled = op
			.then(
				() => {},
				() => {},
			)
			.finally(() => {
				if (this.writeQueues.get(sessionId) === settled) {
					this.writeQueues.delete(sessionId);
				}
			});
		this.writeQueues.set(sessionId, settled);
		return op;
	}

	private append(sessionId: string, records: string[]): void {
		if (records.length === 0) return;
		this.deleted.delete(sessionId);
		const gen = this.generations.get(sessionId) ?? 0;
		const payload = `${records.join("\n")}\n`;
		const filePath = this.path(sessionId);
		void this.enqueue(sessionId, async () => {
			if ((this.generations.get(sessionId) ?? 0) !== gen) return;
			if (!this.dirReady) {
				await mkdir(this.directory, { recursive: true });
				this.dirReady = true;
			}
			await appendFile(filePath, payload, "utf-8");
		}).catch((error: unknown) => {
			console.error(`Failed to persist context for session ${sessionId}:`, error);
		});
	}

	private load(sessionId: string): SessionContexts {
		let store = this.sessions.get(sessionId);
		if (store) return store;
		store = { messages: new Map(), prefixes: new Map() };
		const filePath = this.path(sessionId);
		if (!this.deleted.delete(sessionId) && existsSync(filePath)) {
			try {
				readRecords(filePath, store);
			} catch (error) {
				// The file only caches client uploads: dropping it makes clients resend their context once.
				console.warn(`Discarding unreadable context store ${filePath}:`, error);
				rmSync(filePath, { force: true });
				store = { messages: new Map(), prefixes: new Map() };
			}
		}
		this.sessions.set(sessionId, store);
		return store;
	}
}

function walkPrefix(store: SessionContexts, base: string): Message[] | undefined {
	const hashes: string[] = [];
	for (let prefix = base; prefix !== PI_SERVER_EMPTY_CONTEXT_HASH; ) {
		const node = store.prefixes.get(prefix);
		if (!node) return undefined;
		hashes.push(node.hash);
		prefix = node.parent;
	}
	return hashes.reverse().map((hash) => store.messages.get(hash)!);
}

function readRecords(path: string, store: SessionContexts): void {
	const lines = readFileSync(path, "utf-8").split("\n");
	let offset = 0;
	for (const [index, line] of lines.entries()) {
		const start = offset;
		offset += Buffer.byteLength(line, "utf8") + 1;
		if (!line) continue;
		let record: ContextRecord;
		try {
			record = JSON.parse(line) as ContextRecord;
		} catch (error) {
			if (lines.slice(index + 1).some(Boolean)) throw error;
			// A crash can tear only the last append; every earlier record precedes the prefixes that use it.
			truncateSync(path, start);
			return;
		}
		if ("message" in record) store.messages.set(record.hash, record.message);
		else {
			store.prefixes.set(appendPiServerContextHash(record.parent, record.hash), {
				parent: record.parent,
				hash: record.hash,
			});
		}
	}
}
