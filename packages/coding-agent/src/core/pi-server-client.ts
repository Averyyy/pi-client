import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
	type AgentAssistantStream,
	type AgentToolCallOutcome,
	type CompactionPreparationOptions,
	createToolResultMessage,
	type LegacyCompactResult,
	type ProxyAssistantMessageEvent,
	type SessionTreeEntry,
} from "@earendil-works/pi-agent-core";
import {
	type AnyModel,
	type AssistantImages,
	type AssistantMessage,
	type AssistantMessageEvent,
	type CacheRetention,
	type ClassifierApi,
	type ClassifierContext,
	type ClassifierModel,
	type ClassifierOptions,
	type ClassifierResult,
	type Context,
	createAssistantMessageEventStream,
	type DeferredCancelOptions,
	type DeferredFetchOptions,
	type DeferredHandle,
	getModelType,
	type ImageApi,
	type ImageContent,
	type ImageModel,
	type ImagesContext,
	type ImagesOptions,
	type Message,
	type Model,
	type ModelsApiStreamOptions,
	type ProviderRequestOptions,
	type ProviderStreamOptions,
	registerSessionResourceCleanup,
	type SimpleStreamOptions,
	type StreamOptions,
	type TextContent,
	ToolCallArgumentsStream,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type {
	AcpAvailableCommand,
	AcpListedSession,
	AcpUsageUpdate,
	AntigravityAttachResult,
	AntigravityCallback,
	AntigravitySubagentEvent,
} from "../antigravity.ts";
import { operationSignal, raceWithAbortSignal } from "../utils/abort.ts";
import type { AntigravityToolDisplay } from "./antigravity-native-tools.ts";
import type { AcpCompactionUpdate, AntigravityClient, AntigravityCompactResult } from "./antigravity-runtime.ts";
import { notifyPiServerObserverWatching } from "./pi-server-observer.ts";
import {
	type AntigravityStaticConfig,
	appendPiServerContextHash,
	buildPiServerTreePrefixHashes,
	hashAntigravityStaticConfig,
	hashPiServerContextJson,
	hashPiServerContextMessage,
	hashPiServerSessionEntries,
	hashPiServerStaticContext,
	PI_SERVER_EMPTY_CONTEXT_HASH,
	type PiServerCompactTreeOp,
	type PiServerContextDelta,
	type PiServerContextStoreMode,
	type PiServerProviderCallbackRequest,
} from "./pi-server-protocol.ts";
import { ChunkRequest } from "./pi-server-request.ts";

/** Antigravity streams also carry the tool results agy executed during the turn. */
type PiServerEventStream = AgentAssistantStream;

function getServerUrl(): string {
	return process.env.PI_SERVER_URL ?? "http://127.0.0.1:4217";
}

function getAuthToken(): string {
	return process.env.PI_SERVER_AUTH_TOKEN ?? "";
}

function createPiServerRequest(signal?: AbortSignal): ChunkRequest {
	return new ChunkRequest({
		serverUrl: getServerUrl(),
		authToken: getAuthToken(),
		signal,
	});
}

interface StaticContextState {
	hash: string;
	systemPrompt: string | undefined;
	tools: Context["tools"];
}

const sessionStaticContextState = new Map<string, StaticContextState>();
const sessionTreeHashes = new Map<string, string>();
const sessionTreeEntryCounts = new Map<string, number>();
const sessionTreeLeafIds = new Map<string, string | null>();
const sessionHasTemporaryTree = new Set<string>();
/** Context prefixes and message hashes PiServer has acknowledged for each session in this process. */
const contextKnowledge = new Map<string, { prefixes: Set<string>; messages: Set<string> }>();
/** Hashes of static Antigravity configs already accepted by PiServer per session. */
const sentAntigravityConfigs = new Map<string, string>();
/** Sessions whose agy conversation PiServer may still hold. */
const antigravitySessions = new Set<string>();
interface ActivePiServerOperation {
	ownerSessionId: string;
	sessionId: string;
	runId: string;
	signal?: AbortSignal;
	cancelListener?: () => void;
	cancelPromise?: Promise<void>;
	cancelFailed?: boolean;
	cancelConfirmed?: boolean;
	cancelResult?: PiServerAbortResponse;
}

const activePiServerOperations = new Map<string, Map<string, ActivePiServerOperation>>();
const RESPONSE_BODY_EXCERPT_CHARS = 500;
const PI_SERVER_RUN_RECOVERY_POLL_MS = 250;
const DEFAULT_PI_SERVER_RUN_RECOVERY_TIMEOUT_MS = 10 * 60 * 1000;

class PiServerRunRecoveryTimeoutError extends Error {
	constructor() {
		super("pi-server run recovery timed out; the server may still be processing the request");
		this.name = "PiServerRunRecoveryTimeoutError";
	}
}

export function hashStaticContext(ctx: Context): string {
	return hashPiServerStaticContext(ctx);
}

function hashEntries(entries: SessionTreeEntry[]): string {
	return hashPiServerSessionEntries(entries);
}

function getLinearTreeFromMessages(messages: Message[]): PiServerTreeSnapshot {
	let parentId: string | null = null;
	const entries = messages.map((message, index): SessionTreeEntry => {
		const id = `message-${index}`;
		const entry: SessionTreeEntry = {
			type: "message",
			id,
			parentId,
			timestamp: new Date(message.timestamp).toISOString(),
			message,
		};
		parentId = id;
		return entry;
	});
	return { entries, leafId: parentId };
}

export function resetSessionTracking(sessionId: string): void {
	sessionStaticContextState.delete(sessionId);
	sessionTreeHashes.delete(sessionId);
	sessionTreeEntryCounts.delete(sessionId);
	sessionTreeLeafIds.delete(sessionId);
	sessionHasTemporaryTree.delete(sessionId);
	contextKnowledge.delete(sessionId);
	sentAntigravityConfigs.delete(sessionId);
}

registerSessionResourceCleanup((sessionId) => {
	if (sessionId !== undefined) resetSessionTracking(sessionId);
});

export function resetAllSessionTracking(): void {
	sessionStaticContextState.clear();
	sessionTreeHashes.clear();
	sessionTreeEntryCounts.clear();
	sessionTreeLeafIds.clear();
	sessionHasTemporaryTree.clear();
	contextKnowledge.clear();
	sentAntigravityConfigs.clear();
	antigravitySessions.clear();
	activePiServerOperations.clear();
}

function registerPiServerOperation(
	ownerSessionId: string | undefined,
	sessionId: string,
	runId: string,
	signal?: AbortSignal,
): ActivePiServerOperation | undefined {
	if (!ownerSessionId) return undefined;
	let operations = activePiServerOperations.get(ownerSessionId);
	if (!operations) {
		operations = new Map();
		activePiServerOperations.set(ownerSessionId, operations);
	}
	const operation: ActivePiServerOperation = { ownerSessionId, sessionId, runId, signal };
	operations.set(runId, operation);
	if (signal) {
		const onAbort = () => {
			void cancelPiServerOperation(operation).catch(() => {
				// The owner session retries cancellation and reports the failure.
			});
		};
		operation.cancelListener = onAbort;
		signal.addEventListener("abort", onAbort, { once: true });
		if (signal.aborted) onAbort();
	}
	return operation;
}

function removePiServerOperation(operation: ActivePiServerOperation): void {
	const operations = activePiServerOperations.get(operation.ownerSessionId);
	operation.cancelConfirmed = true;
	if (operation.signal && operation.cancelListener) {
		operation.signal.removeEventListener("abort", operation.cancelListener);
	}
	operation.cancelListener = undefined;
	if (!operations || operations.get(operation.runId) !== operation) return;
	operations.delete(operation.runId);
	if (operations.size === 0) activePiServerOperations.delete(operation.ownerSessionId);
}

async function finishPiServerOperation(
	operation: ActivePiServerOperation | undefined,
	aborted: boolean,
): Promise<void> {
	if (!operation) return;
	if (aborted) {
		if (operation.cancelPromise) await operation.cancelPromise;
	} else {
		removePiServerOperation(operation);
	}
}

async function cancelPiServerOperation(operation: ActivePiServerOperation, retryFailed = false): Promise<void> {
	if (operation.cancelConfirmed) return;
	if (retryFailed && operation.cancelFailed) {
		operation.cancelFailed = false;
		operation.cancelPromise = undefined;
	}
	if (operation.cancelPromise) return operation.cancelPromise;

	const cancellation = (async () => {
		const request = createPiServerRequest();
		const response = await request.postJson(
			`/api/session/${encodeURIComponent(operation.sessionId)}/runs/${encodeURIComponent(operation.runId)}/abort`,
			{ sessionId: operation.sessionId, runId: operation.runId },
		);
		const result = await readPiServerJson<PiServerAbortResponse>(response, "Session run cancellation failed");
		if (result.sessionId !== operation.sessionId || result.runId !== operation.runId) {
			throw new Error("Session run cancellation failed (response did not echo the cancelled run)");
		}
		if (result.status !== "aborted" && result.status !== "completed" && result.status !== "failed") {
			throw new Error("Session run cancellation failed (response was not terminal)");
		}
		operation.cancelResult = result;
		removePiServerOperation(operation);
	})();

	operation.cancelPromise = cancellation;
	try {
		await cancellation;
	} catch (error) {
		operation.cancelFailed = true;
		throw error;
	}
}

/** Cancel all provider operations owned by a coding-agent session and wait for terminal acknowledgements. */
export async function cancelPiServerOperations(ownerSessionId: string): Promise<void> {
	const operations = [...(activePiServerOperations.get(ownerSessionId)?.values() ?? [])];
	const results = await Promise.allSettled(operations.map((operation) => cancelPiServerOperation(operation, true)));
	const failure = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
	if (failure) throw failure.reason;
}

export interface PiServerTreeSnapshot {
	entries: SessionTreeEntry[];
	leafId: string | null;
	replace?: boolean;
}

export interface PiServerCompactionResult {
	compaction: Omit<LegacyCompactResult, "retainedTail">;
	compactionEntry: SessionTreeEntry;
	entries: SessionTreeEntry[];
	leafId: string | null;
	messages: Message[];
}

export interface PiServerHistorySnapshot {
	entries: SessionTreeEntry[];
	leafId: string | null;
	messages: Message[];
}

export interface PiServerAccountOptions {
	authSource?: "server-account";
}

export interface PiServerStreamOptions extends SimpleStreamOptions, PiServerAccountOptions {
	/** Monotonic start of run preparation or the last top-level tool completion; kept client-local. */
	clientTiming?: { startedAt: number; boundary: "run_accepted" | "tool_end" | "message_start" };
	requireCacheRetention?: boolean;
	onCacheRetentionResolved?: (retention: CacheRetention) => void | Promise<void>;
	requestKind?: "api" | "simple" | "deferred";
	deferredHandle?: DeferredHandle;
	apiOptions?: StreamOptions;
	ownerSessionId?: string;
	sessionTree?: PiServerTreeSnapshot;
	ephemeralMessages?: Message[];
	contextOverlay?: Message[];
	onHistoryReconciled?: (snapshot: PiServerHistorySnapshot) => void | Promise<void>;
	/** Send the context as a delta against PiServer's per-session message store; omitted, it goes inline. */
	contextStore?: PiServerContextStoreMode;
	/**
	 * A one-off request under its own request ID, such as a branch summary: it skips session init and
	 * PiServer keeps no session or viewer thread for it. Requests without a session ID always are.
	 */
	ephemeral?: boolean;
	/** The Pi session's agy client; the stream then runs a turn of its agy conversation. */
	antigravity?: AntigravityClient;
	/** The Pi workspace agy's file and terminal requests run in. */
	antigravityCwd?: string;
}

interface PiServerErrorResponse {
	error: string;
	code?: string;
	details?: Record<string, unknown>;
}

interface PiServerResponseFailure {
	details: string;
	code?: string;
}

class PiServerResponseError extends Error {
	public readonly code?: string;
	public readonly details?: Record<string, unknown>;

	constructor(message: string, code?: string, details?: Record<string, unknown>) {
		super(message);
		this.name = "PiServerResponseError";
		this.code = code;
		this.details = details;
	}
}

interface PiServerHistoryResponse extends Partial<PiServerHistorySnapshot> {
	sessionId: string;
	treeHash?: string;
	entryCount?: number;
	leafId?: string | null;
	treePatch?: PiServerTreePatch;
}

interface PiServerTreePatch {
	entriesFrom: number;
	baseRevision?: number;
	entries: SessionTreeEntry[];
	leafId: string | null;
	revision: number;
}

interface PiServerCompactionResponse extends Partial<PiServerCompactionResult> {
	treePatch?: PiServerTreePatch & { baseTreeHash?: string };
}

interface ServerSentEvent {
	event: string;
	data: string;
}

class ServerSentEventParser {
	private buffer = "";
	private event = "message";
	private dataLines: string[] = [];

	feed(text: string): ServerSentEvent[] {
		this.buffer += text;
		const events: ServerSentEvent[] = [];
		let lineStart = 0;
		for (;;) {
			const newlineIndex = this.buffer.indexOf("\n", lineStart);
			if (newlineIndex === -1) break;
			this.consumeLine(this.buffer.slice(lineStart, newlineIndex), events);
			lineStart = newlineIndex + 1;
		}
		if (lineStart > 0) this.buffer = this.buffer.slice(lineStart);
		return events;
	}

	finish(): ServerSentEvent[] {
		const events: ServerSentEvent[] = [];
		if (this.buffer.length > 0) {
			this.consumeLine(this.buffer, events);
			this.buffer = "";
		}
		const final = this.flush();
		if (final) events.push(final);
		return events;
	}

	private consumeLine(rawLine: string, events: ServerSentEvent[]): void {
		const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
		if (line === "") {
			const event = this.flush();
			if (event) events.push(event);
			return;
		}
		if (line.startsWith(":")) return;
		if (line.startsWith("event:")) {
			this.event = getServerSentEventFieldValue(line, "event");
			return;
		}
		if (line.startsWith("data:")) {
			this.dataLines.push(getServerSentEventFieldValue(line, "data"));
		}
	}

	private flush(): ServerSentEvent | undefined {
		if (this.dataLines.length === 0) return undefined;
		const event = { event: this.event, data: this.dataLines.join("\n") };
		this.event = "message";
		this.dataLines = [];
		return event;
	}
}

interface PiServerRunResponse {
	cacheRetention?: CacheRetention;
	runId: string;
	status: "running" | "completed" | "failed" | "aborted";
	message?: AssistantMessage;
	executedToolResults?: ToolResultMessage[];
	compactResult?: PiServerCompactionResponse;
	operationResult?:
		| AssistantImages
		| ClassifierResult
		| AntigravityCompactResult
		| { cancelled: true; stopReason: "stop" | "aborted"; errorMessage?: string };
	errorMessage?: string;
}

interface PiServerAbortResponse {
	sessionId: string;
	runId: string;
	status: "aborted" | "completed" | "failed";
	message?: AssistantMessage;
	executedToolResults?: ToolResultMessage[];
}

type PiServerFailurePhase = "session_init" | "tree_sync" | "provider_stream" | "history_reconcile";

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getResponseStatus(response: Response): string {
	const status = response.statusText ? `${response.status} ${response.statusText}` : String(response.status);
	return response.status >= 500 ? `${status} (server error)` : status;
}

function getResponseContentType(response: Response): string {
	return response.headers.get("content-type") ?? "unknown";
}

function getBodyExcerpt(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "<empty>";
	const excerpt = trimmed.slice(0, RESPONSE_BODY_EXCERPT_CHARS);
	return excerpt.length < trimmed.length ? `${excerpt}...` : excerpt;
}

function getJsonErrorResponse(text: string): PiServerErrorResponse | undefined {
	if (!text) return undefined;
	try {
		const parsed = JSON.parse(text) as unknown;
		if (!isObject(parsed) || typeof parsed.error !== "string" || parsed.error.length === 0) return undefined;
		const code = parsed.code;
		return {
			error: parsed.error,
			code: typeof code === "string" ? code : undefined,
			details: isObject(parsed.details) ? parsed.details : undefined,
		};
	} catch {
		return undefined;
	}
}

function getJsonErrorText(text: string): string | undefined {
	return getJsonErrorResponse(text)?.error;
}

function formatResponseDetails(response: Response, bodyText: string): string {
	const body = getJsonErrorText(bodyText) ?? getBodyExcerpt(bodyText);
	return `${getResponseStatus(response)}; content-type: ${getResponseContentType(response)}; body excerpt: ${body}`;
}

async function readPiServerFailure(response: Response): Promise<PiServerResponseFailure> {
	const bodyText = await response.text();
	const errorResponse = getJsonErrorResponse(bodyText);
	return {
		details: formatResponseDetails(response, bodyText),
		code: errorResponse?.code,
	};
}

async function readPiServerJson<T>(response: Response, errorPrefix: string): Promise<T> {
	const bodyText = await response.text();
	if (!response.ok) {
		const errorResponse = getJsonErrorResponse(bodyText);
		if (errorResponse) {
			throw new PiServerResponseError(
				`${errorPrefix} (${formatResponseDetails(response, bodyText)})`,
				errorResponse.code,
				errorResponse.details,
			);
		}
		throw new Error(`${errorPrefix} (${formatResponseDetails(response, bodyText)})`);
	}
	try {
		return JSON.parse(bodyText) as T;
	} catch {
		throw new Error(`${errorPrefix} (${formatResponseDetails(response, bodyText)}; expected JSON)`);
	}
}

function getServerSentEventFieldValue(line: string, field: string): string {
	const prefix = `${field}:`;
	const value = line.slice(prefix.length);
	return value.startsWith(" ") ? value.slice(1) : value;
}

function parseServerSentEventData(event: ServerSentEvent, errorPrefix: string): unknown {
	try {
		return JSON.parse(event.data) as unknown;
	} catch {
		throw new Error(`${errorPrefix} (invalid event-stream JSON data: ${getBodyExcerpt(event.data)})`);
	}
}

function formatServerSentEventError(response: Response, payload: unknown): string {
	const message = isObject(payload) && typeof payload.error === "string" ? payload.error : JSON.stringify(payload);
	return `${getResponseStatus(response)}; content-type: ${getResponseContentType(response)}; body excerpt: ${getBodyExcerpt(message)}`;
}

async function readPiServerEventStreamJson<T>(
	response: Response,
	errorPrefix: string,
	onCallback?: (request: PiServerProviderCallbackRequest) => Promise<void>,
): Promise<T> {
	if (!response.body) throw new Error(`${errorPrefix} (missing event stream body)`);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	const parser = new ServerSentEventParser();
	const processEvents = async (events: ServerSentEvent[]): Promise<{ value: T } | undefined> => {
		for (const event of events) {
			if (event.event === "provider_callback") {
				if (!onCallback) throw new Error(`${errorPrefix} (unexpected provider callback)`);
				await onCallback(parseServerSentEventData(event, errorPrefix) as PiServerProviderCallbackRequest);
			} else if (event.event === "error") {
				throw new PiServerResponseError(
					`${errorPrefix} (${formatServerSentEventError(response, parseServerSentEventData(event, errorPrefix))})`,
				);
			} else if (event.event === "result") {
				return { value: parseServerSentEventData(event, errorPrefix) as T };
			}
		}
		return undefined;
	};
	try {
		for (;;) {
			const chunk = await reader.read();
			const result = await processEvents(
				chunk.done
					? [...parser.feed(decoder.decode()), ...parser.finish()]
					: parser.feed(decoder.decode(chunk.value, { stream: true })),
			);
			if (result) return result.value;
			if (chunk.done) break;
		}
		throw new Error(`${errorPrefix} (expected result event)`);
	} finally {
		await reader.cancel().catch(() => {});
	}
}

async function readPiServerCompactResponse<T>(response: Response, errorPrefix: string): Promise<T> {
	const contentType = getResponseContentType(response).toLowerCase().split(";")[0]?.trim();
	if (contentType === "text/event-stream") {
		return readPiServerEventStreamJson<T>(response, errorPrefix);
	}
	return readPiServerJson<T>(response, errorPrefix);
}

function isTransientPiServerFetchError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return /fetch failed|network|socket hang up|terminated|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|CONNECT timeout/i.test(
		message,
	);
}

