import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { createServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import {
	type AgentToolCallOutcome,
	type CompactionCacheRequestOptions,
	type CompactionPreparationOptions,
	type CompactionSettings,
	compactLegacy,
	convertToLlm,
	DEFAULT_COMPACTION_SETTINGS,
	type LegacyCompactResult,
	type ProxyAssistantMessageEvent,
	prepareLegacyCompaction,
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
	cleanupSessionResources,
	createModels,
	createProvider,
	type DeferredCancelOptions,
	type DeferredHandle,
	type ImageApi,
	type ImageContent,
	type ImageModel,
	type ImagesContext,
	type ImagesOptions,
	type KnownClassifierApi,
	type Message,
	type Model,
	type Models,
	type ModelsSimpleStreamOptions,
	normalizeContext,
	type ProviderClassifier,
	type ProviderRequestOptions,
	type ProviderResponse,
	type ProviderStreamOptions,
	type ProviderStreams,
	type SimpleStreamOptions,
	type TextContent,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import { cloudflareWorkersAISystemOneApi } from "@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one.lazy";
import { llamaCppClassifyApi } from "@earendil-works/pi-ai/api/llama-cpp-classify.lazy";
import { openAIDecisionsApi } from "@earendil-works/pi-ai/api/openai-decisions.lazy";
import { piDecisionApi } from "@earendil-works/pi-ai/api/pi-decision.lazy";
import { piImageApi } from "@earendil-works/pi-ai/api/pi-image.lazy";
import { typesafeSystemOneApi } from "@earendil-works/pi-ai/api/typesafe-system-one.lazy";
import {
	getBuiltinProviderForModel,
	getEnvApiKey,
	getImagesApiProvider,
	stream as streamApi,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { builtinModels } from "@earendil-works/pi-ai/providers/all";
import { getProviderEnvValue } from "@earendil-works/pi-ai/utils/provider-env";
import {
	ANTIGRAVITY_PROVIDER,
	type AntigravityCallback,
	type AntigravityClient,
	type AntigravityCompactResult,
	type AntigravityInstructions,
	type AntigravityRuntime,
	logoutAntigravity,
} from "@earendil-works/pi-coding-agent/antigravity";
import {
	type AntigravityStaticConfig,
	buildPiServerTreePrefixHashes,
	hashPiServerProviderMessages,
	type PiServerCompactTreeOp,
	type PiServerContextDelta,
	type PiServerProviderCallbackRequest,
} from "@earendil-works/pi-coding-agent/pi-server-protocol";
import { decodePiServerBody } from "@earendil-works/pi-coding-agent/pi-server-request";
import { accountProvider, ServerAccounts } from "./accounts.ts";
import { withAnthropicSubscription } from "./anthropic-subscription.ts";
import { AntigravityCatalog } from "./antigravity-catalog.ts";
import { AntigravitySessions } from "./antigravity-sessions.ts";
import type { ServerConfig } from "./config.ts";
import { loadConfig } from "./config.ts";
import { ContextStore } from "./context-store.ts";
import { PiServerError, PiServerErrorCode, type PiServerErrorResponse } from "./error-codes.ts";
import { encodeErrorEvent, encodeProxyEvent } from "./event-encoding.ts";
import { logProviderFailure } from "./provider-failure-log.ts";
import { PublicCatalogRequestError, PublicModelCatalog } from "./public-model-catalog.ts";
import { ReceiveUploadError, receiveUpload } from "./receive-upload.ts";
import { CHUNK_ENDPOINT, type RequestVersion, receiveRequestChunk } from "./request-chunks.ts";
import {
	deletePersistedSession,
	flushPersistedSessions,
	loadPersistedSessions,
	savePersistedSession,
} from "./session-persistence.ts";
import {
	appendCompactionEntry,
	appendSessionEntries,
	deleteSession as deleteSessionFromStore,
	getOrCreateSession,
	getSession,
	getSessionBranch,
	listSessions,
	replaceSessionTree,
	type SessionState,
	type SessionStaticContext,
	setStaticContext,
	switchSessionLeaf,
} from "./session-store.ts";
import { ViewerHttp } from "./viewer-http.ts";
import type { ViewerDeleteResult } from "./viewer-types.ts";

export { loadConfig, type ServerConfig } from "./config.ts";

interface ServerRuntime extends ServerConfig {
	accounts: ServerAccounts;
	antigravity: AntigravitySessions;
	antigravityCatalog: AntigravityCatalog;
	contexts: ContextStore;
	viewer: ViewerHttp;
	activeStreams: Map<string, Set<ServerResponse>>;
	deletingSessions: Map<string, Promise<void>>;
	requestVersion: RequestVersion;
}

interface StreamRequestBody {
	sessionId: string;
	runId?: string;
	model: Model<any>;
	options?: SimpleStreamOptions & { authSource?: "server-account" };
	staticContext?: SessionStaticContext;
	ephemeralMessages?: Message[];
	contextOverlay?: Message[];
	/** The session's context as a delta against the server's context store. */
	context?: PiServerContextDelta;
	/**
	 * A one-off request under its own request ID, such as a branch summary or an extension
	 * completion. It sends its context inline, and PiServer keeps no session or viewer thread for it.
	 */
	ephemeral?: boolean;
	observeProviderStreamEvents?: boolean;
	observeTiming?: boolean;
	requestKind?: "api" | "simple" | "deferred";
	deferredHandle?: DeferredHandle;
	callbacks?: { onPayload?: boolean; onResponse?: boolean };
	/**
	 * A turn of the Pi session's agy conversation, with the client's UI, workspace, Pi tools, and the
	 * instructions PiServer forwards via ACP systemPrompt.append.
	 */
	antigravity?: {
		questions: boolean;
		configHash?: string;
		config?: AntigravityStaticConfig;
		cwd?: string;
		tools?: string[];
		instructions?: AntigravityInstructions;
		promptExtension?: string;
		additionalDirectories?: string[];
		autoApproveTools?: string[];
		syncTodo?: boolean;
	};
}

interface SessionCompactBody {
	sessionId: string;
	runId?: string;
	model: Model<any>;
	options?: SimpleStreamOptions & { authSource?: "server-account" };
	staticContext?: SessionStaticContext;
	tree?: PiServerCompactTreeOp;
	settings?: CompactionSettings;
	preparation?: CompactionPreparationOptions;
	customInstructions?: string;
	cacheContextHash?: string;
	cacheStaticContextHash?: string;
	cacheFallbackReason?: string;
	baseTreeHash?: string;
	fullResponse?: boolean;
}

function createRequestModels(model: Model<any>, options: SimpleStreamOptions) {
	const models = createModels();
	const builtin = getBuiltinProviderForModel(model);
	const requestApiStream: ProviderStreams["stream"] = (requestModel, context, streamOptions) => {
		const requestOptions = withAnthropicSubscription(requestModel, streamOptions ?? {});
		return builtin
			? builtin.stream(requestModel, context, requestOptions)
			: streamApi(requestModel, context, requestOptions as ProviderStreamOptions);
	};
	const requestStream: ProviderStreams["streamSimple"] = (requestModel, context, streamOptions) => {
		const requestOptions = withAnthropicSubscription(requestModel, {
			...streamOptions,
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
		});
		return builtin
			? builtin.streamSimple(requestModel, context, requestOptions)
			: streamSimple(requestModel, context, requestOptions);
	};
	models.setProvider(
		createProvider({
			id: model.provider,
			name: model.provider,
			models: [model],
			auth: builtin
				? {
						...builtin.auth,
						apiKey: {
							name: builtin.auth.apiKey?.name ?? "pi-server request auth",
							resolve: async (request) => {
								const resolved = await builtin.auth.apiKey?.resolve(request);
								if (resolved) return resolved;
								// Declared request credentials are validated by the native provider.
								if (
									options.apiKey !== undefined ||
									options.headers !== undefined ||
									model.headers !== undefined
								) {
									return { auth: { apiKey: options.apiKey, headers: options.headers }, env: options.env };
								}
								return undefined;
							},
						},
					}
				: {
						apiKey: {
							name: "pi-server request auth",
							resolve: async () => ({ auth: { apiKey: options.apiKey, headers: options.headers } }),
						},
					},
			api: {
				stream: requestApiStream,
				streamSimple: requestStream,
			},
		}),
	);
	return models;
}

interface StreamRunRecord {
	callbacks: Map<string, { resolve: (result: unknown) => void; reject: (error: Error) => void }>;
	callbackConnectionClosed: boolean;
	sessionId: string;
	runId: string;
	kind: "stream" | "compact" | "image" | "classifier" | "deferred-cancel";
	status: "running" | "completed" | "failed" | "aborted";
	message?: AssistantMessage;
	executedToolResults?: readonly ToolResultMessage[];
	cacheRetention?: CacheRetention;
	compactResult?: SessionCompactSuccessBody;
	operationResult?:
		| AssistantImages
		| ClassifierResult
		| AntigravityCompactResult
		| { cancelled: true; stopReason: "stop" | "aborted"; errorMessage?: string };
	errorMessage?: string;
	createdAt: number;
	updatedAt: number;
	cancelRequested: boolean;
	controller: AbortController;
	settled: Promise<void>;
	resolveSettled: (() => void) | undefined;
}

const STREAM_HEARTBEAT = ": keep-alive\n\n";
const STREAM_HEARTBEAT_INTERVAL_MS = 25_000;
const STREAM_RUN_TTL_MS = 60 * 60 * 1000; // 1 hour
const streamRuns = new Map<string, StreamRunRecord>();

function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

function registerActiveStream(config: ServerRuntime, sessionId: string, res: ServerResponse): () => void {
	let streams = config.activeStreams.get(sessionId);
	if (!streams) {
		streams = new Set();
		config.activeStreams.set(sessionId, streams);
	}
	streams.add(res);
	return () => {
		streams.delete(res);
		if (streams.size === 0) config.activeStreams.delete(sessionId);
	};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const data = JSON.stringify(body);
	res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) });
	res.end(data);
}

function sendError(
	res: ServerResponse,
	status: number,
	message: string,
	code?: PiServerErrorCode,
	details?: Record<string, unknown>,
): void {
	const body: PiServerErrorResponse = { error: message };
	if (code) body.code = code;
	if (details) body.details = details;
	sendJson(res, status, body);
}

function logRequestError(req: IncomingMessage, error: unknown): void {
	const message = error instanceof Error ? error.stack || error.message : String(error);
	console.error(`${req.method ?? "UNKNOWN"} ${req.url ?? "/"} failed: ${message}`);
}

function sessionResponseBody(session: SessionState) {
	return {
		sessionId: session.sessionId,
		staticContextHash: session.staticContextHash,
		treeHash: session.treeHash,
		messageCount: session.messages.length,
		entryCount: session.entries.length,
		leafId: session.leafId,
		revision: session.revision,
	};
}

function persistSession(config: ServerRuntime, session: SessionState): void {
	const changed = session.persistenceChange !== undefined;
	void savePersistedSession(config.sessionStoreDir, session).catch((error: unknown) => {
		console.error(`Failed to persist session ${session.sessionId}:`, error);
	});
	if (!changed) return;
	void config.viewer.store.refreshSession(session.sessionId).catch((error: unknown) => {
		console.error(`Failed to refresh viewer session ${session.sessionId}:`, error);
	});
}

function sessionDeletedSince(sessionId: string, checkpoint: RequestVersion): boolean {
	let deletion = checkpoint.deletion;
	while (deletion) {
		if (deletion.sessionId === sessionId) return true;
		deletion = deletion.next.deletion;
	}
	return false;
}

function recordSessionActivity(config: ServerRuntime, sessionId: string, checkpoint: RequestVersion): void {
	if (config.deletingSessions.has(sessionId) || sessionDeletedSince(sessionId, checkpoint)) return;
	try {
		config.viewer.store.recordActivity(sessionId);
	} catch (error) {
		console.error(`Failed to record viewer activity for session ${sessionId}:`, error);
	}
}

