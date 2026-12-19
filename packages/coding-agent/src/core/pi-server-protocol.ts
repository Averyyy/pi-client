import { createHash, type Hash } from "node:crypto";
import type { SessionTreeEntry } from "@earendil-works/pi-agent-core";
import type { AnyModel, Message, ProviderResponse, Tool } from "@earendil-works/pi-ai";
import type { AntigravityCallback, AntigravityInstructions, AntigravityMcpToolDefinition } from "../antigravity.ts";

/** Static per-session Antigravity settings cached on PiServer by SHA-256 hash to save upload KB. */
export interface AntigravityStaticConfig {
	cwd?: string;
	tools?: string[];
	toolDefinitions?: AntigravityMcpToolDefinition[];
	instructions?: AntigravityInstructions;
	promptExtension?: string;
	additionalDirectories?: string[];
	autoApproveTools?: string[];
	syncTodo?: boolean;
}

export type PiServerProviderCallbackRequest =
	| { callbackId: string; kind: "payload"; model: AnyModel; payload: unknown }
	| { callbackId: string; kind: "response"; model: AnyModel; response: ProviderResponse }
	| { callbackId: string; kind: "antigravity"; model: AnyModel; request: AntigravityCallback };

export interface PiServerStaticContext {
	systemPrompt?: string;
	tools?: Tool[];
}

export function hashPiServerStaticContext(context: PiServerStaticContext | undefined): string {
	if (!context) return "";
	const canonical = {
		systemPrompt: context.systemPrompt,
		tools: context.tools?.map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
			constrainedSampling: tool.constrainedSampling,
		})),
	};
	return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function writeCanonicalJson(hash: Hash, value: unknown): void {
	if (value !== null && typeof value === "object") {
		const withToJson = value as { toJSON?: () => unknown };
		if (typeof withToJson.toJSON === "function") {
			value = withToJson.toJSON();
		}
	}
	if (value === null || typeof value !== "object") {
		hash.update(JSON.stringify(value) ?? "null");
		return;
	}
	if (Array.isArray(value)) {
		hash.update("[");
		for (let i = 0; i < value.length; i++) {
			if (i > 0) hash.update(",");
			const item = value[i];
			if (item === undefined || typeof item === "function" || typeof item === "symbol") {
				hash.update("null");
			} else {
				writeCanonicalJson(hash, item);
			}
		}
		hash.update("]");
		return;
	}
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
	hash.update("{");
	let wroteEntry = false;
	for (const key of keys) {
		const item = record[key];
		if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
		if (wroteEntry) hash.update(",");
		wroteEntry = true;
		hash.update(JSON.stringify(key));
		hash.update(":");
		writeCanonicalJson(hash, item);
	}
	hash.update("}");
}

export function hashPiServerProviderMessages(messages: readonly Message[]): string {
	const hash = createHash("sha256");
	writeCanonicalJson(hash, messages);
	return hash.digest("hex");
}

export const PI_SERVER_EMPTY_TREE_HASH = createHash("sha256").update("pi-tree-v1").digest("hex");

const treeEntryHashCache = new WeakMap<SessionTreeEntry, string>();

export function hashPiServerTreeEntry(entry: SessionTreeEntry): string {
	const cached = treeEntryHashCache.get(entry);
	if (cached !== undefined) return cached;
	const digest = createHash("sha256").update(JSON.stringify(entry)).digest("hex");
	treeEntryHashCache.set(entry, digest);
	return digest;
}

export function appendPiServerTreeHash(previousHash: string, entryHash: string): string {
	return createHash("sha256").update(`${previousHash}:${entryHash}`).digest("hex");
}

export function buildPiServerTreePrefixHashes(entries: SessionTreeEntry[]): string[] {
	const hashes = [PI_SERVER_EMPTY_TREE_HASH];
	for (const entry of entries) {
		hashes.push(appendPiServerTreeHash(hashes[hashes.length - 1], hashPiServerTreeEntry(entry)));
	}
	return hashes;
}

export function hashPiServerSessionEntries(entries: SessionTreeEntry[]): string {
	return buildPiServerTreePrefixHashes(entries)[entries.length];
}

/**
 * How a stream request uses the session's context store. "record" keeps the request's new messages
 * and its reply for later turns. "read" only rebuilds the context from stored messages, for requests
 * whose context later turns never extend: cache warm replays and one-off requests.
 */
export type PiServerContextStoreMode = "record" | "read";

/**
 * A stream context the server rebuilds from its per-session message store: `base` names a
 * prefix the server already holds, and each later item is a message or the hash of a stored one.
 */
export interface PiServerContextDelta {
	base?: string;
	messages: (Message | string)[];
	/** Defaults to "record", which older clients rely on. */
	store?: PiServerContextStoreMode;
}

export type PiServerCompactTreeOp =
	| { mode: "sync"; entries: SessionTreeEntry[]; leafId: string | null; replace?: boolean }
	| { mode: "append"; entries: SessionTreeEntry[]; leafId: string | null }
	| { mode: "switch"; leafId: string | null };

export const PI_SERVER_EMPTY_CONTEXT_HASH = createHash("sha256").update("pi-context-v1").digest("hex");

const contextMessageHashCache = new WeakMap<Message, string>();

/** Hash one projected message from its JSON, memoizing finalized message objects in memory. */
export function hashPiServerContextMessage(message: Message): string {
	const cached = contextMessageHashCache.get(message);
	if (cached !== undefined) return cached;
	const digest = createHash("sha256").update(JSON.stringify(message)).digest("hex");
	contextMessageHashCache.set(message, digest);
	return digest;
}

/** Hash one projected message from its exact JSON, so client and server name the same bytes. */
export function hashPiServerContextJson(json: string): string {
	return createHash("sha256").update(json).digest("hex");
}

/** Hash of the context prefix that ends with `messageHash`. */
export function appendPiServerContextHash(prefixHash: string, messageHash: string): string {
	return createHash("sha256").update(`${prefixHash}:${messageHash}`).digest("hex");
}

/** Canonical SHA-256 hash of static per-session Antigravity config. */
export function hashAntigravityStaticConfig(config: AntigravityStaticConfig): string {
	const hash = createHash("sha256");
	writeCanonicalJson(hash, config);
	return hash.digest("hex");
}