function isTransientPiServerError(error: unknown): boolean {
	if (isTransientPiServerFetchError(error)) return true;
	const message = error instanceof Error ? error.message : String(error);
	return (
		/\b(?:500|502|503|504|524|530)\b/.test(message) ||
		/CONNECT timeout|Bad Gateway|upstream|A timeout occurred/i.test(message)
	);
}

function isRetryablePiServerFailure(phase: PiServerFailurePhase, error: unknown): boolean {
	if (phase === "provider_stream") return true;
	if (phase === "history_reconcile") return false;
	return isTransientPiServerError(error);
}

async function ensurePiServerEventStream(response: Response): Promise<void> {
	const contentType = getResponseContentType(response);
	if (contentType.toLowerCase().split(";")[0]?.trim() === "text/event-stream") {
		return;
	}
	const bodyText = await response.text();
	throw new Error(`pi-server error: ${formatResponseDetails(response, bodyText)}; expected text/event-stream`);
}

function isStaticContextCurrent(sessionId: string, context: Context): boolean {
	const tracked = sessionStaticContextState.get(sessionId);
	if (!tracked) return false;
	if (tracked.systemPrompt === context.systemPrompt && tracked.tools === context.tools) return true;
	const hash = hashStaticContext(context);
	if (hash !== tracked.hash) return false;
	tracked.systemPrompt = context.systemPrompt;
	tracked.tools = context.tools;
	return true;
}