function runKey(sessionId: string, runId: string): string {
	return `${sessionId}\0${runId}`;
}

function getStreamRun(sessionId: string, runId: string): StreamRunRecord | undefined {
	return streamRuns.get(runKey(sessionId, runId));
}

function createRunRecord(sessionId: string, runId: string, kind: StreamRunRecord["kind"]): StreamRunRecord {
	let resolveSettled: (() => void) | undefined;
	const settled = new Promise<void>((resolve) => {
		resolveSettled = resolve;
	});
	return {
		callbacks: new Map(),
		callbackConnectionClosed: false,
		sessionId,
		runId,
		kind,
		status: "running",
		createdAt: Date.now(),
		updatedAt: Date.now(),
		cancelRequested: false,
		controller: new AbortController(),
		settled,
		resolveSettled,
	};
}

function settleRun(run: StreamRunRecord | undefined): void {
	if (!run) return;
	rejectProviderCallbacks(run, new Error("Provider run settled before callback reply"));
	const resolve = run.resolveSettled;
	run.resolveSettled = undefined;
	resolve?.();
}

function startStreamRun(sessionId: string, runId: string, kind: StreamRunRecord["kind"] = "stream"): StreamRunRecord {
	const existing = getStreamRun(sessionId, runId);
	if (existing?.status === "completed" || existing?.status === "aborted") return existing;
	const run = existing ?? createRunRecord(sessionId, runId, kind);
	if (existing) {
		run.callbackConnectionClosed = false;
		run.message = undefined;
		run.executedToolResults = undefined;
		run.cacheRetention = undefined;
		run.errorMessage = undefined;
		run.cancelRequested = false;
		run.controller = new AbortController();
		let resolveSettled: (() => void) | undefined;
		run.settled = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});
		run.resolveSettled = resolveSettled;
	}
	run.kind = kind;
	run.status = "running";
	run.updatedAt = Date.now();
	streamRuns.set(runKey(sessionId, runId), run);
	return run;
}

function streamRunResponseBody(run: StreamRunRecord) {
	return {
		sessionId: run.sessionId,
		runId: run.runId,
		status: run.status,
		createdAt: run.createdAt,
		updatedAt: run.updatedAt,
		...(run.message ? { message: run.message } : {}),
		...(run.executedToolResults ? { executedToolResults: run.executedToolResults } : {}),
		...(run.cacheRetention !== undefined ? { cacheRetention: run.cacheRetention } : {}),
		...(run.compactResult ? { compactResult: run.compactResult } : {}),
		...(run.operationResult ? { operationResult: run.operationResult } : {}),
		...(run.errorMessage ? { errorMessage: run.errorMessage } : {}),
	};
}

function replayStreamRun(run: StreamRunRecord): ProxyAssistantMessageEvent[] {
	if (!run.message) return [];
	if (
		run.message.stopReason !== "stop" &&
		run.message.stopReason !== "length" &&
		run.message.stopReason !== "toolUse" &&
		run.message.stopReason !== "deferred"
	) {
		return [];
	}
	const events: ProxyAssistantMessageEvent[] = [{ type: "start" }];
	for (const [contentIndex, content] of run.message.content.entries()) {
		switch (content.type) {
			case "text":
				events.push(
					{ type: "text_start", contentIndex },
					{ type: "text_delta", contentIndex, delta: content.text },
					{ type: "text_end", contentIndex, contentSignature: content.textSignature },
				);
				break;
			case "thinking":
				events.push(
					{ type: "thinking_start", contentIndex },
					{ type: "thinking_delta", contentIndex, delta: content.thinking },
					{ type: "thinking_end", contentIndex, contentSignature: content.thinkingSignature },
				);
				break;
			case "toolCall":
				events.push(
					{ type: "toolcall_start", contentIndex, id: content.id, toolName: content.name },
					{ type: "toolcall_delta", contentIndex, delta: JSON.stringify(content.arguments) },
					{ type: "toolcall_end", contentIndex, toolCall: content },
				);
				break;
			default:
				break;
		}
	}
	events.push({
		type: "done",
		reason: run.message.stopReason,
		usage: run.message.usage,
		deferred: run.message.deferred,
		message: run.message,
	});
	return events;
}

function completeStreamRun(run: StreamRunRecord | undefined, message: AssistantMessage): void {
	if (!run) return;
	if (run.cancelRequested) {
		run.status = "aborted";
		run.message = run.executedToolResults ? message : undefined;
		run.errorMessage = "Stream run aborted";
		run.updatedAt = Date.now();
		return;
	}
	run.status = "completed";
	run.message = message;
	run.errorMessage = undefined;
	run.updatedAt = Date.now();
}

function failStreamRun(run: StreamRunRecord | undefined, errorMessage: string, message?: AssistantMessage): void {
	if (!run) return;
	if (run.cancelRequested) {
		run.status = "aborted";
		if (run.executedToolResults) run.message = message;
		run.errorMessage = "Stream run aborted";
		run.updatedAt = Date.now();
		return;
	}
	run.status = "failed";
	run.message = message;
	run.errorMessage = errorMessage;
	run.updatedAt = Date.now();
}

function touchStreamRun(run: StreamRunRecord | undefined): void {
	if (run) run.updatedAt = Date.now();
}

function rejectProviderCallbacks(run: StreamRunRecord, error: Error): void {
	const pending = [...run.callbacks.values()];
	run.callbacks.clear();
	for (const callback of pending) callback.reject(error);
}

