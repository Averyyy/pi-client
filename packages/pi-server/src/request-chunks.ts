import { Buffer } from "node:buffer";
import { decodePiServerBody } from "@earendil-works/pi-coding-agent/pi-server-request";

export const CHUNK_ENDPOINT = "/api/request/chunk";

const ALLOWED_TARGETS = new Set([
	"/api/session/compact",
	"/api/stream",
	"/api/generate-images",
	"/api/classify",
	"/api/provider-callback",
	"/api/cancel-deferred",
	"/api/receive",
	"/api/observer",
	"/api/accounts/login",
	"/api/accounts/login/reply",
	"/api/accounts/login/cancel",
	"/api/accounts/logout",
	"/api/accounts/refresh",
	"/api/antigravity/logout",
	"/api/antigravity/release",
	"/api/antigravity/compact",
	"/api/antigravity/steer",
	"/api/antigravity/sessions/list",
	"/api/antigravity/sessions/attach",
]);

export interface RequestChunkMeta {
	requestId: string;
	target: string;
	chunkIndex: number;
	totalChunks: number;
}

export interface RequestVersion {
	version: number;
	deletion?: { sessionId: string; next: RequestVersion };
}

interface PendingRequest {
	requestVersion: RequestVersion;
	target: string;
	totalChunks: number;
	chunks: Map<number, Buffer>;
	receivedBytes: number;
	expiresAtMs: number;
}

interface PendingChunkResult {
	complete: false;
}

interface CompleteChunkResult {
	complete: true;
	target: string;
	bodyJson: string;
	requestVersion: RequestVersion;
}

const pendingRequests = new Map<string, PendingRequest>();
let pendingRequestBytes = 0;
let cleanupTimer: ReturnType<typeof setTimeout> | undefined;

export const REQUEST_CHUNK_PENDING_TTL_MS = 5 * 60 * 1000;
export const REQUEST_CHUNK_MAX_PENDING_BYTES = 1024 * 1024 * 1024;

interface ReceiveRequestChunkOptions {
	requestVersion?: RequestVersion;
	nowMs?: number;
	pendingTtlMs?: number;
	maxPendingBytes?: number;
}

function assertValidChunk(meta: RequestChunkMeta): void {
	if (!meta.requestId) throw new Error("requestId is required");
	if (!ALLOWED_TARGETS.has(meta.target)) throw new Error(`Unsupported chunk target: ${meta.target}`);
	if (!Number.isInteger(meta.totalChunks) || meta.totalChunks <= 0) {
		throw new Error("totalChunks must be a positive integer");
	}
	if (!Number.isInteger(meta.chunkIndex) || meta.chunkIndex < 0 || meta.chunkIndex >= meta.totalChunks) {
		throw new Error("chunkIndex must be an integer within the chunk range");
	}
}

function deletePendingRequest(requestId: string, pending: PendingRequest): void {
	pendingRequests.delete(requestId);
	pendingRequestBytes -= pending.receivedBytes;
}

function cleanupExpiredRequests(nowMs: number): void {
	for (const [requestId, pending] of pendingRequests) {
		if (pending.expiresAtMs <= nowMs) {
			deletePendingRequest(requestId, pending);
		}
	}
}

function scheduleCleanup(nowMs: number): void {
	if (cleanupTimer) clearTimeout(cleanupTimer);
	cleanupTimer = undefined;
	let expiresAtMs = Number.POSITIVE_INFINITY;
	for (const pending of pendingRequests.values()) expiresAtMs = Math.min(expiresAtMs, pending.expiresAtMs);
	if (expiresAtMs === Number.POSITIVE_INFINITY) return;
	cleanupTimer = setTimeout(
		() => {
			cleanupTimer = undefined;
			const now = Date.now();
			cleanupExpiredRequests(now);
			scheduleCleanup(now);
		},
		Math.max(0, expiresAtMs - nowMs),
	);
	cleanupTimer.unref();
}

function cleanupForPendingBytes(extraBytes: number, maxPendingBytes: number, protectedRequestId: string): void {
	for (const [requestId, pending] of pendingRequests) {
		if (pendingRequestBytes + extraBytes <= maxPendingBytes) return;
		if (requestId !== protectedRequestId) {
			deletePendingRequest(requestId, pending);
		}
	}
	if (pendingRequestBytes + extraBytes > maxPendingBytes) {
		throw new Error("Request chunk pending bytes limit exceeded");
	}
}

export function receiveRequestChunk(
	meta: RequestChunkMeta,
	chunk: Buffer,
	options: ReceiveRequestChunkOptions = {},
): PendingChunkResult | CompleteChunkResult {
	assertValidChunk(meta);

	const nowMs = options.nowMs ?? Date.now();
	const requestVersion = options.requestVersion ?? { version: 0 };
	cleanupExpiredRequests(nowMs);

	let pending = pendingRequests.get(meta.requestId);
	if (pending) {
		if (pending.target !== meta.target || pending.totalChunks !== meta.totalChunks) {
			throw new Error("Chunk metadata does not match the pending request");
		}
		const existing = pending.chunks.get(meta.chunkIndex);
		if (existing) {
			if (!existing.equals(chunk)) {
				throw new Error(`Duplicate chunk index does not match: ${meta.chunkIndex}`);
			}
			if (requestVersion.version < pending.requestVersion.version) pending.requestVersion = requestVersion;
			pending.expiresAtMs = nowMs + (options.pendingTtlMs ?? REQUEST_CHUNK_PENDING_TTL_MS);
			scheduleCleanup(nowMs);
			return { complete: false };
		}
		if (requestVersion.version < pending.requestVersion.version) pending.requestVersion = requestVersion;
	}

	cleanupForPendingBytes(chunk.length, options.maxPendingBytes ?? REQUEST_CHUNK_MAX_PENDING_BYTES, meta.requestId);
	if (!pending) {
		pending = {
			requestVersion,
			target: meta.target,
			totalChunks: meta.totalChunks,
			chunks: new Map(),
			receivedBytes: 0,
			expiresAtMs: nowMs + (options.pendingTtlMs ?? REQUEST_CHUNK_PENDING_TTL_MS),
		};
		pendingRequests.set(meta.requestId, pending);
	}
	pending.chunks.set(meta.chunkIndex, chunk);
	pending.receivedBytes += chunk.length;
	pending.expiresAtMs = nowMs + (options.pendingTtlMs ?? REQUEST_CHUNK_PENDING_TTL_MS);
	pendingRequestBytes += chunk.length;

	if (pending.chunks.size !== pending.totalChunks) {
		scheduleCleanup(nowMs);
		return { complete: false };
	}

	const orderedChunks: Buffer[] = [];
	for (let index = 0; index < pending.totalChunks; index++) {
		const part = pending.chunks.get(index);
		if (part === undefined) throw new Error(`Missing chunk index: ${index}`);
		orderedChunks.push(part);
	}

	deletePendingRequest(meta.requestId, pending);
	scheduleCleanup(nowMs);
	return {
		complete: true,
		target: pending.target,
		bodyJson: decodePiServerBody(Buffer.concat(orderedChunks)),
		requestVersion: pending.requestVersion,
	};
}

export function clearAllRequestChunks(): void {
	if (cleanupTimer) clearTimeout(cleanupTimer);
	cleanupTimer = undefined;
	pendingRequests.clear();
	pendingRequestBytes = 0;
}