function markStaticContextSent(sessionId: string, context: Context): void {
	const tracked = sessionStaticContextState.get(sessionId);
	if (tracked && tracked.systemPrompt === context.systemPrompt && tracked.tools === context.tools) return;
	sessionStaticContextState.set(sessionId, {
		hash: hashStaticContext(context),
		systemPrompt: context.systemPrompt,
		tools: context.tools,
	});
}

function getStaticContext(context: Context) {
	return {
		systemPrompt: context.systemPrompt,
		tools: context.tools,
	};
}

function markTreeSynced(sessionId: string, tree: PiServerTreeSnapshot): void {
	const prefixHashes = buildPiServerTreePrefixHashes(tree.entries);
	sessionTreeHashes.set(sessionId, prefixHashes[prefixHashes.length - 1]);
	sessionTreeEntryCounts.set(sessionId, tree.entries.length);
	sessionTreeLeafIds.set(sessionId, tree.leafId);
	if (tree.replace) {
		sessionHasTemporaryTree.add(sessionId);
	} else {
		sessionHasTemporaryTree.delete(sessionId);
	}
}

async function fetchPiServerHistory(
	sessionId: string,
	request: ChunkRequest,
	localTree?: PiServerTreeSnapshot,
): Promise<PiServerHistorySnapshot | undefined> {
	const prefixHashes = localTree ? buildPiServerTreePrefixHashes(localTree.entries) : undefined;
	const historyUrl =
		localTree && prefixHashes
			? `/api/session/${encodeURIComponent(sessionId)}/history?entriesFrom=${localTree.entries.length}&baseTreeHash=${encodeURIComponent(prefixHashes[prefixHashes.length - 1])}`
			: `/api/session/${encodeURIComponent(sessionId)}/history`;
	const response = await request.getJson(historyUrl);
	if (response.status === 404) {
		return undefined;
	}
	const history = await readPiServerJson<PiServerHistoryResponse>(response, "Session history reconciliation failed");
	if (history.treePatch && localTree) {
		return {
			entries: [...localTree.entries.slice(0, history.treePatch.entriesFrom), ...history.treePatch.entries],
			leafId: history.treePatch.leafId,
			messages: history.messages ?? [],
		};
	}
	if (!history.entries || history.leafId === undefined || !history.messages) {
		throw new Error("Session history reconciliation failed (response did not include the session tree)");
	}
	return {
		entries: history.entries,
		leafId: history.leafId,
		messages: history.messages,
	};
}

async function applyPiServerHistory(
	sessionId: string,
	snapshot: PiServerHistorySnapshot,
	onHistoryReconciled: ((snapshot: PiServerHistorySnapshot) => void | Promise<void>) | undefined,
): Promise<void> {
	markTreeSynced(sessionId, snapshot);
	await onHistoryReconciled?.(snapshot);
}

async function fetchPiServerRun(
	sessionId: string,
	runId: string,
	request: ChunkRequest,
): Promise<PiServerRunResponse | undefined> {
	const response = await request.getJson(
		`/api/session/${encodeURIComponent(sessionId)}/runs/${encodeURIComponent(runId)}`,
	);
	if (response.status === 404) {
		return undefined;
	}
	return readPiServerJson<PiServerRunResponse>(response, "Session run recovery failed");
}

async function waitForPiServerRunCompletion(
	sessionId: string,
	runId: string,
	request: ChunkRequest,
	options: PiServerStreamOptions | undefined,
): Promise<PiServerRunResponse | undefined> {
	const deadline = Date.now() + DEFAULT_PI_SERVER_RUN_RECOVERY_TIMEOUT_MS;
	for (;;) {
		const run = await fetchPiServerRun(sessionId, runId, request);
		if (!run || run.status !== "running") return run;
		if (Date.now() >= deadline) throw new PiServerRunRecoveryTimeoutError();
		await sleep(PI_SERVER_RUN_RECOVERY_POLL_MS, undefined, { signal: options?.signal });
	}
}

function getKnownServerPrefixIds(sessionId: string, entries: SessionTreeEntry[]): Set<string> | undefined {
	const entryCount = sessionTreeEntryCounts.get(sessionId);
	const treeHash = sessionTreeHashes.get(sessionId);
	if (entryCount === undefined || treeHash === undefined || entryCount > entries.length) {
		return undefined;
	}
	const prefixHashes = buildPiServerTreePrefixHashes(entries);
	if (prefixHashes[entryCount] !== treeHash) {
		return undefined;
	}
	return new Set(entries.slice(0, entryCount).map((entry) => entry.id));
}

function isRecoverableMissingServerState(response: Response, errorCode?: string): boolean {
	if (response.status !== 400 && response.status !== 404) return false;
	return (
		errorCode === "SESSION_NOT_FOUND" ||
		errorCode === "SESSION_NO_STATIC_CONTEXT" ||
		errorCode === "PARENT_ENTRY_NOT_FOUND" ||
		errorCode === "LEAF_ID_NOT_FOUND" ||
		errorCode === "ENTRY_ALREADY_EXISTS"
	);
}

function shouldUseServerHistory(sessionId: string, tree: PiServerTreeSnapshot): boolean {
	return !tree.replace && !sessionHasTemporaryTree.has(sessionId) && (sessionTreeEntryCounts.get(sessionId) ?? 0) > 0;
}

function buildCompactTreeOp(
	sessionId: string,
	tree: PiServerTreeSnapshot,
): { op: PiServerCompactTreeOp | undefined; targetHash: string; diverged: boolean } {
	const targetHash = hashEntries(tree.entries);
	const previousHash = sessionTreeHashes.get(sessionId);
	const previousLeafId = sessionTreeLeafIds.get(sessionId);
	if (!tree.replace && previousHash === targetHash) {
		return {
			op: previousLeafId !== tree.leafId ? { mode: "switch", leafId: tree.leafId } : undefined,
			targetHash,
			diverged: false,
		};
	}
	const syncedIds =
		!tree.replace && !sessionHasTemporaryTree.has(sessionId)
			? getKnownServerPrefixIds(sessionId, tree.entries)
			: undefined;
	if (syncedIds) {
		const deltaEntries = tree.entries.filter((entry) => !syncedIds.has(entry.id));
		if (deltaEntries.length > 0) {
			return {
				op: { mode: "append", entries: deltaEntries, leafId: tree.leafId },
				targetHash,
				diverged: false,
			};
		}
	}
	return {
		op: { mode: "sync", entries: tree.entries, leafId: tree.leafId, ...(tree.replace ? { replace: true } : {}) },
		targetHash,
		diverged: !tree.replace && previousHash !== undefined,
	};
}