function createRunCallback(run: StreamRunRecord, res: ServerResponse) {
	res.once("close", () => {
		run.callbackConnectionClosed = true;
		rejectProviderCallbacks(run, new Error("Provider callback connection closed"));
	});
	run.controller.signal.addEventListener(
		"abort",
		() => rejectProviderCallbacks(run, new DOMException("Provider run aborted", "AbortError")),
		{ once: true },
	);
	return (request: PiServerProviderCallbackRequest): Promise<unknown> => {
		if (run.controller.signal.aborted) return Promise.reject(new DOMException("Provider run aborted", "AbortError"));
		if (run.callbackConnectionClosed || res.destroyed || res.writableEnded)
			return Promise.reject(new Error("Provider callback connection closed"));
		return new Promise<unknown>((resolve, reject) => {
			run.callbacks.set(request.callbackId, { resolve, reject });
			try {
				writeServerSentEvent(res, "provider_callback", request);
			} catch (error) {
				run.callbacks.delete(request.callbackId);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	};
}

function createProviderCallbacks<TModel extends AnyModel>(
	run: StreamRunRecord,
	res: ServerResponse,
	callbacks: { onPayload?: boolean; onResponse?: boolean } | undefined,
): Pick<ProviderRequestOptions<TModel>, "onPayload" | "onResponse"> {
	if (!callbacks?.onPayload && !callbacks?.onResponse) return {};
	const requestCallback = createRunCallback(run, res);
	return {
		...(callbacks.onPayload
			? {
					onPayload: (payload: unknown, model: TModel) =>
						requestCallback({
							callbackId: randomUUID(),
							kind: "payload",
							model: { ...model, headers: undefined },
							payload,
						}),
				}
			: {}),
		...(callbacks.onResponse
			? {
					onResponse: async (response, model) => {
						await requestCallback({
							callbackId: randomUUID(),
							kind: "response",
							model: { ...model, headers: undefined },
							response,
						});
					},
				}
			: {}),
	};
}

function handleProviderCallbackReply(body: unknown, res: ServerResponse): void {
	if (!body || typeof body !== "object") {
		sendError(res, 400, "Provider callback reply must be an object", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const reply = body as {
		sessionId?: unknown;
		runId?: unknown;
		callbackId?: unknown;
		result?: unknown;
		error?: unknown;
	};
	if (typeof reply.sessionId !== "string" || typeof reply.runId !== "string" || typeof reply.callbackId !== "string") {
		sendError(res, 400, "sessionId, runId and callbackId are required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}
	const run = getStreamRun(reply.sessionId, reply.runId);
	const pending = run?.callbacks.get(reply.callbackId);
	if (!run || run.status !== "running" || !pending) {
		sendError(res, 409, "Provider callback is no longer pending", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	let error: Error | undefined;
	if (reply.error !== undefined) {
		const remoteError = reply.error as { name?: unknown; message?: unknown } | null;
		if (!remoteError || typeof remoteError.name !== "string" || typeof remoteError.message !== "string") {
			sendError(
				res,
				400,
				"Provider callback error requires string name and message",
				PiServerErrorCode.INVALID_REQUEST,
			);
			return;
		}
		error = new Error(remoteError.message);
		error.name = remoteError.name;
	}
	run.callbacks.delete(reply.callbackId);
	sendJson(res, 200, { accepted: true, callbackId: reply.callbackId, runId: reply.runId });
	if (error) pending.reject(error);
	else pending.resolve(reply.result);
}

function writeStreamEvent(res: ServerResponse, event: ProxyAssistantMessageEvent): void {
	if (!res.writableEnded && !res.destroyed) {
		res.write(encodeProxyEvent(event));
	}
}

function writeStreamError(res: ServerResponse, message: string): void {
	if (!res.writableEnded && !res.destroyed) {
		res.write(encodeErrorEvent(message));
	}
}

function endStreamResponse(res: ServerResponse): void {
	if (!res.writableEnded && !res.destroyed) {
		res.end();
	}
}

function cleanupExpiredStreamRuns(nowMs: number): void {
	for (const [key, run] of streamRuns) {
		if (nowMs - run.updatedAt > STREAM_RUN_TTL_MS) {
			streamRuns.delete(key);
		}
	}
}

async function deleteStreamRunsForSession(sessionId: string): Promise<void> {
	const runs = [...streamRuns.entries()].filter(([, run]) => run.sessionId === sessionId);
	for (const [, run] of runs) {
		if (run.status !== "running") continue;
		run.cancelRequested = true;
		run.updatedAt = Date.now();
		run.controller.abort();
		rejectProviderCallbacks(run, new DOMException("Provider session deleted", "AbortError"));
	}
	await Promise.all(runs.map(([, run]) => run.settled));
	for (const [key, run] of runs) {
		if (streamRuns.get(key) === run) streamRuns.delete(key);
	}
}

async function deleteServerSessions(config: ServerRuntime, ids: string[]): Promise<ViewerDeleteResult> {
	const recordDeletion = (sessionId: string) => {
		const next: RequestVersion = { version: config.requestVersion.version + 1 };
		config.requestVersion.deletion = { sessionId, next };
		config.requestVersion = next;
	};
	const operations = ids.map((id) => {
		const existing = config.deletingSessions.get(id);
		if (existing) return existing;
		recordDeletion(id);
		const operation = Promise.resolve().then(async () => {
			await deleteStreamRunsForSession(id);
			await config.antigravity.forget(id);
			await config.contexts.delete(id);
			await deletePersistedSession(config.sessionStoreDir, id);
			await config.viewer.store.remove(id);
			deleteSessionFromStore(id);
			cleanupSessionResources(id);
		});
		config.deletingSessions.set(id, operation);
		const finish = () => {
			recordDeletion(id);
			config.deletingSessions.delete(id);
		};
		void operation.then(finish, finish);
		return operation;
	});
	const results = await Promise.allSettled(operations);
	const deletedIds: string[] = [];
	const failed: ViewerDeleteResult["failed"] = [];
	for (const [index, result] of results.entries()) {
		if (result.status === "fulfilled") deletedIds.push(ids[index]);
		else
			failed.push({
				id: ids[index],
				error: result.reason instanceof Error ? result.reason.message : String(result.reason),
			});
	}
	return { deletedIds, deletedCount: deletedIds.length, failed };
}

function rejectDeletingSession(
	config: ServerRuntime,
	body: unknown,
	res: ServerResponse,
	requestVersion: RequestVersion,
): boolean {
	if (
		body &&
		typeof body === "object" &&
		"sessionId" in body &&
		typeof body.sessionId === "string" &&
		(config.deletingSessions.has(body.sessionId) || sessionDeletedSince(body.sessionId, requestVersion))
	) {
		sendJson(res, 410, { error: "Session deleted", deleted: true });
		return true;
	}
	return false;
}

const streamRunCleanupTimer = setInterval(() => cleanupExpiredStreamRuns(Date.now()), STREAM_RUN_TTL_MS / 4);
streamRunCleanupTimer.unref();

function sessionHistoryFullResponseBody(session: SessionState, baseMessageCount: number) {
	return {
		sessionId: session.sessionId,
		staticContext: session.staticContext,
		staticContextHash: session.staticContextHash,
		treeHash: session.treeHash,
		messageCount: session.messages.length,
		entryCount: session.entries.length,
		leafId: session.leafId,
		revision: session.revision,
		entries: session.entries,
		baseMessageCount,
		messages: session.messages.slice(baseMessageCount),
	};
}

function sessionTreePatchResponseBody(
	session: SessionState,
	baseMessageCount: number,
	entriesFrom: number,
	baseRevision: number | undefined,
) {
	return {
		sessionId: session.sessionId,
		staticContext: session.staticContext,
		staticContextHash: session.staticContextHash,
		treeHash: session.treeHash,
		messageCount: session.messages.length,
		entryCount: session.entries.length,
		leafId: session.leafId,
		revision: session.revision,
		baseMessageCount,
		messages: session.messages.slice(baseMessageCount),
		treePatch: {
			entriesFrom,
			baseRevision,
			entries: session.entries.slice(entriesFrom),
			leafId: session.leafId,
			revision: session.revision,
		},
	};
}

type PreparedCompaction = Parameters<typeof compactLegacy>[0];

interface PreparedSessionCompact {
	models: Models;
	session: SessionState;
	sessionId: string;
	revision: number;
	treeHash: string;
	leafId: string | null;
	entryCount: number;
	preparation: PreparedCompaction;
	options: SimpleStreamOptions;
	cacheContext?: Context;
	cacheFallbackReason: string;
}

interface SessionCompactSuccessBody {
	success: true;
	compaction: Omit<LegacyCompactResult, "retainedTail">;
	compactionEntry: SessionTreeEntry;
	sessionId: string;
	staticContextHash: string;
	treeHash: string;
	messageCount: number;
	entryCount: number;
	leafId: string | null;
	revision: number;
	staticContext?: SessionStaticContext;
	treePatch?: {
		baseTreeHash: string;
		entriesFrom: number;
		entries: SessionTreeEntry[];
		leafId: string | null;
		revision: number;
	};
	entries?: SessionTreeEntry[];
	messages?: Message[];
}

interface SessionCompactHttpResponse {
	status: number;
	body: PiServerErrorResponse | SessionCompactSuccessBody;
}

function prepareSessionCompact(
	body: SessionCompactBody,
	models?: Models,
): PreparedSessionCompact | SessionCompactHttpResponse {
	if (!body.sessionId) {
		return { status: 400, body: { error: "sessionId is required" } };
	}
	if (!body.model) {
		return { status: 400, body: { error: "model is required" } };
	}
	const validDigest = (value: string | undefined): boolean => value === undefined || /^[a-f0-9]{64}$/.test(value);
	if (!validDigest(body.cacheContextHash) || !validDigest(body.cacheStaticContextHash)) {
		return { status: 400, body: { error: "cache context digests must be 64-character SHA-256 hex strings" } };
	}
	if ((body.cacheContextHash === undefined) !== (body.cacheStaticContextHash === undefined)) {
		return { status: 400, body: { error: "cacheContextHash and cacheStaticContextHash must be supplied together" } };
	}

	const session = getSession(body.sessionId);
	if (!session) {
		return { status: 404, body: { error: "session not found", code: PiServerErrorCode.SESSION_NOT_FOUND } };
	}

	const entries = getSessionBranch(session);
	const leaf = entries.at(-1);
	if (leaf?.type === "compaction") {
		if (!leaf.firstKeptEntryId) {
			return { status: 400, body: { error: "Stored compaction is missing firstKeptEntryId" } };
		}
		return {
			status: 200,
			body: {
				success: true,
				compaction: {
					summary: leaf.summary,
					firstKeptEntryId: leaf.firstKeptEntryId,
					tokensBefore: leaf.tokensBefore,
					details: leaf.details,
				},
				compactionEntry: leaf,
				...sessionResponseBody(session),
				entries: session.entries,
				messages: session.messages,
			},
		};
	}
	const preparationResult = prepareLegacyCompaction(
		entries,
		body.settings ?? DEFAULT_COMPACTION_SETTINGS,
		body.preparation,
	);
	if (!preparationResult.ok) {
		return { status: 400, body: { error: preparationResult.error.message } };
	}
	if (!preparationResult.value) {
		return { status: 400, body: { error: "Nothing to compact" } };
	}

	const options = body.options ?? {};
	let cacheContext: Context | undefined;
	let cacheFallbackReason = body.cacheFallbackReason ?? "cache_context_digest_missing";
	if (body.cacheContextHash && body.cacheStaticContextHash) {
		if (options.sessionId !== session.sessionId) {
			cacheFallbackReason = "session_id_mismatch";
		} else if (options.cacheRetention === "none") {
			cacheFallbackReason = "prompt_cache_disabled";
		} else if (body.cacheStaticContextHash !== session.staticContextHash) {
			cacheFallbackReason = "static_context_hash_mismatch";
		} else {
			const projectedMessages = convertToLlm(session.messages);
			const priorAssistant = [...session.messages].reverse().find((message) => message.role === "assistant");
			if (hashPiServerProviderMessages(projectedMessages) !== body.cacheContextHash) {
				cacheFallbackReason = "request_context_digest_mismatch";
			} else if (
				!priorAssistant ||
				priorAssistant.provider !== body.model.provider ||
				priorAssistant.model !== body.model.id ||
				priorAssistant.api !== body.model.api
			) {
				cacheFallbackReason = "summary_model_mismatch";
			} else {
				cacheContext = buildStreamContext(session, { contextOverlay: projectedMessages });
				cacheFallbackReason = "exact_prefix_unavailable";
			}
		}
	}
	return {
		models: models ?? createRequestModels(body.model, options),
		session,
		sessionId: session.sessionId,
		revision: session.revision,
		treeHash: session.treeHash,
		leafId: session.leafId,
		entryCount: session.entries.length,
		preparation: preparationResult.value,
		options,
		cacheContext,
		cacheFallbackReason,
	};
}

function sessionCompactConflict(
	body: SessionCompactBody,
	prepared: PreparedSessionCompact,
	currentSession: SessionState | undefined,
): SessionCompactHttpResponse {
	return {
		status: 409,
		body: {
			error: "Session changed while compaction was running",
			code: PiServerErrorCode.SESSION_STATE_CONFLICT,
			details: {
				sessionId: body.sessionId,
				expectedRevision: prepared.revision,
				expectedTreeHash: prepared.treeHash,
				expectedLeafId: prepared.leafId,
				actualRevision: currentSession?.revision ?? null,
				actualTreeHash: currentSession?.treeHash ?? null,
				actualLeafId: currentSession?.leafId ?? null,
			},
		},
	};
}

async function completeSessionCompact(
	config: ServerRuntime,
	body: SessionCompactBody,
	prepared: PreparedSessionCompact,
	run?: StreamRunRecord,
): Promise<SessionCompactHttpResponse> {
	const startedAt = performance.now();
	const failure = {
		operation: "compact" as const,
		phase: "result" as const,
		sessionId: body.sessionId,
		runId: body.runId,
		model: body.model,
		authSource: body.options?.authSource,
		reasoning: prepared.options.reasoning,
		maxTokens: body.model.maxTokens,
		messageCount: prepared.session.messages.length,
		toolCount: prepared.session.staticContext?.tools?.length ?? 0,
	};
	const result = await compactLegacy(
		prepared.preparation,
		prepared.models,
		body.model,
		body.customInstructions,
		run?.controller.signal,
		prepared.options.reasoning,
		undefined,
		undefined,
		prepared.cacheContext,
		prepared.options as CompactionCacheRequestOptions,
		prepared.cacheFallbackReason,
	).catch((error: unknown) => {
		if (!run?.cancelRequested) logProviderFailure({ ...failure, elapsedMs: performance.now() - startedAt, error });
		throw error;
	});
	if (!result.ok) {
		if (!run?.cancelRequested && result.error.code !== "aborted")
			logProviderFailure({
				...failure,
				elapsedMs: performance.now() - startedAt,
				code: result.error.code,
				error: result.error,
			});
		return { status: 500, body: { error: result.error.message, code: PiServerErrorCode.INTERNAL_ERROR } };
	}
	if (run?.cancelRequested || run?.controller.signal.aborted) {
		return { status: 409, body: { error: "Compaction aborted", code: PiServerErrorCode.INVALID_REQUEST } };
	}

	const currentSession = getSession(prepared.sessionId);
	if (
		!currentSession ||
		currentSession !== prepared.session ||
		currentSession.revision !== prepared.revision ||
		currentSession.treeHash !== prepared.treeHash ||
		currentSession.leafId !== prepared.leafId
	) {
		return sessionCompactConflict(body, prepared, currentSession);
	}

	const baseTreeHash = prepared.treeHash;
	const baseEntryCount = prepared.entryCount;
	const compaction = result.value;
	const { session: updatedSession, entry: compactionEntry } = appendCompactionEntry(body.sessionId, compaction);
	persistSession(config, updatedSession);
	if (!body.fullResponse && body.baseTreeHash === baseTreeHash) {
		return {
			status: 200,
			body: {
				success: true,
				compaction: compaction satisfies LegacyCompactResult,
				compactionEntry,
				...sessionResponseBody(updatedSession),
				staticContext: updatedSession.staticContext,
				treePatch: {
					baseTreeHash,
					entriesFrom: baseEntryCount,
					entries: [compactionEntry],
					leafId: updatedSession.leafId,
					revision: updatedSession.revision,
				},
			},
		};
	}
	return {
		status: 200,
		body: {
			success: true,
			compaction: compaction satisfies LegacyCompactResult,
			compactionEntry,
			...sessionResponseBody(updatedSession),
			staticContext: updatedSession.staticContext,
			entries: updatedSession.entries,
			messages: updatedSession.messages,
		},
	};
}

function writeServerSentEvent(res: ServerResponse, event: string, body: unknown): void {
	res.write(`event: ${event}\n`);
	res.write(`data: ${JSON.stringify(body)}\n\n`);
}

async function handleSessionCompactStream(
	config: ServerRuntime,
	body: SessionCompactBody,
	prepared: PreparedSessionCompact,
	res: ServerResponse,
	run?: StreamRunRecord,
): Promise<void> {
	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		Connection: "keep-alive",
	});
	res.flushHeaders();
	res.write(STREAM_HEARTBEAT);

	const heartbeat = setInterval(() => {
		touchStreamRun(run);
		if (!res.writableEnded) {
			res.write(STREAM_HEARTBEAT);
		}
	}, STREAM_HEARTBEAT_INTERVAL_MS);
	heartbeat.unref();

	try {
		const result = await completeSessionCompact(config, body, prepared, run);
		finishCompactRun(run, result);
		writeServerSentEvent(res, result.status >= 400 ? "error" : "result", result.body);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (run?.status === "running") {
			run.status = run.cancelRequested ? "aborted" : "failed";
			run.errorMessage = message;
			run.updatedAt = Date.now();
		}
		writeServerSentEvent(res, "error", { error: message });
	} finally {
		clearInterval(heartbeat);
		settleRun(run);
		res.end();
	}
}

function finishCompactRun(run: StreamRunRecord | undefined, result: SessionCompactHttpResponse): void {
	if (!run) return;
	if (run.cancelRequested || run.controller.signal.aborted) {
		run.status = "aborted";
		run.errorMessage = "Compaction aborted";
	} else {
		run.status = result.status >= 400 ? "failed" : "completed";
		if (result.status >= 400 && "error" in result.body) {
			run.errorMessage = result.body.error;
		} else if ("success" in result.body) {
			run.compactResult = { ...result.body, entries: result.body.entries?.slice() };
		}
	}
	run.updatedAt = Date.now();
}

async function handleSessionCompact(
	config: ServerRuntime,
	body: SessionCompactBody,
	res: ServerResponse,
	models?: Models,
): Promise<void> {
	const existingRun = body.runId ? getStreamRun(body.sessionId, body.runId) : undefined;
	if (existingRun?.status === "aborted") {
		sendJson(res, 409, { error: "Compaction run was aborted", code: PiServerErrorCode.INVALID_REQUEST });
		return;
	}
	if (existingRun?.status === "completed" && existingRun.compactResult) {
		sendJson(res, 200, existingRun.compactResult);
		return;
	}
	if (body.sessionId && (body.staticContext || body.tree)) {
		if (body.tree?.mode === "sync" && !body.tree.replace) {
			const existing = getSession(body.sessionId);
			if (
				existing &&
				existing.entries.length > 0 &&
				(body.tree.entries.length < existing.entries.length ||
					buildPiServerTreePrefixHashes(body.tree.entries)[existing.entries.length] !== existing.treeHash)
			) {
				sendError(res, 409, "Session tree diverged from server history", PiServerErrorCode.SESSION_STATE_CONFLICT);
				return;
			}
		}
		try {
			if (body.staticContext) setStaticContext(body.sessionId, body.staticContext);
			if (body.tree) {
				if (body.tree.mode === "sync") {
					replaceSessionTree(body.sessionId, body.tree.entries, body.tree.leafId ?? null);
				} else if (body.tree.mode === "append") {
					appendSessionEntries(body.sessionId, body.tree.entries, body.tree.leafId ?? null);
				} else {
					switchSessionLeaf(body.sessionId, body.tree.leafId ?? null);
				}
			}
			const synced = getSession(body.sessionId);
			if (synced) persistSession(config, synced);
		} catch (error) {
			if (error instanceof PiServerError) {
				sendError(res, 400, error.message, error.code, error.details);
				return;
			}
			throw error;
		}
	}
	const prepared = prepareSessionCompact(body, models);
	if ("status" in prepared) {
		sendJson(res, prepared.status, prepared.body);
		return;
	}

	let run: StreamRunRecord | undefined;
	if (body.runId) {
		if (existingRun?.status === "running") {
			sendError(res, 409, "A run with this runId is already in progress", PiServerErrorCode.RUN_IN_PROGRESS);
			return;
		}
		run = startStreamRun(body.sessionId, body.runId, "compact");
	}

	const activityVersion = config.requestVersion;
	recordSessionActivity(config, body.sessionId, activityVersion);
	try {
		await handleSessionCompactStream(config, body, prepared, res, run);
	} finally {
		recordSessionActivity(config, body.sessionId, activityVersion);
	}
}

function handleSessionHistory(
	sessionId: string,
	from: number | undefined,
	entriesFrom: number | undefined,
	revision: number | undefined,
	baseTreeHash: string | undefined,
	res: ServerResponse,
): void {
	const session = getSession(sessionId);
	if (!session) {
		sendError(res, 404, "session not found", PiServerErrorCode.SESSION_NOT_FOUND);
		return;
	}
	const baseMessageCount = from ?? 0;
	if (
		entriesFrom !== undefined &&
		entriesFrom <= session.entries.length &&
		(revision === undefined || revision <= session.revision) &&
		(baseTreeHash === undefined || baseTreeHash === session.prefixHashes[entriesFrom])
	) {
		sendJson(res, 200, sessionTreePatchResponseBody(session, baseMessageCount, entriesFrom, revision));
		return;
	}
	sendJson(res, 200, sessionHistoryFullResponseBody(session, baseMessageCount));
}

function handleSessionRun(sessionId: string, runId: string, res: ServerResponse): void {
	const run = getStreamRun(sessionId, runId);
	if (!run) {
		sendError(res, 404, "run not found", PiServerErrorCode.RUN_NOT_FOUND);
		return;
	}
	sendJson(res, 200, streamRunResponseBody(run));
}

async function handleSessionRunAbort(sessionId: string, runId: string, res: ServerResponse): Promise<void> {
	if (!sessionId || !runId) {
		sendError(res, 400, "sessionId and runId are required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}

	let run = getStreamRun(sessionId, runId);
	if (!run) {
		run = createRunRecord(sessionId, runId, "stream");
		run.status = "aborted";
		run.cancelRequested = true;
		run.errorMessage = "Stream run aborted before it started";
		run.updatedAt = Date.now();
		settleRun(run);
		streamRuns.set(runKey(sessionId, runId), run);
		sendJson(res, 200, streamRunResponseBody(run));
		return;
	}

	if (run.status !== "running") {
		await run.settled;
		sendJson(res, 200, streamRunResponseBody(run));
		return;
	}

	run.cancelRequested = true;
	run.updatedAt = Date.now();
	run.controller.abort();
	rejectProviderCallbacks(run, new DOMException("Provider run aborted", "AbortError"));
	await run.settled;
	sendJson(res, 200, streamRunResponseBody(run));
}

export function buildStreamContext(
	session: SessionState,
	body: Pick<StreamRequestBody, "contextOverlay" | "ephemeralMessages">,
): Context {
	const messages = body.contextOverlay ?? [...session.messages, ...(body.ephemeralMessages ?? [])];
	return {
		systemPrompt: session.staticContext?.systemPrompt,
		messages,
		tools: session.staticContext?.tools,
	};
}

async function handleStream(
	config: ServerRuntime,
	body: StreamRequestBody,
	res: ServerResponse,
	models: Models | undefined,
	requestStartedAt: number,
): Promise<void> {
	const timing = body.observeTiming
		? {
				bodyReadyMs: performance.now() - requestStartedAt,
				providerDispatchMs: 0,
				upstreamRequestMs: undefined as number | undefined,
				upstreamHeadersMs: undefined as number | undefined,
				firstContentMs: undefined as number | undefined,
			}
		: undefined;
	let timingSent = false;
	const sendTiming = () => {
		if (!timing || timingSent) return;
		timingSent = true;
		if (!res.writableEnded && !res.destroyed) writeServerSentEvent(res, "timing", timing);
	};
	if (!body.sessionId) {
		sendError(res, 400, "sessionId is required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}
	if (!body.model) {
		sendError(res, 400, "model is required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}
	if ((body.callbacks?.onPayload || body.callbacks?.onResponse) && !body.runId) {
		sendError(res, 400, "runId is required for provider callbacks", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}
	if (body.requestKind === "deferred" && !body.deferredHandle) {
		sendError(res, 400, "deferredHandle is required for deferred fetch", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}

	cleanupExpiredStreamRuns(Date.now());

	const agy = body.antigravity;
	if (agy && !body.runId) {
		sendError(res, 400, "Antigravity requires a runId", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (agy && !body.context && !body.contextOverlay) {
		sendError(res, 400, "Antigravity requires a context", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (body.ephemeral && (agy || body.context !== undefined || !Array.isArray(body.contextOverlay))) {
		sendError(
			res,
			400,
			"An ephemeral request sends its context as contextOverlay",
			PiServerErrorCode.INVALID_REQUEST,
		);
		return;
	}
	const session = agy || body.ephemeral ? undefined : getOrCreateSession(body.sessionId);

	if (session && body.staticContext) {
		setStaticContext(body.sessionId, body.staticContext);
		persistSession(config, session);
	}

	if (session && !session.staticContext && !body.staticContext) {
		sendError(
			res,
			400,
			"Session has no static context. Supply staticContext in /api/stream.",
			PiServerErrorCode.SESSION_NO_STATIC_CONTEXT,
		);
		return;
	}

	if (body.ephemeralMessages !== undefined && !Array.isArray(body.ephemeralMessages)) {
		sendError(res, 400, "ephemeralMessages must be an array", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (body.contextOverlay !== undefined && !Array.isArray(body.contextOverlay)) {
		sendError(res, 400, "contextOverlay must be an array", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (body.context !== undefined && !Array.isArray(body.context?.messages)) {
		sendError(res, 400, "context.messages must be an array", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (body.context?.store !== undefined && body.context.store !== "record" && body.context.store !== "read") {
		sendError(res, 400, 'context.store must be "record" or "read"', PiServerErrorCode.INVALID_REQUEST);
		return;
	}

	const existingRun = body.runId ? getStreamRun(body.sessionId, body.runId) : undefined;

	const resolvedModel = body.model;

	if (existingRun?.status === "completed") {
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		});
		res.flushHeaders();
		res.write(STREAM_HEARTBEAT);
		if (existingRun.cacheRetention !== undefined) {
			writeServerSentEvent(res, "cache_policy", { cacheRetention: existingRun.cacheRetention });
		}
		if (existingRun.executedToolResults) {
			writeServerSentEvent(res, "antigravity_tool_results", existingRun.executedToolResults);
		}
		for (const event of replayStreamRun(existingRun)) {
			writeStreamEvent(res, event);
		}
		endStreamResponse(res);
		return;
	}
	if (existingRun?.status === "aborted") {
		sendError(res, 409, "The stream run was aborted", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (existingRun?.status === "running") {
		sendError(res, 409, "A stream with this runId is already in progress", PiServerErrorCode.RUN_IN_PROGRESS);
		return;
	}
	if (agy && existingRun?.status === "failed") {
		sendError(res, 409, existingRun.errorMessage ?? "The Antigravity turn failed", PiServerErrorCode.INVALID_REQUEST);
		return;
	}

	// Warm replays and one-off requests only reference stored messages; later turns never extend them.
	const recordContext = body.context !== undefined && body.context.store !== "read";
	const contextOverlay = !body.context
		? body.contextOverlay
		: recordContext
			? config.contexts.resolve(body.sessionId, body.context)
			: config.contexts.read(body.sessionId, body.context);
	if (body.context && !contextOverlay) {
		sendError(res, 409, "PiServer does not hold this context prefix", PiServerErrorCode.CONTEXT_NOT_FOUND);
		return;
	}
	let resolvedAgyConfig: AntigravityStaticConfig | undefined;
	if (agy) {
		if (typeof agy.configHash === "string" && agy.configHash) {
			if (agy.config !== undefined) {
				config.antigravity.setConfig(body.sessionId, agy.configHash, agy.config);
				resolvedAgyConfig = agy.config;
			} else {
				resolvedAgyConfig = config.antigravity.getConfig(body.sessionId, agy.configHash);
				if (!resolvedAgyConfig) {
					sendError(
						res,
						409,
						"PiServer does not hold this Antigravity configuration",
						PiServerErrorCode.ANTIGRAVITY_CONFIG_NOT_FOUND,
					);
					return;
				}
			}
		} else {
			resolvedAgyConfig = {
				...(agy.cwd !== undefined ? { cwd: agy.cwd } : {}),
				...(agy.tools ? { tools: agy.tools } : {}),
				...(agy.instructions ? { instructions: agy.instructions } : {}),
				...(typeof agy.promptExtension === "string" ? { promptExtension: agy.promptExtension } : {}),
				...(agy.additionalDirectories ? { additionalDirectories: agy.additionalDirectories } : {}),
				...(agy.autoApproveTools !== undefined ? { autoApproveTools: agy.autoApproveTools } : {}),
				...(agy.syncTodo !== undefined ? { syncTodo: agy.syncTodo } : {}),
			};
		}
	}
	let agySession: ReturnType<AntigravitySessions["begin"]> | undefined;
	if (agy) {
		try {
			agySession = config.antigravity.begin(body.sessionId, config.antigravity.cwd());
		} catch (error) {
			const { message, code } = error as PiServerError;
			sendError(res, 409, message, code);
			return;
		}
	}
	const context: Context = session
		? buildStreamContext(session, { contextOverlay, ephemeralMessages: body.ephemeralMessages })
		: { messages: contextOverlay! };

	const run = body.runId ? startStreamRun(body.sessionId, body.runId) : undefined;
	const providerCallbacks = run && !agy ? createProviderCallbacks<Model<string>>(run, res, body.callbacks) : {};
	let upstreamStatus: number | undefined;
	let upstreamResponses = 0;
	let terminalSeen = false;
	const logFailure = (
		phase: "dispatch" | "stream" | "result",
		error?: unknown,
		assistant?: AssistantMessage,
		code?: string,
	) => {
		if (terminalSeen || run?.cancelRequested || assistant?.stopReason === "aborted") return;
		logProviderFailure({
			operation: "stream",
			phase,
			sessionId: body.sessionId,
			runId: body.runId,
			model: resolvedModel,
			elapsedMs: performance.now() - requestStartedAt,
			requestKind: body.requestKind ?? "simple",
			authSource: body.options?.authSource,
			reasoning: body.options?.reasoning,
			maxTokens: body.options?.maxTokens,
			messageCount: context.messages.length,
			toolCount: context.tools?.length ?? 0,
			upstreamStatus,
			upstreamResponses: upstreamResponses || undefined,
			code,
			error,
			assistant,
		});
	};
	const streamOptions: ModelsSimpleStreamOptions = {
		...(body.options ?? {}),
		transformPreparedStreamOptions: (prepared) => {
			// Resolve after auth env merging, then pin the same policy for native dispatch.
			const cacheRetention =
				prepared.cacheRetention ??
				(getProviderEnvValue("PI_CACHE_RETENTION", prepared.env) === "long" ? "long" : "short");
			if (cacheRetention !== "none" && cacheRetention !== "short" && cacheRetention !== "long") {
				throw new Error("Invalid cache retention policy");
			}
			if (run) run.cacheRetention = cacheRetention;
			writeServerSentEvent(res, "cache_policy", { cacheRetention });
			return { ...prepared, cacheRetention };
		},
		...(run ? { signal: run.controller.signal } : {}),
		...providerCallbacks,
		onResponse: async (response: ProviderResponse, model: Model<string>) => {
			upstreamStatus = response.status;
			upstreamResponses++;
			if (timing) timing.upstreamHeadersMs ??= performance.now() - requestStartedAt;
			await providerCallbacks.onResponse?.(response, model);
		},
		...(timing
			? {
					onPayload: async (payload: unknown, model: Model<string>) => {
						const result = providerCallbacks.onPayload
							? await providerCallbacks.onPayload(payload, model)
							: undefined;
						timing.upstreamRequestMs ??= performance.now() - requestStartedAt;
						return result;
					},
				}
			: {}),
		...(body.observeProviderStreamEvents
			? {
					onProviderStreamEvent: (data: unknown, model: Model<string>) => {
						writeStreamEvent(res, {
							type: "provider_stream_event",
							data,
							model: { ...model, headers: undefined },
						});
					},
				}
			: {}),
	};

	res.writeHead(200, {
		"Content-Type": "text/event-stream",
		"Cache-Control": "no-cache",
		Connection: "keep-alive",
	});
	res.flushHeaders();
	res.write(STREAM_HEARTBEAT);
	const unregisterStream = body.ephemeral ? undefined : registerActiveStream(config, body.sessionId, res);

	const heartbeat = setInterval(() => {
		touchStreamRun(run);
		if (!res.writableEnded && !res.destroyed) {
			res.write(STREAM_HEARTBEAT);
		}
	}, STREAM_HEARTBEAT_INTERVAL_MS);
	heartbeat.unref();

	let stream: AsyncIterable<AssistantMessageEvent>;
	let agyStream: ReturnType<AntigravityRuntime["stream"]> | undefined;
	let agyCompleted = false;
	// Results the client produced through callbacks; the client already holds them.
	const clientResults = new Set<string>();
	const activityVersion = body.ephemeral ? undefined : config.requestVersion;
	if (activityVersion !== undefined) recordSessionActivity(config, body.sessionId, activityVersion);
	try {
		if (timing) timing.providerDispatchMs = performance.now() - requestStartedAt;
		if (agy) {
			const { runtime } = agySession!;
			const requestCallback = createRunCallback(run!, res);
			const ask = <T>(request: AntigravityCallback) =>
				requestCallback({
					callbackId: randomUUID(),
					kind: "antigravity",
					model: { ...resolvedModel, headers: undefined },
					request,
				}) as Promise<T>;
			const client: AntigravityClient = {
				executeTool: async (call) => {
					const outcome = await ask<AgentToolCallOutcome>({ kind: "tool", call });
					clientResults.add(outcome.toolCall.id);
					return outcome;
				},
				requestPermission: (title, choices) => ask({ kind: "permission", title, choices }),
				workspace: (request) => ask({ kind: "workspace", request }),
				...(agy.questions
					? {
							answerQuestion: async (request) => {
								const answer = await ask<Awaited<ReturnType<NonNullable<AntigravityClient["answerQuestion"]>>>>(
									{
										kind: "question",
										request,
									},
								);
								clientResults.add(answer.outcome.toolCall.id);
								return answer;
							},
						}
					: {}),
				showToolCall: (display) => {
					if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "antigravity_tool_call", display);
				},
				showPlan: (plan) => {
					if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "antigravity_plan", plan ?? null);
				},
				showCompaction: (update) => {
					if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "antigravity_compaction", update);
				},
				showSubagent: (event) => {
					if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "antigravity_subagent", event);
				},
				updateCommands: (commands) => {
					if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "antigravity_commands", commands);
				},
				updateUsage: (usage) => {
					if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "antigravity_usage", usage);
				},
				toolNames: resolvedAgyConfig?.tools ?? [],
				...(resolvedAgyConfig?.toolDefinitions ? { tools: resolvedAgyConfig.toolDefinitions } : {}),
				cwd: resolvedAgyConfig?.cwd,
				instructions: resolvedAgyConfig?.instructions,
				promptExtension: resolvedAgyConfig?.promptExtension,
				...(resolvedAgyConfig?.additionalDirectories
					? { additionalDirectories: resolvedAgyConfig.additionalDirectories }
					: {}),
				...(resolvedAgyConfig?.autoApproveTools !== undefined
					? { autoApproveTools: resolvedAgyConfig.autoApproveTools }
					: {}),
				...(resolvedAgyConfig?.syncTodo !== undefined ? { syncTodo: resolvedAgyConfig.syncTodo } : {}),
			};
			agyStream = runtime.stream(
				resolvedModel,
				normalizeContext(context),
				{ signal: run!.controller.signal, reasoning: body.options?.reasoning, timeoutMs: body.options?.timeoutMs },
				client,
			);
			stream = agyStream;
		} else if (body.requestKind === "deferred") {
			stream = (models ?? builtinModels()).streamDeferred(resolvedModel, body.deferredHandle!, streamOptions);
		} else {
			const requestModels = models ?? createRequestModels(resolvedModel, streamOptions);
			stream =
				body.requestKind === "api"
					? requestModels.stream(resolvedModel, context, streamOptions)
					: requestModels.streamSimple(resolvedModel, context, streamOptions);
		}
	} catch (err) {
		unregisterStream?.();
		if (agySession) await agySession.fail();
		clearInterval(heartbeat);
		logFailure("dispatch", err);
		const message = err instanceof Error ? err.message : String(err);
		failStreamRun(run, message);
		if (activityVersion !== undefined) recordSessionActivity(config, body.sessionId, activityVersion);
		settleRun(run);
		sendTiming();
		writeStreamError(res, message);
		endStreamResponse(res);
		return;
	}

	void (async () => {
		try {
			for await (const event of stream) {
				if (
					timing &&
					timing.firstContentMs === undefined &&
					(((event.type === "text_delta" || event.type === "thinking_delta" || event.type === "toolcall_delta") &&
						event.delta.length > 0) ||
						(event.type === "done" &&
							event.message.content.some((content) =>
								content.type === "text"
									? content.text.length > 0
									: content.type === "thinking"
										? content.thinking.length > 0
										: content.type === "toolCall" && content.name.length > 0,
							)))
				) {
					timing.firstContentMs = performance.now() - requestStartedAt;
					sendTiming();
				}
				if (event.type === "done" || event.type === "error") {
					sendTiming();
					if (agyStream && run) {
						const results = agyStream.executedToolResults;
						run.executedToolResults = results;
						// The next turn references these by hash instead of uploading them again.
						if (recordContext) config.contexts.add(body.sessionId, results);
						if (event.type === "done") {
							agySession?.complete();
							agyCompleted = true;
						}
						writeServerSentEvent(
							res,
							"antigravity_tool_results",
							results.map((result) =>
								clientResults.has(result.toolCallId)
									? { toolCallId: result.toolCallId, timestamp: result.timestamp }
									: result,
							),
						);
					}
				}
				const proxyEvent = toProxyEvent(event);
				if (proxyEvent) {
					touchStreamRun(run);
					writeStreamEvent(res, proxyEvent);
				}
				if (event.type === "done") {
					terminalSeen = true;
					// The agent loop records the requested level on its copy of the reply (agent-loop.ts).
					// Store that copy so the next turn references it; a different projection is uploaded instead.
					if (recordContext) {
						config.contexts.add(body.sessionId, [
							{ ...event.message, thinkingLevel: body.options?.reasoning ?? "off" },
						]);
					}
					completeStreamRun(run, event.message);
				} else if (event.type === "error") {
					logFailure("result", undefined, event.error);
					terminalSeen = true;
					failStreamRun(run, event.error.errorMessage ?? event.reason, event.error);
				}
			}
		} catch (err) {
			logFailure("stream", err);
			terminalSeen = true;
			const message = err instanceof Error ? err.message : String(err);
			failStreamRun(run, message);
			sendTiming();
			writeStreamError(res, message);
		} finally {
			unregisterStream?.();
			clearInterval(heartbeat);
			if (agySession && !agyCompleted) await agySession.fail();
			if (!terminalSeen) logFailure("stream", undefined, undefined, "stream_ended_without_terminal");
			if (run?.status === "running") {
				failStreamRun(run, run.cancelRequested ? "Stream run aborted" : "Stream ended before a terminal event");
			}
			if (activityVersion !== undefined) recordSessionActivity(config, body.sessionId, activityVersion);
			settleRun(run);
			sendTiming();
			endStreamResponse(res);
		}
	})();
}

interface AntigravityCompactBody {
	sessionId?: unknown;
	runId?: unknown;
	model?: unknown;
	reply?: unknown;
	customInstructions?: unknown;
	options?: { reasoning?: SimpleStreamOptions["reasoning"]; timeoutMs?: number };
}

function isPromptBlock(value: unknown): value is TextContent | ImageContent {
	if (!value || typeof value !== "object") return false;
	const part = value as { type?: unknown; text?: unknown; data?: unknown; mimeType?: unknown };
	if (part.type === "text") return typeof part.text === "string";
	if (part.type === "image") return typeof part.data === "string" && typeof part.mimeType === "string";
	return false;
}

async function handleAntigravityCompact(config: ServerRuntime, body: unknown, res: ServerResponse): Promise<void> {
	if (!body || typeof body !== "object") {
		sendError(res, 400, "Antigravity compaction request must be an object", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const request = body as AntigravityCompactBody;
	if (
		typeof request.sessionId !== "string" ||
		!request.sessionId ||
		typeof request.runId !== "string" ||
		!request.runId ||
		typeof request.reply !== "string" ||
		!request.reply
	) {
		sendError(res, 400, "sessionId, runId, and reply are required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}
	const model = request.model as Partial<Model<string>> | undefined;
	if (
		!model ||
		typeof model !== "object" ||
		model.provider !== ANTIGRAVITY_PROVIDER ||
		model.api !== ANTIGRAVITY_PROVIDER ||
		typeof model.id !== "string" ||
		!model.id
	) {
		sendError(res, 400, "Antigravity compaction requires an antigravity model", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (request.customInstructions !== undefined && typeof request.customInstructions !== "string") {
		sendError(res, 400, "customInstructions must be a string", PiServerErrorCode.INVALID_REQUEST);
		return;
	}

	cleanupExpiredStreamRuns(Date.now());
	const existing = getStreamRun(request.sessionId, request.runId);
	if (existing?.status === "aborted") {
		sendError(res, 409, "Antigravity compaction was aborted", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (existing && existing.kind !== "compact") {
		sendError(res, 409, "runId belongs to a different operation", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (existing?.status === "running") {
		sendError(res, 409, "A run with this runId is already in progress", PiServerErrorCode.RUN_IN_PROGRESS);
		return;
	}
	if (existing?.status === "failed") {
		sendError(res, 409, existing.errorMessage ?? "Antigravity compaction failed", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (existing?.operationResult) {
		res.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		});
		res.flushHeaders();
		res.write(STREAM_HEARTBEAT);
		writeServerSentEvent(res, "result", existing.operationResult);
		endStreamResponse(res);
		return;
	}

	let agySession: ReturnType<AntigravitySessions["begin"]>;
	try {
		agySession = config.antigravity.begin(request.sessionId, config.antigravity.cwd());
	} catch (error) {
		const { message, code } = error as PiServerError;
		sendError(res, 409, message, code);
		return;
	}

	const run = startStreamRun(request.sessionId, request.runId, "compact");
	const activityVersion = config.requestVersion;
	recordSessionActivity(config, request.sessionId, activityVersion);
	res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
	res.flushHeaders();
	res.write(STREAM_HEARTBEAT);
	const heartbeat = setInterval(() => {
		touchStreamRun(run);
		if (!res.destroyed && !res.writableEnded) res.write(STREAM_HEARTBEAT);
	}, STREAM_HEARTBEAT_INTERVAL_MS);
	heartbeat.unref();

	try {
		const result = await agySession.runtime.compact(model as Model<string>, request.reply, {
			customInstructions: request.customInstructions,
			reasoning: request.options?.reasoning,
			timeoutMs: request.options?.timeoutMs,
			signal: run.controller.signal,
		});
		if (run.cancelRequested) {
			throw new Error("Compaction cancelled");
		}
		agySession.complete();
		run.operationResult = result;
		run.status = "completed";
		run.errorMessage = undefined;
		run.updatedAt = Date.now();
		if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "result", result);
	} catch (error) {
		await agySession.fail();
		const message = error instanceof Error ? error.message : String(error);
		failStreamRun(run, message);
		if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "error", { error: message });
	} finally {
		clearInterval(heartbeat);
		recordSessionActivity(config, request.sessionId, activityVersion);
		settleRun(run);
		endStreamResponse(res);
	}
}

function handleAntigravitySteer(config: ServerRuntime, body: unknown, res: ServerResponse): void {
	if (!body || typeof body !== "object") {
		sendError(res, 400, "Antigravity steer request must be an object", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const request = body as { sessionId?: unknown; prompt?: unknown };
	if (typeof request.sessionId !== "string" || !request.sessionId) {
		sendError(res, 400, "sessionId is required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}
	if (!Array.isArray(request.prompt) || request.prompt.length === 0 || !request.prompt.every(isPromptBlock)) {
		sendError(res, 400, "prompt must be a non-empty array of content blocks", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const runtime = config.antigravity.active(request.sessionId);
	sendJson(res, 200, { steered: runtime ? runtime.steer(request.prompt).steered : false });
}

async function handleAntigravitySessionsList(config: ServerRuntime, body: unknown, res: ServerResponse): Promise<void> {
	const request = (typeof body === "object" && body !== null ? body : {}) as {
		filterCwd?: unknown;
		limit?: unknown;
	};
	if (request.filterCwd !== undefined && typeof request.filterCwd !== "string") {
		sendError(res, 400, "filterCwd must be a string", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (request.limit !== undefined && (typeof request.limit !== "number" || !Number.isFinite(request.limit))) {
		sendError(res, 400, "limit must be a finite number", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const controller = new AbortController();
	const onClose = () => controller.abort();
	res.once("close", onClose);
	try {
		const sessions = await config.antigravity.listSessions({
			...(typeof request.filterCwd === "string" && request.filterCwd ? { filterCwd: request.filterCwd } : {}),
			...(typeof request.limit === "number" ? { limit: request.limit } : {}),
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
		});
		sendJson(res, 200, { sessions });
	} catch (error) {
		sendError(res, 500, error instanceof Error ? error.message : String(error), PiServerErrorCode.INTERNAL_ERROR);
	} finally {
		res.off("close", onClose);
	}
}

async function handleAntigravitySessionsAttach(
	config: ServerRuntime,
	body: unknown,
	res: ServerResponse,
): Promise<void> {
	if (!body || typeof body !== "object") {
		sendError(res, 400, "Antigravity attach request must be an object", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const request = body as { sessionId?: unknown; targetSessionId?: unknown; targetCwd?: unknown };
	if (
		typeof request.sessionId !== "string" ||
		!request.sessionId ||
		typeof request.targetSessionId !== "string" ||
		!request.targetSessionId
	) {
		sendError(res, 400, "sessionId and targetSessionId are required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}
	if (request.targetCwd !== undefined && typeof request.targetCwd !== "string") {
		sendError(res, 400, "targetCwd must be a string", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const controller = new AbortController();
	const onClose = () => controller.abort();
	res.once("close", onClose);
	try {
		const result = await config.antigravity.attachRemoteSession(request.sessionId, request.targetSessionId, {
			...(typeof request.targetCwd === "string" && request.targetCwd ? { targetCwd: request.targetCwd } : {}),
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
		});
		sendJson(res, 200, result);
	} catch (error) {
		if (error instanceof PiServerError) {
			sendError(res, 409, error.message, error.code);
			return;
		}
		sendError(res, 500, error instanceof Error ? error.message : String(error), PiServerErrorCode.INTERNAL_ERROR);
	} finally {
		res.off("close", onClose);
	}
}

async function handlePostRequest(
	config: ServerRuntime,
	pathname: string,
	body: unknown,
	res: ServerResponse,
	models: Models,
	streamModels: Models | undefined,
	requestVersion: RequestVersion,
	requestStartedAt: number,
): Promise<boolean> {
	if (rejectDeletingSession(config, body, res, requestVersion)) return true;
	if (pathname === "/api/observer") {
		await config.viewer.observe(
			body,
			res,
			(sessionId) => config.deletingSessions.has(sessionId) || sessionDeletedSince(sessionId, requestVersion),
		);
		return true;
	}
	if (pathname === "/api/accounts/refresh") {
		// The Antigravity catalog travels with the account snapshot but belongs to the local agy CLI.
		const { providerId } = (body as { providerId?: unknown } | null) ?? {};
		const [accounts, antigravity] = await Promise.all([
			providerId === ANTIGRAVITY_PROVIDER
				? config.accounts.snapshot()
				: config.accounts.refresh(providerId === undefined ? undefined : accountProvider(providerId)),
			providerId === undefined || providerId === ANTIGRAVITY_PROVIDER
				? config.antigravityCatalog.refresh()
				: config.antigravityCatalog.snapshot(),
		]);
		sendJson(res, 200, { ...accounts, antigravity });
		return true;
	}
	if (pathname.startsWith("/api/accounts/")) {
		await handleAccountRequest(config.accounts, pathname, body, res);
		return true;
	}
	if (pathname === "/api/antigravity/logout") {
		await logoutAntigravity(config.antigravity.cwd(), AbortSignal.timeout(15_000));
		await config.antigravityCatalog.refresh();
		sendJson(res, 200, { loggedIn: false });
		return true;
	}
	if (pathname === "/api/antigravity/release") {
		const { sessionId } = (body as { sessionId?: unknown } | null) ?? {};
		if (typeof sessionId !== "string" || !sessionId) {
			sendError(res, 400, "sessionId is required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
			return true;
		}
		const released = await config.antigravity.releaseIdle(sessionId);
		sendJson(res, 200, { released });
		return true;
	}
	if (pathname === "/api/antigravity/compact") {
		await handleAntigravityCompact(config, body, res);
		return true;
	}
	if (pathname === "/api/antigravity/steer") {
		handleAntigravitySteer(config, body, res);
		return true;
	}
	if (pathname === "/api/antigravity/sessions/list") {
		await handleAntigravitySessionsList(config, body, res);
		return true;
	}
	if (pathname === "/api/antigravity/sessions/attach") {
		await handleAntigravitySessionsAttach(config, body, res);
		return true;
	}
	const accountRequest = body as {
		model: AnyModel;
		options?: SimpleStreamOptions & { authSource?: "server-account" };
		antigravity?: StreamRequestBody["antigravity"];
	} | null;
	const agyModel =
		accountRequest?.model?.provider === ANTIGRAVITY_PROVIDER || accountRequest?.model?.api === ANTIGRAVITY_PROVIDER;
	if (agyModel || accountRequest?.antigravity) {
		if (
			pathname !== "/api/stream" ||
			!accountRequest?.antigravity ||
			accountRequest.model?.provider !== ANTIGRAVITY_PROVIDER ||
			accountRequest.model.api !== ANTIGRAVITY_PROVIDER ||
			accountRequest.options?.authSource
		) {
			sendError(res, 400, "Antigravity requires an agy stream request", PiServerErrorCode.INVALID_REQUEST);
			return true;
		}
		await handleStream(config, body as StreamRequestBody, res, undefined, requestStartedAt);
		return true;
	}
	if (accountRequest?.options?.authSource === "server-account") {
		await config.accounts.ready;
		if (rejectDeletingSession(config, body, res, requestVersion)) return true;
		const { apiKey: _apiKey, headers: _headers, env: _env, ...options } = accountRequest.options;
		body = { ...accountRequest, model: config.accounts.resolve(accountRequest.model), options };
		models = config.accounts.models;
		streamModels = config.accounts.models;
	}
	if (pathname === "/api/provider-callback") {
		handleProviderCallbackReply(body, res);
		return true;
	}
	if (pathname === "/api/generate-images") {
		await handleModelOperation(config, models, { ...(body as ImageOperationBody), kind: "image" }, res);
		return true;
	}
	if (pathname === "/api/classify") {
		await handleModelOperation(config, models, { ...(body as ClassifierOperationBody), kind: "classifier" }, res);
		return true;
	}
	if (pathname === "/api/cancel-deferred") {
		await handleModelOperation(config, models, { ...(body as DeferredCancelBody), kind: "deferred-cancel" }, res);
		return true;
	}
	if (pathname === "/api/receive") {
		try {
			sendJson(res, 200, receiveUpload(config.uploadDir, body));
		} catch (error) {
			if (!(error instanceof ReceiveUploadError)) throw error;
			sendJson(res, error.status, { error: error.message });
		}
		return true;
	}

	if (pathname === "/api/session/compact") {
		await handleSessionCompact(config, body as SessionCompactBody, res, streamModels);
		return true;
	}

	if (pathname === "/api/stream") {
		await handleStream(config, body as StreamRequestBody, res, streamModels, requestStartedAt);
		return true;
	}

	return false;
}

async function handleAccountRequest(
	accounts: ServerAccounts,
	pathname: string,
	body: unknown,
	res: ServerResponse,
): Promise<void> {
	if (!body || typeof body !== "object") {
		sendError(res, 400, "Account request must be an object", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const request = body as { providerId?: unknown; loginId?: unknown; promptId?: unknown; value?: unknown };
	if (pathname === "/api/accounts/logout") {
		sendJson(res, 200, await accounts.logout(accountProvider(request.providerId)));
		return;
	}
	if (typeof request.loginId !== "string" || !request.loginId) {
		sendError(res, 400, "loginId is required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
		return;
	}
	const loginId = request.loginId;
	if (pathname === "/api/accounts/login/cancel") {
		await accounts.cancelLogin(loginId);
		sendJson(res, 200, { ok: true });
		return;
	}
	if (pathname === "/api/accounts/login/reply") {
		if (typeof request.promptId !== "string" || typeof request.value !== "string") {
			sendError(res, 400, "promptId and value are required", PiServerErrorCode.REQUIRED_FIELD_MISSING);
			return;
		}
		accounts.reply(loginId, request.promptId, request.value);
		sendJson(res, 200, { ok: true });
		return;
	}
	if (pathname !== "/api/accounts/login") {
		sendError(res, 404, "Not found", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const providerId = accountProvider(request.providerId);
	const controller = new AbortController();
	res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
	res.flushHeaders();
	res.write(STREAM_HEARTBEAT);
	const emit = (event: string, data: unknown) => {
		if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, event, data);
	};
	const heartbeat = setInterval(() => {
		if (!res.destroyed && !res.writableEnded) res.write(STREAM_HEARTBEAT);
	}, STREAM_HEARTBEAT_INTERVAL_MS);
	heartbeat.unref();
	res.once("close", () => {
		if (!res.writableEnded) {
			controller.abort(new DOMException("Account login connection closed", "AbortError"));
			void accounts
				.cancelLogin(loginId)
				.catch((error: unknown) => console.error("Account login cancellation failed:", error));
		}
	});
	try {
		const snapshot = await accounts.login(
			providerId,
			loginId,
			({ event, data }) => emit(event, data),
			controller.signal,
		);
		emit("done", snapshot);
	} catch (error) {
		emit("error", { error: error instanceof Error ? error.message : String(error) });
	} finally {
		clearInterval(heartbeat);
		endStreamResponse(res);
	}
}

const CLASSIFIER_APIS: Record<KnownClassifierApi, ProviderClassifier> = {
	"typesafe-system-one": typesafeSystemOneApi(),
	"cloudflare-workers-ai-system-one": cloudflareWorkersAISystemOneApi(),
	"llama-cpp-classify": llamaCppClassifyApi(),
	"openai-decisions": openAIDecisionsApi(),
	"pi-decision": piDecisionApi(),
};

interface ModelOperationBody {
	callbacks?: { onPayload?: boolean; onResponse?: boolean };
	sessionId: string;
	runId: string;
	/** A one-off operation under its own request ID: PiServer records no viewer activity for it. */
	ephemeral?: boolean;
}

interface ImageOperationBody extends ModelOperationBody {
	model: ImageModel<ImageApi>;
	context: ImagesContext;
	options?: ImagesOptions & { authSource?: "server-account" };
}

interface ClassifierOperationBody extends ModelOperationBody {
	model: ClassifierModel<ClassifierApi>;
	context: ClassifierContext;
	options?: ClassifierOptions & { authSource?: "server-account" };
}

interface DeferredCancelBody extends ModelOperationBody {
	model: Model<string>;
	handle: DeferredHandle;
	options?: DeferredCancelOptions & { authSource?: "server-account" };
}

async function handleModelOperation(
	config: ServerRuntime,
	models: Models,
	body:
		| (ImageOperationBody & { kind: "image" })
		| (ClassifierOperationBody & { kind: "classifier" })
		| (DeferredCancelBody & { kind: "deferred-cancel" }),
	res: ServerResponse,
): Promise<void> {
	if (
		!body.sessionId ||
		!body.runId ||
		!body.model ||
		(body.kind === "deferred-cancel" ? !body.handle : !body.context)
	) {
		sendError(
			res,
			400,
			"sessionId, runId, model and operation input are required",
			PiServerErrorCode.REQUIRED_FIELD_MISSING,
		);
		return;
	}
	const operation = body;
	const existing = getStreamRun(body.sessionId, body.runId);
	if (existing && existing.kind !== body.kind) {
		sendError(res, 409, "runId belongs to a different operation", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	if (existing?.status === "running") {
		sendError(res, 409, "A run with this runId is already in progress", PiServerErrorCode.RUN_IN_PROGRESS);
		return;
	}
	if (existing?.status === "aborted") {
		sendError(res, 409, "Model operation was aborted", PiServerErrorCode.INVALID_REQUEST);
		return;
	}
	const run = existing?.operationResult ? existing : startStreamRun(body.sessionId, body.runId, body.kind);
	res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
	res.flushHeaders();
	res.write(STREAM_HEARTBEAT);
	const heartbeat = setInterval(() => {
		touchStreamRun(run);
		if (!res.destroyed && !res.writableEnded) res.write(STREAM_HEARTBEAT);
	}, STREAM_HEARTBEAT_INTERVAL_MS);
	heartbeat.unref();
	let activityVersion: RequestVersion | undefined;
	const startedAt = performance.now();
	let upstreamStatus: number | undefined;
	let upstreamResponses = 0;
	const logFailure = (phase: "dispatch" | "result", error?: unknown) => {
		if (run.cancelRequested) return;
		logProviderFailure({
			operation: body.kind,
			phase,
			sessionId: body.sessionId,
			runId: body.runId,
			model: body.model,
			authSource: body.options?.authSource,
			elapsedMs: performance.now() - startedAt,
			upstreamStatus,
			upstreamResponses: upstreamResponses || undefined,
			error,
		});
	};
	try {
		if (!run.operationResult) {
			if (!body.ephemeral) {
				activityVersion = config.requestVersion;
				recordSessionActivity(config, body.sessionId, activityVersion);
			}
			const callbacks = createProviderCallbacks<AnyModel>(run, res, body.callbacks);
			const options = {
				onPayload: callbacks.onPayload,
				onResponse: async (response: ProviderResponse, model: AnyModel) => {
					upstreamStatus = response.status;
					upstreamResponses++;
					await callbacks.onResponse?.(response, model);
				},
				signal: run.controller.signal,
			};
			const requestModels =
				operation.options?.authSource === "server-account" || operation.kind === "deferred-cancel"
					? models
					: resolveOperationModels(models, operation.model, operation.options);
			const result =
				operation.kind === "deferred-cancel"
					? await requestModels
							.cancelDeferred(operation.model, operation.handle, { ...operation.options, ...options })
							.then(() => ({ cancelled: true as const, stopReason: "stop" as const }))
					: operation.kind === "image"
						? await requestModels.generateImages(operation.model, operation.context, {
								...operation.options,
								...options,
							})
						: await requestModels.classify(operation.model, operation.context, {
								...operation.options,
								...options,
							});
			if (result.stopReason === "error") logFailure("result");
			run.operationResult = run.cancelRequested
				? { ...result, stopReason: "aborted", errorMessage: "Model operation aborted" }
				: result;
			run.status =
				run.cancelRequested || result.stopReason === "aborted"
					? "aborted"
					: result.stopReason === "error"
						? "failed"
						: "completed";
			run.errorMessage = "errorMessage" in result ? result.errorMessage : undefined;
			run.updatedAt = Date.now();
		}
		if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "result", run.operationResult);
	} catch (error) {
		if (activityVersion !== undefined && !run.operationResult) logFailure("dispatch", error);
		const message = error instanceof Error ? error.message : String(error);
		failStreamRun(run, message);
		if (!res.destroyed && !res.writableEnded) writeServerSentEvent(res, "error", { error: message });
	} finally {
		clearInterval(heartbeat);
		if (activityVersion !== undefined) recordSessionActivity(config, body.sessionId, activityVersion);
		settleRun(run);
		endStreamResponse(res);
	}
}

function resolveOperationModels(models: Models, model: AnyModel, options?: ImagesOptions | ClassifierOptions): Models {
	const provider = models.getProvider(model.provider);
	const hasListedApi = provider
		?.getAllModels?.()
		.some((candidate) => candidate.type === model.type && candidate.api === model.api);
	const hasDeclaredApi =
		hasListedApi ||
		(model.type === "image" && provider?.imageApis?.includes(model.api)) ||
		(model.type === "classifier" && provider?.classifierApis?.includes(model.api));
	if (
		hasDeclaredApi &&
		((model.type === "image" && provider?.generateImages) || (model.type === "classifier" && provider?.classify))
	)
		return models;
	const requestModels = createModels();
	const apiKey = options?.apiKey ?? getEnvApiKey(model.provider, options?.env);
	const auth = provider?.auth ?? {
		apiKey: {
			name: "pi-server request auth",
			resolve: async () => ({ auth: { apiKey, headers: options?.headers } }),
		},
	};
	if (model.type === "image") {
		const api = model.api === "pi-image" ? piImageApi() : getImagesApiProvider(model.api);
		if (!api) throw new Error(`No image API registered on pi-server: ${model.api}`);
		requestModels.setProvider(
			createProvider({ id: model.provider, models: [model], auth, images: { [model.api]: api } }),
		);
	} else if (model.type === "classifier") {
		const api = Object.hasOwn(CLASSIFIER_APIS, model.api)
			? CLASSIFIER_APIS[model.api as KnownClassifierApi]
			: undefined;
		if (!api) throw new Error(`No classifier API registered on pi-server: ${model.api}`);
		requestModels.setProvider(
			createProvider({ id: model.provider, models: [model], auth, classifiers: { [model.api]: api } }),
		);
	} else {
		throw new Error("Image generation and classification require an operation-specific model type");
	}
	return requestModels;
}

export function createPiServer(
	configOverride?: Partial<ServerConfig>,
	streamModels?: Models,
	accountsOverride?: ServerAccounts,
	catalogOverride?: PublicModelCatalog,
): HttpServer {
	const serverConfig = loadConfig(configOverride);
	const catalog = catalogOverride ?? new PublicModelCatalog(join(serverConfig.sessionStoreDir, ".model-catalog"));
	const models = streamModels ?? builtinModels();
	loadPersistedSessions(serverConfig.sessionStoreDir);
	const viewer = new ViewerHttp(serverConfig, (ids) => deleteServerSessions(config, ids));
	const antigravity = new AntigravitySessions(serverConfig.sessionStoreDir);
	const config: ServerRuntime = {
		...serverConfig,
		accounts: accountsOverride ?? new ServerAccounts(serverConfig.accountStoreDir),
		antigravity,
		antigravityCatalog: new AntigravityCatalog(() => antigravity.cwd()),
		contexts: new ContextStore(serverConfig.sessionStoreDir),
		viewer,
		activeStreams: new Map(),
		deletingSessions: new Map(),
		requestVersion: { version: 0 },
	};
	viewer.store.watchStartListeners.add((sessionId) => {
		const streams = config.activeStreams.get(sessionId);
		if (!streams) return;
		const frame = `data: ${JSON.stringify({ type: "viewer_watching" })}\n\n`;
		for (const streamRes of streams) {
			if (!streamRes.destroyed && !streamRes.writableEnded) {
				streamRes.write(frame);
			}
		}
	});

	const server = createServer(async (req, res) => {
		const requestStartedAt = performance.now();
		const requestVersion = config.requestVersion;
		const url = new URL(req.url ?? "/", "http://localhost");

		if (req.method === "GET" && url.pathname === "/health") {
			sendJson(res, 200, { status: "ok" });
			return;
		}
		let authStatus: 200 | 401 | 423;
		try {
			if (await viewer.handle(req, res, url)) return;
			authStatus = await viewer.auth.authenticate(req);
		} catch (error) {
			logRequestError(req, error);
			if (!res.headersSent)
				sendError(
					res,
					500,
					error instanceof Error ? error.message : String(error),
					PiServerErrorCode.INTERNAL_ERROR,
				);
			else res.end();
			return;
		}
		if (authStatus !== 200) {
			sendJson(res, authStatus, { error: authStatus === 423 ? "Viewer locked" : "Unauthorized" });
			return;
		}
		if (req.method === "GET" && url.pathname === "/api/model-catalog") {
			const piVersion = url.searchParams.get("pi-version");
			const providersParam = url.searchParams.get("providers");
			const force = url.searchParams.get("force") === "true";
			const providerIds = providersParam
				? providersParam
						.split(",")
						.map((value) => value.trim())
						.filter(Boolean)
				: [...catalog.providerIds()];
			try {
				const entries = await Promise.all(
					providerIds.map(async (providerId) => {
						try {
							const entry = await catalog.get(providerId, piVersion, force);
							return [
								providerId,
								{
									status: entry.status,
									body: JSON.parse(entry.body) as unknown,
									...(entry.etag ? { etag: entry.etag } : {}),
									...(entry.lastModified ? { lastModified: entry.lastModified } : {}),
								},
							] as const;
						} catch (error) {
							if (error instanceof PublicCatalogRequestError && error.status === 400) throw error;
							return [
								providerId,
								{
									status: error instanceof PublicCatalogRequestError ? error.status : 502,
									error: error instanceof Error ? error.message : String(error),
								},
							] as const;
						}
					}),
				);
				sendJson(res, 200, { version: piVersion, providers: Object.fromEntries(entries) });
			} catch (error) {
				sendError(
					res,
					error instanceof PublicCatalogRequestError ? error.status : 502,
					error instanceof Error ? error.message : String(error),
				);
			}
			return;
		}
		const catalogMatch = /^\/api\/model-catalog\/providers\/([^/]+)$/.exec(url.pathname);
		if (req.method === "GET" && catalogMatch) {
			try {
				const entry = await catalog.get(
					catalogMatch[1],
					url.searchParams.get("pi-version"),
					url.searchParams.get("force") === "true",
				);
				const headers = {
					"Content-Type": "application/json",
					"Cache-Control": "no-cache",
					...(entry.etag ? { ETag: entry.etag } : {}),
					...(entry.lastModified ? { "Last-Modified": entry.lastModified } : {}),
				};
				const validators = req.headers["if-none-match"]
					?.split(",")
					.map((value) => value.trim().replace(/^W\//, ""));
				if (
					entry.status === 200 &&
					entry.etag &&
					(validators?.includes("*") || validators?.includes(entry.etag.replace(/^W\//, "")))
				) {
					res.writeHead(304, headers);
					res.end();
				} else {
					res.writeHead(200, headers);
					res.end(entry.body);
				}
			} catch (error) {
				sendError(
					res,
					error instanceof PublicCatalogRequestError ? error.status : 502,
					error instanceof Error ? error.message : String(error),
				);
			}
			return;
		}
		if (req.method === "GET" && url.pathname === "/api/sessions") {
			sendJson(res, 200, { sessions: listSessions() });
			return;
		}
		if (req.method === "GET" && url.pathname === "/api/accounts") {
			try {
				const [accounts, antigravity] = await Promise.all([
					config.accounts.snapshot(),
					config.antigravityCatalog.snapshot(),
				]);
				sendJson(res, 200, { ...accounts, antigravity });
			} catch (error) {
				sendError(
					res,
					500,
					error instanceof Error ? error.message : String(error),
					PiServerErrorCode.INTERNAL_ERROR,
				);
			}
			return;
		}
		const runMatch = /^\/api\/session\/([^/]+)\/runs\/([^/]+)$/.exec(url.pathname);
		if (req.method === "GET" && runMatch) {
			handleSessionRun(decodeURIComponent(runMatch[1]), decodeURIComponent(runMatch[2]), res);
			return;
		}

		const runAbortMatch = /^\/api\/session\/([^/]+)\/runs\/([^/]+)\/abort$/.exec(url.pathname);
		if (req.method === "POST" && runAbortMatch) {
			await readBodyBuffer(req);
			if (rejectDeletingSession(config, { sessionId: decodeURIComponent(runAbortMatch[1]) }, res, requestVersion))
				return;
			await handleSessionRunAbort(decodeURIComponent(runAbortMatch[1]), decodeURIComponent(runAbortMatch[2]), res);
			return;
		}

		if (req.method === "GET" && url.pathname.startsWith("/api/session/") && url.pathname.endsWith("/history")) {
			const encodedSessionId = url.pathname.slice("/api/session/".length, -"/history".length);
			const fromParam = url.searchParams.get("from");
			const from = fromParam === null ? undefined : Number(fromParam);
			if (from !== undefined && (!Number.isInteger(from) || from < 0)) {
				sendError(res, 400, "from must be a non-negative integer", PiServerErrorCode.INVALID_REQUEST);
				return;
			}
			const entriesFromParam = url.searchParams.get("entriesFrom");
			const entriesFrom = entriesFromParam === null ? undefined : Number(entriesFromParam);
			if (entriesFrom !== undefined && (!Number.isInteger(entriesFrom) || entriesFrom < 0)) {
				sendError(res, 400, "entriesFrom must be a non-negative integer", PiServerErrorCode.INVALID_REQUEST);
				return;
			}
			const revisionParam = url.searchParams.get("revision");
			const revision = revisionParam === null ? undefined : Number(revisionParam);
			if (revision !== undefined && (!Number.isInteger(revision) || revision < 0)) {
				sendError(res, 400, "revision must be a non-negative integer", PiServerErrorCode.INVALID_REQUEST);
				return;
			}
			handleSessionHistory(
				decodeURIComponent(encodedSessionId),
				from,
				entriesFrom,
				revision,
				url.searchParams.get("baseTreeHash") ?? undefined,
				res,
			);
			return;
		}

		if (req.method === "POST" && url.pathname === CHUNK_ENDPOINT) {
			try {
				const meta = {
					requestId: url.searchParams.get("id") ?? "",
					target: url.searchParams.get("t") ?? "",
					chunkIndex: Number(url.searchParams.get("i")),
					totalChunks: Number(url.searchParams.get("n")),
				};
				const chunk = await readBodyBuffer(req);
				const chunkResult = receiveRequestChunk(meta, chunk, { requestVersion });
				if (!chunkResult.complete) {
					res.writeHead(202).end();
					return;
				}
				const handled = await handlePostRequest(
					config,
					chunkResult.target,
					JSON.parse(chunkResult.bodyJson) as unknown,
					res,
					models,
					streamModels,
					chunkResult.requestVersion,
					requestStartedAt,
				);
				if (!handled && !res.headersSent) {
					sendError(res, 404, "Not found", PiServerErrorCode.INVALID_REQUEST);
				}
			} catch (err) {
				logRequestError(req, err);
				if (!res.headersSent) {
					sendError(res, 400, err instanceof Error ? err.message : String(err), PiServerErrorCode.INVALID_REQUEST);
				} else {
					res.write(encodeErrorEvent(err instanceof Error ? err.message : String(err)));
					res.end();
				}
			}
			return;
		}

		if (req.method === "POST") {
			try {
				const body = JSON.parse(decodePiServerBody(await readBodyBuffer(req))) as unknown;
				if (
					await handlePostRequest(
						config,
						url.pathname,
						body,
						res,
						models,
						streamModels,
						requestVersion,
						requestStartedAt,
					)
				)
					return;
				if (!res.headersSent) {
					sendError(res, 404, "Not found", PiServerErrorCode.INVALID_REQUEST);
					return;
				}
			} catch (err) {
				logRequestError(req, err);
				if (!res.headersSent) {
					sendError(res, 500, err instanceof Error ? err.message : String(err), PiServerErrorCode.INTERNAL_ERROR);
				} else {
					res.write(encodeErrorEvent(err instanceof Error ? err.message : String(err)));
					res.end();
				}
				return;
			}
		}

		if (req.method === "DELETE" && url.pathname.startsWith("/api/session/")) {
			const sessionId = decodeURIComponent(url.pathname.slice("/api/session/".length));
			const result = await deleteServerSessions(config, [sessionId]);
			if (result.failed.length) sendError(res, 500, result.failed[0].error, PiServerErrorCode.INTERNAL_ERROR);
			else sendJson(res, 200, { deleted: sessionId });
			return;
		}

		sendError(res, 404, "Not found", PiServerErrorCode.INVALID_REQUEST);
	});

	const close = server.close;
	server.close = function (callback) {
		viewer.close();
		const accountCleanup = config.accounts.close();
		const catalogCleanup = catalog.close();
		return close.call(this, (error) => {
			void Promise.all([
				config.contexts.flush(),
				flushPersistedSessions(),
				viewer.auth.flush(),
				viewer.store.flush(),
				accountCleanup,
				catalogCleanup,
				config.antigravity.close(),
				config.antigravityCatalog.close(),
			]).then(
				() => callback?.(error),
				(cleanupError: unknown) =>
					callback?.(cleanupError instanceof Error ? cleanupError : new Error(String(cleanupError))),
			);
		});
	};
	return server;
}

function toProxyEvent(event: AssistantMessageEvent): ProxyAssistantMessageEvent | undefined {
	switch (event.type) {
		case "start":
			return { type: "start" };
		case "text_start":
			return { type: "text_start", contentIndex: event.contentIndex };
		case "text_delta":
			return { type: "text_delta", contentIndex: event.contentIndex, delta: event.delta };
		case "text_end":
			return {
				type: "text_end",
				contentIndex: event.contentIndex,
				contentSignature:
					event.partial.content[event.contentIndex]?.type === "text"
						? (event.partial.content[event.contentIndex] as { textSignature?: string }).textSignature
						: undefined,
			};
		case "thinking_start":
			return { type: "thinking_start", contentIndex: event.contentIndex };
		case "thinking_delta":
			return { type: "thinking_delta", contentIndex: event.contentIndex, delta: event.delta };
		case "thinking_end":
			return {
				type: "thinking_end",
				contentIndex: event.contentIndex,
				contentSignature:
					event.partial.content[event.contentIndex]?.type === "thinking"
						? (event.partial.content[event.contentIndex] as { thinkingSignature?: string }).thinkingSignature
						: undefined,
			};
		case "toolcall_start":
			return {
				type: "toolcall_start",
				contentIndex: event.contentIndex,
				id:
					event.partial.content[event.contentIndex]?.type === "toolCall"
						? (event.partial.content[event.contentIndex] as { id: string }).id
						: "",
				toolName:
					event.partial.content[event.contentIndex]?.type === "toolCall"
						? (event.partial.content[event.contentIndex] as { name: string }).name
						: "",
			};
		case "toolcall_delta":
			return { type: "toolcall_delta", contentIndex: event.contentIndex, delta: event.delta };
		case "toolcall_end":
			return { type: "toolcall_end", contentIndex: event.contentIndex, toolCall: event.toolCall };
		case "done":
			return {
				type: "done",
				reason: event.reason,
				usage: event.message.usage,
				deferred: event.message.deferred,
				message: event.message,
			};
		case "error":
			return {
				type: "error",
				reason: event.reason,
				errorMessage: event.error.errorMessage,
				message: event.error,
				usage: event.error.usage,
			};
		default:
			return undefined;
	}
}

export function startServer(configOverride?: Partial<ServerConfig>): HttpServer {
	const config = loadConfig(configOverride);
	const server = createPiServer(configOverride);
	server.listen(config.port, config.host, () => {
		const address = server.address();
		const port = typeof address === "object" && address !== null ? address.port : config.port;
		const host = config.host.includes(":") && !config.host.startsWith("[") ? `[${config.host}]` : config.host;
		console.log(`pi-server listening on ${host}:${port}`);
	});
	return server;
}