function serializeOptions(
	options: (SimpleStreamOptions & PiServerAccountOptions) | undefined,
): SimpleStreamOptions & PiServerAccountOptions {
	return {
		authSource: options?.authSource,
		temperature: options?.temperature,
		maxTokens: options?.maxTokens,
		samplingParams: options?.samplingParams,
		toolChoice: options?.toolChoice,
		deferred: options?.deferred,
		env: options?.env,
		reasoning: options?.reasoning,
		cacheRetention: options?.cacheRetention,
		disableContinuation: options?.disableContinuation,
		sessionId: options?.sessionId,
		apiKey: options?.apiKey,
		headers: options?.headers,
		identity: options?.identity,
		metadata: options?.metadata,
		transport: options?.transport,
		thinkingBudgets: options?.thinkingBudgets,
		timeoutMs: options?.timeoutMs,
		websocketConnectTimeoutMs: options?.websocketConnectTimeoutMs,
		maxRetries: options?.maxRetries,
		maxRetryDelayMs: options?.maxRetryDelayMs,
	};
}

export function streamRawPiServer<TApi extends string>(
	model: Model<TApi>,
	context: Context,
	options?: ModelsApiStreamOptions<TApi> & PiServerAccountOptions,
): Promise<PiServerEventStream> {
	if (options?.transformPreparedStreamOptions) {
		throw new Error("Prepared stream option transforms cannot execute on pi-server");
	}
	return streamPiServer(model, context, {
		authSource: options?.authSource,
		signal: options?.signal,
		sessionId: options?.sessionId,
		onProviderStreamEvent: options?.onProviderStreamEvent,
		onPayload: options?.onPayload,
		onResponse: options?.onResponse,
		fetch: options?.fetch,
		requestKind: "api",
		apiOptions: options ?? {},
	});
}

export function fetchDeferredPiServer(
	model: Model<string>,
	handle: DeferredHandle,
	options?: DeferredFetchOptions & PiServerAccountOptions,
): Promise<PiServerEventStream> {
	return streamPiServer(
		model,
		{ messages: [] },
		{
			...options,
			requestKind: "deferred",
			deferredHandle: handle,
			apiOptions: options,
		},
	);
}

export async function cancelDeferredPiServer(
	model: Model<string>,
	handle: DeferredHandle,
	options?: DeferredCancelOptions & PiServerAccountOptions,
): Promise<void> {
	assertNoCustomPiServerFetch(options);
	const result = await postPiServerModelOperation<{ cancelled: true; stopReason: "stop" }, Model<string>>(
		"/api/cancel-deferred",
		{ model, handle, options: serializeApiOptions(options ?? {}) },
		model,
		options,
	);
	if (result.cancelled !== true || result.stopReason !== "stop")
		throw new Error("pi-server deferred cancellation did not complete");
}

export interface PiServerCompactOptions extends SimpleStreamOptions, PiServerAccountOptions {
	ownerSessionId?: string;
	customInstructions?: string;
	settings?: unknown;
	preparation?: CompactionPreparationOptions;
	/** Fixed-size digest of the exact provider message overlay for this session. */
	cacheContextHash?: string;
	/** Fixed-size digest of the synchronized static prompt and tools. */
	cacheStaticContextHash?: string;
	cacheFallbackReason?: string;
	sessionTree?: PiServerTreeSnapshot;
	onHistoryReconciled?: (snapshot: PiServerHistorySnapshot) => void | Promise<void>;
}

export async function compactPiServer(
	model: Model<any>,
	context: Context,
	options?: PiServerCompactOptions,
): Promise<PiServerCompactionResult> {
	const sessionId = options?.sessionId ?? "default";
	const runId = randomUUID();
	const operation = registerPiServerOperation(options?.ownerSessionId ?? sessionId, sessionId, runId, options?.signal);
	const request = createPiServerRequest(options?.signal);

	try {
		let tree: PiServerTreeSnapshot = options?.sessionTree ?? getLinearTreeFromMessages(context.messages as Message[]);
		let preparation = options?.preparation;
		let prep = buildCompactTreeOp(sessionId, tree);
		if (prep.diverged && shouldUseServerHistory(sessionId, tree)) {
			const snapshot = await fetchPiServerHistory(sessionId, request, tree);
			if (snapshot && snapshot.entries.length > 0) {
				await applyPiServerHistory(sessionId, snapshot, options?.onHistoryReconciled);
				tree = snapshot;
				preparation = undefined;
				prep = buildCompactTreeOp(sessionId, tree);
			}
		}

		let forceSync = false;
		const makeBody = () => {
			const includeStaticContext = forceSync || !isStaticContextCurrent(sessionId, context);
			const treeOp = forceSync
				? ({ mode: "sync", entries: tree.entries, leafId: tree.leafId, replace: true } as const)
				: prep.op;
			return {
				sessionId,
				runId,
				model,
				options: serializeOptions(options),
				...(includeStaticContext ? { staticContext: getStaticContext(context) } : {}),
				...(treeOp ? { tree: treeOp } : {}),
				settings: options?.settings,
				preparation,
				customInstructions: options?.customInstructions,
				cacheContextHash: options?.cacheContextHash,
				cacheStaticContextHash: options?.cacheStaticContextHash,
				cacheFallbackReason: options?.cacheFallbackReason,
				baseTreeHash: prep.targetHash,
			};
		};
		let response = await request.postJson("/api/session/compact", makeBody());
		if (!response.ok) {
			let failure = await readPiServerFailure(response);
			if (!options?.signal?.aborted) {
				if (
					response.status === 409 &&
					failure.code === "SESSION_STATE_CONFLICT" &&
					!tree.replace &&
					!sessionHasTemporaryTree.has(sessionId)
				) {
					const snapshot = await fetchPiServerHistory(sessionId, request, tree);
					if (snapshot && snapshot.entries.length > 0) {
						await applyPiServerHistory(sessionId, snapshot, options?.onHistoryReconciled);
						tree = snapshot;
						preparation = undefined;
						prep = buildCompactTreeOp(sessionId, tree);
					} else {
						forceSync = true;
					}
					response = await request.postJson("/api/session/compact", makeBody());
					if (response.ok) {
						failure = { details: "", code: undefined };
					} else {
						failure = await readPiServerFailure(response);
					}
				} else if (isRecoverableMissingServerState(response, failure.code)) {
					const canReconcile =
						failure.code !== "SESSION_NOT_FOUND" &&
						failure.code !== "SESSION_NO_STATIC_CONTEXT" &&
						shouldUseServerHistory(sessionId, tree);
					resetSessionTracking(sessionId);
					if (canReconcile) {
						const snapshot = await fetchPiServerHistory(sessionId, request, tree);
						if (snapshot && snapshot.entries.length > 0) {
							await applyPiServerHistory(sessionId, snapshot, options?.onHistoryReconciled);
							tree = snapshot;
							preparation = undefined;
							prep = buildCompactTreeOp(sessionId, tree);
						}
					}
					forceSync = true;
					response = await request.postJson("/api/session/compact", makeBody());
					if (response.ok) {
						failure = { details: "", code: undefined };
					} else {
						failure = await readPiServerFailure(response);
					}
				}
			}
			if (!response.ok) {
				throw new Error(`Server compaction failed (${failure.details})`);
			}
		}
		let result: PiServerCompactionResponse;
		try {
			result = await readPiServerCompactResponse<PiServerCompactionResponse>(response, "Server compaction failed");
		} catch (error) {
			if (
				options?.signal?.aborted ||
				error instanceof PiServerResponseError ||
				!getResponseContentType(response).startsWith("text/event-stream")
			)
				throw error;
			const run = await waitForPiServerRunCompletion(sessionId, runId, request, options);
			if (run?.status !== "completed" || !run.compactResult) {
				if (run?.errorMessage) throw new Error(`Server compaction failed: ${run.errorMessage}`);
				throw error;
			}
			result = run.compactResult;
		}
		if (!result.compaction) {
			throw new Error("Server compaction response did not include a compaction result");
		}
		const resultEntries =
			result.entries ??
			(result.treePatch
				? [...tree.entries.slice(0, result.treePatch.entriesFrom), ...result.treePatch.entries]
				: undefined);
		const resultLeafId = result.leafId ?? result.treePatch?.leafId;
		if (!result.compactionEntry || !resultEntries || resultLeafId === undefined) {
			throw new Error("Server compaction response did not include the updated session tree");
		}
		markStaticContextSent(sessionId, context);
		markTreeSynced(sessionId, { entries: resultEntries, leafId: resultLeafId });
		return {
			compaction: result.compaction,
			compactionEntry: result.compactionEntry,
			entries: resultEntries,
			leafId: resultLeafId,
			messages: result.messages ?? [],
		};
	} finally {
		await finishPiServerOperation(operation, options?.signal?.aborted === true);
	}
}

export async function logoutPiServerAntigravity(signal: AbortSignal): Promise<void> {
	const response = await createPiServerRequest(signal).postJson("/api/antigravity/logout", {});
	await readPiServerJson(response, "PiServer Antigravity logout failed");
}

export async function releasePiServerAntigravity(sessionId: string): Promise<void> {
	if (!antigravitySessions.delete(sessionId)) return;
	const response = await createPiServerRequest(AbortSignal.timeout(15_000)).postJson("/api/antigravity/release", {
		sessionId,
	});
	await readPiServerJson(response, "PiServer Antigravity session cleanup failed");
}

/** Compact a session's active or resumable Antigravity conversation on PiServer. */
export async function compactPiServerAntigravity(
	model: Model<any>,
	reply: string,
	options: {
		sessionId: string;
		customInstructions?: string;
		reasoning?: SimpleStreamOptions["reasoning"];
		timeoutMs?: number;
		signal?: AbortSignal;
	},
): Promise<AntigravityCompactResult> {
	const signal = options.signal;
	const runId = randomUUID();
	const operation = registerPiServerOperation(options.sessionId, options.sessionId, runId, signal);
	const request = createPiServerRequest(signal);
	try {
		const response = await request.postJson("/api/antigravity/compact", {
			sessionId: options.sessionId,
			runId,
			model: { ...model, headers: undefined },
			reply,
			customInstructions: options.customInstructions,
			options: {
				reasoning: options.reasoning,
				timeoutMs: options.timeoutMs,
			},
		});
		if (!response.ok)
			return await readPiServerJson<AntigravityCompactResult>(response, "Antigravity compaction failed");
		await ensurePiServerEventStream(response);
		try {
			return await readPiServerEventStreamJson<AntigravityCompactResult>(response, "Antigravity compaction failed");
		} catch (error) {
			if (signal?.aborted || error instanceof PiServerResponseError) throw error;
			const recovered = await waitForPiServerRunCompletion(options.sessionId, runId, request, { signal });
			if (recovered?.status === "completed" && recovered.operationResult) {
				return recovered.operationResult as AntigravityCompactResult;
			}
			if (recovered?.errorMessage) throw new Error(recovered.errorMessage);
			throw error;
		}
	} catch (error) {
		if (signal?.aborted && operation && !operation.cancelConfirmed) {
			await cancelPiServerOperation(operation);
		}
		throw error;
	} finally {
		await finishPiServerOperation(operation, signal?.aborted === true);
	}
}

/** Inject a mid-turn steering prompt into an active Antigravity conversation on PiServer. */
export async function steerPiServerAntigravity(
	sessionId: string,
	prompt: readonly (TextContent | ImageContent)[],
	signal?: AbortSignal,
): Promise<{ steered: boolean }> {
	const response = await createPiServerRequest(signal ?? AbortSignal.timeout(5_000)).postJson(
		"/api/antigravity/steer",
		{
			sessionId,
			prompt,
		},
	);
	return readPiServerJson<{ steered: boolean }>(response, "PiServer Antigravity steer failed");
}

/** List native Antigravity sessions persisted on the PiServer host. */
export async function listPiServerAntigravitySessions(options?: {
	filterCwd?: string;
	limit?: number;
	signal?: AbortSignal;
}): Promise<AcpListedSession[]> {
	const response = await createPiServerRequest(options?.signal).postJson("/api/antigravity/sessions/list", {
		...(options?.filterCwd ? { filterCwd: options.filterCwd } : {}),
		...(options?.limit !== undefined ? { limit: options.limit } : {}),
	});
	const body = await readPiServerJson<{ sessions: AcpListedSession[] }>(
		response,
		"PiServer Antigravity session listing failed",
	);
	return body.sessions ?? [];
}

/** Attach an existing native Antigravity session on PiServer to a Pi session. */
export async function attachPiServerAntigravitySession(
	sessionId: string,
	targetSessionId: string,
	options?: { targetCwd?: string; signal?: AbortSignal },
): Promise<AntigravityAttachResult> {
	const response = await createPiServerRequest(options?.signal).postJson("/api/antigravity/sessions/attach", {
		sessionId,
		targetSessionId,
		...(options?.targetCwd ? { targetCwd: options.targetCwd } : {}),
	});
	const result = await readPiServerJson<AntigravityAttachResult>(
		response,
		"PiServer Antigravity session attach failed",
	);
	antigravitySessions.add(sessionId);
	return result;
}

function buildPiServerContextPrefixes(hashes: readonly string[]): string[] {
	const prefixes = [PI_SERVER_EMPTY_CONTEXT_HASH];
	for (const hash of hashes) prefixes.push(appendPiServerContextHash(prefixes[prefixes.length - 1], hash));
	return prefixes;
}

/** Encode a context as the longest prefix PiServer holds, then messages or the hashes of stored ones. */
function encodePiServerContext(
	messages: readonly Message[],
	hashes: readonly string[],
	prefixes: readonly string[],
	known: { prefixes: Set<string>; messages: Set<string> } | undefined,
): PiServerContextDelta {
	let base = 0;
	if (known) {
		for (let index = hashes.length; index > 0 && base === 0; index--) {
			if (known.prefixes.has(prefixes[index])) base = index;
		}
	} else {
		// A resumed session: its previous request most likely ended before the last assistant reply.
		// A wrong guess costs one whole-context upload.
		base = Math.max(
			0,
			messages.findLastIndex((message) => message.role === "assistant"),
		);
	}
	return {
		...(base > 0 ? { base: prefixes[base] } : {}),
		messages: messages
			.slice(base)
			.map((message, index) => (known?.messages.has(hashes[base + index]) ? hashes[base + index] : message)),
	};
}

function rememberPiServerContext(sessionId: string, hashes: readonly string[], prefixes: readonly string[]): void {
	let known = contextKnowledge.get(sessionId);
	if (!known) {
		known = { prefixes: new Set(), messages: new Set() };
		contextKnowledge.set(sessionId, known);
	}
	for (const prefix of prefixes.slice(1)) known.prefixes.add(prefix);
	for (const hash of hashes) known.messages.add(hash);
}

/** Run a turn of the Pi session's agy conversation on PiServer. */
export async function streamPiServerAntigravity(
	model: Model<string>,
	context: Context,
	options: (SimpleStreamOptions & Pick<PiServerStreamOptions, "antigravityCwd">) | undefined,
	client: AntigravityClient,
): Promise<PiServerEventStream> {
	return streamPiServer({ ...model, headers: undefined }, context, {
		antigravity: client,
		antigravityCwd: options?.antigravityCwd,
		contextStore: "record",
		sessionId: options?.sessionId,
		ownerSessionId: options?.sessionId,
		signal: options?.signal,
		timeoutMs: options?.timeoutMs,
		reasoning: options?.reasoning,
	});
}

export async function streamPiServer(
	model: Model<any>,
	context: Context,
	options?: PiServerStreamOptions,
): Promise<PiServerEventStream> {
	const observeTiming = process.env.PI_TIMING === "1";
	const startedAt = observeTiming ? performance.now() : 0;
	const clientTiming = options?.clientTiming;
	assertNoCustomPiServerFetch(options);
	assertNoCustomPiServerFetch(options?.apiOptions);
	const sessionId = options?.sessionId ?? randomUUID();
	const runId = randomUUID();
	// A one-off request needs no server session, so this client tracks nothing for it either.
	const ephemeral = options?.ephemeral === true || options?.sessionId === undefined;
	const operation = registerPiServerOperation(options?.ownerSessionId ?? sessionId, sessionId, runId, options?.signal);
	const agy = options?.antigravity;
	if (agy) antigravitySessions.add(sessionId);
	const contextMessages = [...(context.messages as Message[]), ...(options?.ephemeralMessages ?? [])];
	const contextStore = options?.contextStore;
	// Only a recorded context teaches this client which prefixes and replies PiServer holds.
	const recordContext = contextStore === "record";
	const contextHashes = contextStore
		? contextMessages.map((message) => hashPiServerContextMessage(message))
		: undefined;
	const contextPrefixes = contextHashes && buildPiServerContextPrefixes(contextHashes);
	let fullContext = false;
	const toolArguments = new Map<number, ToolCallArgumentsStream>();
	const executedToolResults: ToolResultMessage[] = [];
	const stream = Object.assign(createAssistantMessageEventStream(), {
		executedToolResults: agy ? executedToolResults : undefined,
	});
	// Outcomes this client produced for agy. PiServer names their results by tool call ID and timestamp,
	// so the rebuilt message matches the copy PiServer stored byte for byte.
	const clientOutcomes = new Map<string, AgentToolCallOutcome>();
	const setAgyResults = (results: readonly (ToolResultMessage | { toolCallId: string; timestamp: number })[]) => {
		const resolved = results.map((result) =>
			"role" in result
				? result
				: { ...createToolResultMessage(clientOutcomes.get(result.toolCallId)!), timestamp: result.timestamp },
		);
		executedToolResults.splice(0, executedToolResults.length, ...resolved);
	};
	const answerAntigravity = agy
		? async (request: AntigravityCallback, signal: AbortSignal): Promise<unknown> => {
				switch (request.kind) {
					case "tool": {
						if (!agy.executeTool) throw new Error("Pi session cannot execute Antigravity tools");
						const outcome = await agy.executeTool(request.call, partial, signal);
						clientOutcomes.set(outcome.toolCall.id, outcome);
						return outcome;
					}
					case "permission":
						return agy.requestPermission?.(request.title, request.choices, signal);
					case "question": {
						if (!agy.answerQuestion) throw new Error("Pi session cannot answer Antigravity questions");
						const answer = await agy.answerQuestion(request.request, signal);
						clientOutcomes.set(answer.outcome.toolCall.id, answer.outcome);
						return answer;
					}
					case "workspace":
						if (!agy.workspace) throw new Error("Pi session cannot serve Antigravity workspace requests");
						return agy.workspace(request.request, signal);
				}
			}
		: undefined;

	const partial: AssistantMessage = {
		role: "assistant",
		stopReason: "stop",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};

	(async () => {
		let phase: PiServerFailurePhase = "session_init";
		let streamOpened = false;
		let terminalReceived = false;
		let observerFailed = false;
		let callbackFailed = false;
		let callbackError: unknown;
		const agyCallbacks = new Set<Promise<void>>();
		let cacheRetention: CacheRetention | undefined;
		let sessionInitMs: number | undefined;
		let requestStartedAt = startedAt;
		let requestToHeadersMs: number | undefined;
		let firstContentMs: number | undefined;
		let timingPrinted = false;
		let serverTiming:
			| {
					bodyReadyMs: number;
					providerDispatchMs: number;
					upstreamRequestMs?: number;
					upstreamHeadersMs?: number;
					firstContentMs?: number;
			  }
			| undefined;
		const recordTiming = (message?: AssistantMessage): void => {
			if (!observeTiming) return;
			const details = {
				runId,
				provider: model.provider,
				model: model.id,
				...(clientTiming
					? {
							clientPrepareMs: Math.round(startedAt - clientTiming.startedAt),
							clientPrepareFrom: clientTiming.boundary,
						}
					: {}),
				...(sessionInitMs === undefined ? {} : { sessionInitMs }),
				...(requestToHeadersMs === undefined ? {} : { requestToHeadersMs }),
				...(firstContentMs === undefined ? {} : { firstContentMs }),
				...(serverTiming ? { server: serverTiming } : {}),
			};
			if (!timingPrinted) {
				timingPrinted = true;
				console.error(`[pi-server timing] ${JSON.stringify(details)}`);
			}
			if (message) {
				message.diagnostics = [
					...(message.diagnostics ?? []),
					{ type: "pi_server_timing", timestamp: Date.now(), details },
				];
			}
		};
		const requireCacheRetention = options?.requireCacheRetention || options?.onCacheRetentionResolved !== undefined;
		const applyCachePolicy = async (retention: unknown): Promise<void> => {
			try {
				if (retention !== "none" && retention !== "short" && retention !== "long") {
					throw new Error("pi-server cache policy has an invalid cacheRetention");
				}
				if (cacheRetention !== undefined) {
					if (cacheRetention !== retention) throw new Error("pi-server cache policy changed during the same run");
					return;
				}
				cacheRetention = retention;
				await raceWithAbortSignal(
					Promise.resolve().then(() => options?.onCacheRetentionResolved?.(retention)),
					options?.signal,
				);
			} catch (error) {
				observerFailed = true;
				throw error;
			}
		};
		try {
			const request = createPiServerRequest(options?.signal);
			const needsStaticContext = !agy && !ephemeral && !isStaticContextCurrent(sessionId, context);
			let forceStaticContext = false;
			const agyConfig: AntigravityStaticConfig | undefined = agy
				? {
						...(options?.antigravityCwd !== undefined ? { cwd: options.antigravityCwd } : {}),
						...(agy.toolNames ? { tools: [...agy.toolNames] } : {}),
						...(agy.tools ? { toolDefinitions: [...agy.tools] } : {}),
						...(agy.instructions ? { instructions: agy.instructions } : {}),
						...(agy.promptExtension ? { promptExtension: agy.promptExtension } : {}),
						...(agy.additionalDirectories?.length
							? { additionalDirectories: [...agy.additionalDirectories] }
							: {}),
						...(agy.autoApproveTools !== undefined ? { autoApproveTools: [...agy.autoApproveTools] } : {}),
						...(agy.syncTodo !== undefined ? { syncTodo: agy.syncTodo } : {}),
					}
				: undefined;
			const agyConfigHash = agyConfig ? hashAntigravityStaticConfig(agyConfig) : undefined;
			let forceAntigravityConfig = false;
			if (observeTiming) sessionInitMs = Math.round(performance.now() - startedAt);

			const makeBody = () => ({
				sessionId,
				runId,
				...(ephemeral ? { ephemeral: true } : {}),
				...(observeTiming ? { observeTiming: true } : {}),
				model,
				options:
					options?.requestKind === "api" || options?.requestKind === "deferred"
						? serializeApiOptions(options.apiOptions ?? {})
						: serializeOptions(options),
				...(needsStaticContext || forceStaticContext ? { staticContext: getStaticContext(context) } : {}),
				requestKind: options?.requestKind,
				deferredHandle: options?.deferredHandle,
				observeProviderStreamEvents: options?.onProviderStreamEvent !== undefined,
				callbacks: { onPayload: options?.onPayload !== undefined, onResponse: options?.onResponse !== undefined },
				antigravity:
					agy && agyConfig && agyConfigHash
						? {
								questions: !!agy.answerQuestion,
								configHash: agyConfigHash,
								...(forceAntigravityConfig || sentAntigravityConfigs.get(sessionId) !== agyConfigHash
									? { config: agyConfig }
									: {}),
							}
						: undefined,
				...(contextHashes && contextPrefixes
					? {
							context: {
								...(fullContext
									? { messages: contextMessages }
									: encodePiServerContext(
											contextMessages,
											contextHashes,
											contextPrefixes,
											contextKnowledge.get(sessionId),
										)),
								store: contextStore,
							},
						}
					: { contextOverlay: options?.contextOverlay ?? contextMessages }),
			});
			phase = "provider_stream";
			if (observeTiming) requestStartedAt = performance.now();
			let response = await request.postJson("/api/stream", makeBody());
			if (observeTiming) requestToHeadersMs = Math.round(performance.now() - requestStartedAt);

			if (!response.ok) {
				let failure = await readPiServerFailure(response);
				if (failure.code === "CONTEXT_NOT_FOUND" && !options?.signal?.aborted) {
					// PiServer lost the referenced messages; upload this context whole once.
					contextKnowledge.delete(sessionId);
					fullContext = true;
					if (agy) {
						sentAntigravityConfigs.delete(sessionId);
						forceAntigravityConfig = true;
					}
					response = await request.postJson("/api/stream", makeBody());
					failure = response.ok ? { details: "", code: undefined } : await readPiServerFailure(response);
				}
				if (agy && failure.code === "ANTIGRAVITY_CONFIG_NOT_FOUND" && !options?.signal?.aborted) {
					sentAntigravityConfigs.delete(sessionId);
					forceAntigravityConfig = true;
					response = await request.postJson("/api/stream", makeBody());
					failure = response.ok ? { details: "", code: undefined } : await readPiServerFailure(response);
				}
				if (
					!agy &&
					!ephemeral &&
					!options?.signal?.aborted &&
					isRecoverableMissingServerState(response, failure.code)
				) {
					resetSessionTracking(sessionId);
					fullContext = true;
					forceStaticContext = true;
					if (observeTiming) requestStartedAt = performance.now();
					response = await request.postJson("/api/stream", makeBody());
					if (observeTiming) requestToHeadersMs = Math.round(performance.now() - requestStartedAt);
					if (response.ok) {
						failure = { details: "", code: undefined };
					} else {
						failure = await readPiServerFailure(response);
					}
				}
				if (!response.ok) {
					throw new Error(`pi-server error: ${failure.details}`);
				}
			}

			await ensurePiServerEventStream(response);
			streamOpened = true;
			if (agy && agyConfigHash) sentAntigravityConfigs.set(sessionId, agyConfigHash);
			if (!agy && !ephemeral && (needsStaticContext || forceStaticContext)) {
				markStaticContextSent(sessionId, context);
			}
			if (recordContext && contextHashes && contextPrefixes) {
				rememberPiServerContext(sessionId, contextHashes, contextPrefixes);
			}
			const reader = response.body!.getReader();
			const decoder = new TextDecoder();
			const parser = new ServerSentEventParser();

			const consumeEvents = async (events: ServerSentEvent[]): Promise<void> => {
				for (const serverEvent of events) {
					if (callbackError) throw callbackError;
					if (serverEvent.event === "antigravity_tool_results") {
						setAgyResults(
							parseServerSentEventData(serverEvent, "Antigravity tool results") as Parameters<
								typeof setAgyResults
							>[0],
						);
						// PiServer stored these results; the next context references them by hash.
						const known = recordContext ? contextKnowledge.get(sessionId) : undefined;
						for (const result of known ? executedToolResults : []) {
							known!.messages.add(hashPiServerContextJson(JSON.stringify(result)));
						}
						continue;
					}
					if (serverEvent.event === "antigravity_compaction") {
						agy?.showCompaction?.(
							parseServerSentEventData(serverEvent, "Antigravity compaction") as AcpCompactionUpdate,
						);
						continue;
					}
					if (serverEvent.event === "antigravity_tool_call") {
						agy?.showToolCall?.(
							parseServerSentEventData(serverEvent, "Antigravity tool call") as AntigravityToolDisplay,
						);
						continue;
					}
					if (serverEvent.event === "antigravity_plan") {
						const parsedPlan = parseServerSentEventData(serverEvent, "Antigravity plan") as
							| Parameters<NonNullable<AntigravityClient["showPlan"]>>[0]
							| null;
						agy?.showPlan?.(parsedPlan ?? undefined);
						continue;
					}
					if (serverEvent.event === "antigravity_subagent") {
						agy?.showSubagent?.(
							parseServerSentEventData(serverEvent, "Antigravity subagent") as AntigravitySubagentEvent,
						);
						continue;
					}
					if (serverEvent.event === "antigravity_commands") {
						agy?.updateCommands?.(
							parseServerSentEventData(serverEvent, "Antigravity commands") as AcpAvailableCommand[],
						);
						continue;
					}
					if (serverEvent.event === "antigravity_usage") {
						agy?.updateUsage?.(parseServerSentEventData(serverEvent, "Antigravity usage") as AcpUsageUpdate);
						continue;
					}
					if (serverEvent.event === "timing") {
						if (observeTiming)
							serverTiming = parseServerSentEventData(serverEvent, "pi-server timing") as typeof serverTiming;
						continue;
					}
					if (serverEvent.event === "cache_policy") {
						try {
							const policy = parseServerSentEventData(serverEvent, "pi-server cache policy");
							await applyCachePolicy(isObject(policy) ? policy.cacheRetention : undefined);
						} catch (error) {
							observerFailed = true;
							throw error;
						}
						continue;
					}
					if (serverEvent.event === "provider_callback") {
						const callback = parseServerSentEventData(
							serverEvent,
							"pi-server callback",
						) as PiServerProviderCallbackRequest;
						const handled = handleProviderCallback(
							callback,
							model,
							options,
							sessionId,
							runId,
							request,
							answerAntigravity,
						).catch((error: unknown) => {
							callbackFailed = true;
							throw error;
						});
						if (callback.kind !== "antigravity") {
							await handled;
							continue;
						}
						// agy runs tools and terminals in parallel and waits on some of them, so answer each when it settles.
						const running = handled.catch((error: unknown) => {
							callbackError ??= error;
						});
						agyCallbacks.add(running);
						void running.finally(() => agyCallbacks.delete(running));
						continue;
					}
					const proxyEvent = parseServerSentEventData(serverEvent, "pi-server stream") as
						| ProxyAssistantMessageEvent
						| { type: "viewer_watching" };
					if (proxyEvent.type === "viewer_watching") {
						notifyPiServerObserverWatching(sessionId);
						continue;
					}
					if (requireCacheRetention && cacheRetention === undefined && proxyEvent.type !== "error") {
						observerFailed = true;
						throw new Error("pi-server stream is missing its resolved cache policy");
					}
					if (proxyEvent.type === "provider_stream_event") {
						try {
							await options?.onProviderStreamEvent?.(proxyEvent.data, proxyEvent.model);
						} catch (error) {
							observerFailed = true;
							throw error;
						}
						continue;
					}
					const event = processProxyEvent(proxyEvent, partial, toolArguments);
					if (!event) continue;
					const finalMessage =
						event.type === "done" ? event.message : event.type === "error" ? event.error : undefined;
					if (
						observeTiming &&
						firstContentMs === undefined &&
						(((event.type === "text_delta" ||
							event.type === "thinking_delta" ||
							event.type === "toolcall_delta") &&
							event.delta.length > 0) ||
							finalMessage?.content.some((block) =>
								block.type === "text"
									? block.text.length > 0
									: block.type === "thinking"
										? block.thinking.length > 0
										: block.name.length > 0,
							))
					) {
						firstContentMs = Math.round(performance.now() - requestStartedAt);
						recordTiming();
					}
					if (finalMessage) recordTiming(finalMessage);
					if (event.type === "done" || event.type === "error") terminalReceived = true;
					if (event.type === "done" && recordContext) {
						// PiServer stored this reply with the level the agent loop records on it.
						const reply = { ...event.message, thinkingLevel: options?.reasoning ?? "off" };
						contextKnowledge.get(sessionId)?.messages.add(hashPiServerContextJson(JSON.stringify(reply)));
					}
					stream.push(event);
				}
			};

			while (true) {
				const { done, value } = await reader.read();
				if (done) break;

				if (options?.signal?.aborted) {
					throw new Error("Request aborted by user");
				}

				await consumeEvents(parser.feed(decoder.decode(value, { stream: true })));
			}
			await consumeEvents(parser.feed(decoder.decode()));
			await consumeEvents(parser.finish());
			// Only agy streams wait here; others keep cleanup in the turn that delivered their terminal event.
			if (agyCallbacks.size > 0) await Promise.all(agyCallbacks);
			if (callbackError) throw callbackError;

			if (options?.signal?.aborted) {
				throw new Error("Request aborted by user");
			}
			if (!terminalReceived) {
				throw new Error("pi-server stream ended before a terminal response event");
			}

			stream.end();
		} catch (error) {
			// Settle tools still running for agy before the turn reports its failure.
			if (agyCallbacks.size > 0) await Promise.allSettled(agyCallbacks);
			let errorMessage = error instanceof Error ? error.message : String(error);
			// Same-run recovery only applies to an interrupted event-stream. HTTP/proxy
			// failures before the stream starts (502/504/fetch failed) never opened a run
			// we can poll; attempting recovery against a down proxy reclassifies the error
			// as history_reconcile and blocks session auto-retry.
			if (
				!options?.signal?.aborted &&
				phase === "provider_stream" &&
				streamOpened &&
				!terminalReceived &&
				!observerFailed &&
				!callbackFailed
			) {
				try {
					const recoveredRun = await waitForPiServerRunCompletion(
						sessionId,
						runId,
						createPiServerRequest(options?.signal),
						options,
					);
					if (
						recoveredRun?.cacheRetention !== undefined ||
						(requireCacheRetention && recoveredRun?.status === "completed")
					) {
						await applyCachePolicy(recoveredRun?.cacheRetention);
					}
					if (recoveredRun?.status === "completed" && recoveredRun.message) {
						if (agy) setAgyResults(recoveredRun.executedToolResults ?? []);
						recordTiming(recoveredRun.message);
						switch (recoveredRun.message.stopReason) {
							case "stop":
							case "length":
							case "toolUse":
							case "deferred":
								stream.push({
									type: "done",
									reason: recoveredRun.message.stopReason,
									message: recoveredRun.message,
								});
								break;
							case "aborted":
								stream.push({ type: "error", reason: "aborted", error: recoveredRun.message });
								break;
							case "error":
								stream.push({ type: "error", reason: "error", error: recoveredRun.message });
								break;
						}
						stream.end();
						return;
					}
					if (recoveredRun?.status === "failed" && recoveredRun.errorMessage) {
						if (recoveredRun.message) {
							if (agy) setAgyResults(recoveredRun.executedToolResults ?? []);
							recordTiming(recoveredRun.message);
							stream.push({ type: "error", reason: "error", error: recoveredRun.message });
							stream.end();
							return;
						}
						errorMessage = recoveredRun.errorMessage;
					}
					if (recoveredRun?.status === "aborted") {
						if (agy && recoveredRun.message) {
							setAgyResults(recoveredRun.executedToolResults ?? []);
							Object.assign(partial, recoveredRun.message);
						}
						errorMessage = recoveredRun.errorMessage ?? "pi-server run aborted";
					}
				} catch (recoveryError) {
					phase = "history_reconcile";
					errorMessage = recoveryError instanceof Error ? recoveryError.message : String(recoveryError);
				}
			}
			if (
				(options?.signal?.aborted || callbackFailed || observerFailed) &&
				operation &&
				!operation.cancelConfirmed
			) {
				try {
					await cancelPiServerOperation(operation);
				} catch (cancelError) {
					errorMessage = `${errorMessage}; cancellation failed: ${
						cancelError instanceof Error ? cancelError.message : String(cancelError)
					}`;
				}
			}
			if (agy && operation?.cancelResult?.message) {
				setAgyResults(operation.cancelResult.executedToolResults ?? []);
				Object.assign(partial, operation.cancelResult.message);
			}
			const reason = options?.signal?.aborted ? "aborted" : "error";
			partial.stopReason = reason;
			partial.errorMessage = errorMessage;
			partial.diagnostics = [
				...(partial.diagnostics ?? []),
				{
					type: "pi_server_failure",
					timestamp: Date.now(),
					error: { name: error instanceof Error ? error.name : "Error", message: errorMessage },
					details: {
						phase,
						source: "pi-server",
						retryable: !agy && !callbackFailed && !observerFailed && isRetryablePiServerFailure(phase, error),
					},
				},
			];
			recordTiming(partial);
			stream.push({
				type: "error",
				reason,
				error: partial,
			});
			stream.end();
		} finally {
			try {
				await finishPiServerOperation(
					operation,
					options?.signal?.aborted === true || callbackFailed || observerFailed,
				);
			} catch {
				// The owning session's cancellation helper reports the failure and keeps
				// this operation registered for a retry.
			}
		}
	})();

	return stream;
}

function processProxyEvent(
	proxyEvent: ProxyAssistantMessageEvent,
	partial: AssistantMessage,
	toolArguments: Map<number, ToolCallArgumentsStream>,
): AssistantMessageEvent | undefined {
	switch (proxyEvent.type) {
		case "provider_stream_event":
			return undefined;
		case "start":
			return { type: "start", partial };
		case "text_start":
			partial.content[proxyEvent.contentIndex] = { type: "text", text: "" };
			return { type: "text_start", contentIndex: proxyEvent.contentIndex, partial };
		case "text_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "text") {
				content.text += proxyEvent.delta;
				return { type: "text_delta", contentIndex: proxyEvent.contentIndex, delta: proxyEvent.delta, partial };
			}
			throw new Error("Received text_delta for non-text content");
		}
		case "text_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "text") {
				content.textSignature = proxyEvent.contentSignature;
				return { type: "text_end", contentIndex: proxyEvent.contentIndex, content: content.text, partial };
			}
			throw new Error("Received text_end for non-text content");
		}
		case "thinking_start":
			partial.content[proxyEvent.contentIndex] = { type: "thinking", thinking: "" };
			return { type: "thinking_start", contentIndex: proxyEvent.contentIndex, partial };
		case "thinking_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "thinking") {
				content.thinking += proxyEvent.delta;
				return { type: "thinking_delta", contentIndex: proxyEvent.contentIndex, delta: proxyEvent.delta, partial };
			}
			throw new Error("Received thinking_delta for non-thinking content");
		}
		case "thinking_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "thinking") {
				content.thinkingSignature = proxyEvent.contentSignature;
				return { type: "thinking_end", contentIndex: proxyEvent.contentIndex, content: content.thinking, partial };
			}
			throw new Error("Received thinking_end for non-thinking content");
		}
		case "toolcall_start":
			partial.content[proxyEvent.contentIndex] = {
				type: "toolCall",
				id: proxyEvent.id,
				name: proxyEvent.toolName,
				arguments: {},
			};
			toolArguments.set(proxyEvent.contentIndex, new ToolCallArgumentsStream());
			return { type: "toolcall_start", contentIndex: proxyEvent.contentIndex, partial };
		case "toolcall_delta": {
			const content = partial.content[proxyEvent.contentIndex];
			const args = toolArguments.get(proxyEvent.contentIndex);
			if (content?.type === "toolCall" && args !== undefined) {
				partial.content[proxyEvent.contentIndex] = { ...content, arguments: args.append(proxyEvent.delta) };
				return { type: "toolcall_delta", contentIndex: proxyEvent.contentIndex, delta: proxyEvent.delta, partial };
			}
			throw new Error("Received toolcall_delta for non-toolCall content");
		}
		case "toolcall_end": {
			const content = partial.content[proxyEvent.contentIndex];
			if (content?.type === "toolCall") {
				toolArguments.delete(proxyEvent.contentIndex);
				Object.assign(content, proxyEvent.toolCall);
				return { type: "toolcall_end", contentIndex: proxyEvent.contentIndex, toolCall: content, partial };
			}
			return undefined;
		}
		case "done":
			if (proxyEvent.message) return { type: "done", reason: proxyEvent.reason, message: proxyEvent.message };
			partial.stopReason = proxyEvent.reason;
			partial.usage = proxyEvent.usage;
			partial.deferred = proxyEvent.deferred;
			return { type: "done", reason: proxyEvent.reason, message: partial };
		case "error":
			if (proxyEvent.message) return { type: "error", reason: proxyEvent.reason, error: proxyEvent.message };
			partial.stopReason = proxyEvent.reason;
			partial.errorMessage = proxyEvent.errorMessage;
			partial.usage = proxyEvent.usage;
			return { type: "error", reason: proxyEvent.reason, error: partial };
		default: {
			const _exhaustiveCheck: never = proxyEvent;
			console.warn(`Unhandled proxy event type: ${(proxyEvent as any).type}`);
			return undefined;
		}
	}
}

export { getServerUrl, getAuthToken };

function serializeApiOptions(options: StreamOptions): ProviderStreamOptions {
	const {
		signal: _signal,
		fetch: _fetch,
		onPayload: _onPayload,
		onResponse: _onResponse,
		onProviderStreamEvent: _onProviderStreamEvent,
		telemetry: _telemetry,
		...serialized
	} = options;
	return serialized;
}

export async function generateImagesPiServer(
	model: ImageModel<ImageApi>,
	context: ImagesContext,
	options?: ImagesOptions & PiServerAccountOptions,
): Promise<AssistantImages> {
	assertNoCustomPiServerFetch(options);
	return postPiServerModelOperation<AssistantImages, ImageModel<ImageApi>>(
		"/api/generate-images",
		{
			model,
			context,
			options: {
				authSource: options?.authSource,
				apiKey: options?.apiKey,
				env: options?.env,
				headers: options?.headers,
				identity: options?.identity,
				metadata: options?.metadata,
				aspectRatio: options?.aspectRatio,
				size: options?.size,
				timeoutMs: options?.timeoutMs,
				maxRetries: options?.maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs,
			},
		},
		model,
		options,
	);
}

export async function classifyPiServer(
	model: ClassifierModel<ClassifierApi>,
	context: ClassifierContext,
	options?: ClassifierOptions & PiServerAccountOptions,
): Promise<ClassifierResult> {
	assertNoCustomPiServerFetch(options);
	return postPiServerModelOperation<ClassifierResult, ClassifierModel<ClassifierApi>>(
		"/api/classify",
		{
			model,
			context,
			options: {
				authSource: options?.authSource,
				apiKey: options?.apiKey,
				env: options?.env,
				headers: options?.headers,
				identity: options?.identity,
				temperature: options?.temperature,
				timeoutMs: options?.timeoutMs,
				maxRetries: options?.maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs,
			},
		},
		model,
		options,
	);
}

function assertNoCustomPiServerFetch(options?: Pick<ProviderRequestOptions<AnyModel>, "fetch">): void {
	if (options?.fetch) throw new Error("Custom fetch functions cannot execute on pi-server");
}

async function handleProviderCallback<TModel extends AnyModel>(
	callback: PiServerProviderCallbackRequest,
	model: TModel,
	options: ProviderRequestOptions<TModel> | undefined,
	sessionId: string,
	runId: string,
	request: ChunkRequest,
	answerAntigravity?: (request: AntigravityCallback, signal: AbortSignal) => Promise<unknown>,
): Promise<void> {
	if (
		!callback ||
		typeof callback.callbackId !== "string" ||
		!callback.model ||
		callback.model.provider !== model.provider ||
		callback.model.id !== model.id ||
		callback.model.api !== model.api ||
		getModelType(callback.model) !== getModelType(model)
	) {
		throw new Error("pi-server provider callback has an invalid model or callback identity");
	}
	const remoteModel = callback.model as TModel;
	let result: unknown;
	let failure: unknown;
	let failed = false;
	try {
		if (callback.kind === "payload") {
			if (!options?.onPayload) throw new Error("Unexpected pi-server payload callback");
			const replacement = await raceWithAbortSignal(
				Promise.resolve().then(() => options.onPayload!(callback.payload, remoteModel)),
				options.signal,
			);
			result = replacement === undefined ? callback.payload : replacement;
		} else if (callback.kind === "response") {
			if (!options?.onResponse) throw new Error("Unexpected pi-server response callback");
			await raceWithAbortSignal(
				Promise.resolve().then(() => options.onResponse!(callback.response, remoteModel)),
				options.signal,
			);
		} else if (callback.kind === "antigravity") {
			if (!answerAntigravity) throw new Error("Unexpected pi-server Antigravity callback");
			result = await answerAntigravity(callback.request, operationSignal(options?.signal));
		} else {
			throw new Error("Unknown pi-server provider callback kind");
		}
	} catch (error) {
		if (options?.signal?.aborted) throw error;
		failure = error;
		failed = true;
	}
	const response = await request.postJson("/api/provider-callback", {
		sessionId,
		runId,
		callbackId: callback.callbackId,
		result,
		error: !failed
			? undefined
			: {
					name: failure instanceof Error ? failure.name : "Error",
					message: failure instanceof Error ? failure.message : String(failure),
				},
	});
	const reply = await readPiServerJson<{ accepted: boolean; callbackId: string; runId: string }>(
		response,
		"pi-server callback reply failed",
	);
	if (!reply.accepted || reply.callbackId !== callback.callbackId || reply.runId !== runId) {
		throw new Error("pi-server callback reply did not acknowledge the pending callback");
	}
	if (failed) throw failure;
}

async function postPiServerModelOperation<T, TModel extends AnyModel>(
	endpoint: "/api/generate-images" | "/api/classify" | "/api/cancel-deferred",
	body: Record<string, unknown>,
	model: TModel,
	options?: ProviderRequestOptions<TModel>,
): Promise<T> {
	const signal = options?.signal;
	const sessionId = randomUUID();
	const runId = randomUUID();
	const operation = registerPiServerOperation(sessionId, sessionId, runId, signal);
	const request = createPiServerRequest(signal);
	let callbackFailed = false;
	try {
		const response = await request.postJson(endpoint, {
			...body,
			sessionId,
			runId,
			// The operation ID is this request's own, so PiServer keeps no viewer thread for it.
			ephemeral: true,
			callbacks: { onPayload: options?.onPayload !== undefined, onResponse: options?.onResponse !== undefined },
		});
		if (!response.ok) return await readPiServerJson<T>(response, "pi-server model operation failed");
		await ensurePiServerEventStream(response);
		try {
			return await readPiServerEventStreamJson<T>(response, "pi-server model operation failed", async (callback) => {
				try {
					await handleProviderCallback(callback, model, options, sessionId, runId, request);
				} catch (error) {
					callbackFailed = true;
					throw error;
				}
			});
		} catch (error) {
			if (signal?.aborted || callbackFailed || error instanceof PiServerResponseError) throw error;
			const recovered = await waitForPiServerRunCompletion(sessionId, runId, request, { signal });
			if (recovered?.operationResult) return recovered.operationResult as T;
			throw error;
		}
	} catch (error) {
		if ((signal?.aborted || callbackFailed) && operation && !operation.cancelConfirmed)
			await cancelPiServerOperation(operation);
		throw error;
	} finally {
		await finishPiServerOperation(operation, signal?.aborted === true || callbackFailed);
	}
}
