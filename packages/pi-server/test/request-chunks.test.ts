import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearAllRequestChunks,
	REQUEST_CHUNK_MAX_PENDING_BYTES,
	REQUEST_CHUNK_PENDING_TTL_MS,
	type RequestVersion,
	receiveRequestChunk,
} from "../src/request-chunks.ts";

function chunkMeta(requestId: string, chunkIndex: number, totalChunks: number, target = "/api/stream") {
	return { requestId, target, chunkIndex, totalChunks };
}

describe("request chunks", () => {
	beforeEach(() => {
		clearAllRequestChunks();
	});

	afterEach(() => {
		clearAllRequestChunks();
		vi.useRealTimers();
	});

	it("allows up to one GiB of pending binary request chunks", () => {
		expect(REQUEST_CHUNK_MAX_PENDING_BYTES).toBe(1024 * 1024 * 1024);
	});

	it("expires pending requests while idle and releases the cleanup timer", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);
		const payload = Buffer.from(JSON.stringify({ text: "idle" }));
		const first = payload.subarray(0, 4);
		const last = payload.subarray(4);
		expect(receiveRequestChunk(chunkMeta("pending-idle", 0, 2), first)).toEqual({ complete: false });
		expect(vi.getTimerCount()).toBe(1);

		vi.advanceTimersByTime(REQUEST_CHUNK_PENDING_TTL_MS);
		expect(vi.getTimerCount()).toBe(0);
		expect(receiveRequestChunk(chunkMeta("pending-idle", 1, 2), last)).toEqual({ complete: false });
	});

	it("clears pending requests, byte accounting and cleanup timers", () => {
		vi.useFakeTimers();
		const payload = Buffer.from(JSON.stringify({ text: "clear" }));
		const first = payload.subarray(0, 4);
		const last = payload.subarray(4);
		receiveRequestChunk(chunkMeta("clear-pending", 0, 2), first, { maxPendingBytes: first.length });
		expect(vi.getTimerCount()).toBe(1);
		clearAllRequestChunks();
		expect(vi.getTimerCount()).toBe(0);
		expect(receiveRequestChunk(chunkMeta("clear-pending", 1, 2), last, { maxPendingBytes: last.length })).toEqual({
			complete: false,
		});
		clearAllRequestChunks();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("extends the pending expiry when an identical chunk is retried", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1000);
		const first = Buffer.from("abcd");
		receiveRequestChunk(chunkMeta("pending-refresh", 0, 2), first, { pendingTtlMs: 100 });
		vi.advanceTimersByTime(50);
		receiveRequestChunk(chunkMeta("pending-refresh", 0, 2), first, { pendingTtlMs: 100 });
		vi.advanceTimersByTime(50);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(50);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("reassembles gzip-compressed and raw chunks larger than 64 MiB", () => {
		const bodyJson = JSON.stringify({ text: "x".repeat(49 * 1024 * 1024) });
		const compressed = gzipSync(Buffer.from(bodyJson, "utf-8"), { level: 1 });
		const split = Math.floor(compressed.length / 2);
		expect(receiveRequestChunk(chunkMeta("large-gz", 1, 2), compressed.subarray(split))).toEqual({ complete: false });
		const completed = receiveRequestChunk(chunkMeta("large-gz", 0, 2), compressed.subarray(0, split));
		expect(completed.complete).toBe(true);
		if (!completed.complete) throw new Error("Request did not complete");
		expect(completed.bodyJson).toBe(bodyJson);
	});

	it("accepts identical duplicate chunks as idempotent no-ops and rejects mismatched duplicates", () => {
		const payload = Buffer.from(JSON.stringify({ sessionId: "chunk-idempotent" }), "utf-8");
		const first = payload.subarray(0, 6);
		const second = payload.subarray(6);

		expect(receiveRequestChunk(chunkMeta("request-1", 0, 2), first)).toEqual({ complete: false });
		expect(receiveRequestChunk(chunkMeta("request-1", 0, 2), Buffer.from(first))).toEqual({ complete: false });
		expect(() => receiveRequestChunk(chunkMeta("request-1", 0, 2), Buffer.from("tamper"))).toThrow(
			"Duplicate chunk index does not match: 0",
		);
		expect(() => receiveRequestChunk(chunkMeta("request-1", 1, 2, "/api/session/compact"), second)).toThrow(
			"Chunk metadata does not match the pending request",
		);
		expect(receiveRequestChunk(chunkMeta("request-1", 1, 2), second)).toEqual({
			complete: true,
			target: "/api/stream",
			bodyJson: payload.toString("utf-8"),
			requestVersion: { version: 0 },
		});
	});

	it("drops stale pending chunks before accepting new chunks", () => {
		const payload = Buffer.from(JSON.stringify({ sessionId: "chunk-ttl" }), "utf-8");
		const first = payload.subarray(0, 6);
		const second = payload.subarray(6);

		receiveRequestChunk(chunkMeta("request-ttl", 0, 2), first, { nowMs: 1000, pendingTtlMs: 100 });

		expect(receiveRequestChunk(chunkMeta("request-ttl", 1, 2), second, { nowMs: 1101, pendingTtlMs: 100 })).toEqual({
			complete: false,
		});
		expect(receiveRequestChunk(chunkMeta("request-ttl", 0, 2), first, { nowMs: 1102, pendingTtlMs: 100 })).toEqual({
			complete: true,
			target: "/api/stream",
			bodyJson: payload.toString("utf-8"),
			requestVersion: { version: 0 },
		});
	});

	it("cleans old pending requests to stay under the pending byte limit", () => {
		receiveRequestChunk(chunkMeta("request-old", 0, 2), Buffer.from("abcd"), { maxPendingBytes: 4 });
		expect(receiveRequestChunk(chunkMeta("request-new", 0, 2), Buffer.from("wxyz"), { maxPendingBytes: 4 })).toEqual({
			complete: false,
		});
		expect(receiveRequestChunk(chunkMeta("request-old", 1, 2), Buffer.from("efgh"), { maxPendingBytes: 8 })).toEqual({
			complete: false,
		});
	});

	it("rejects unsupported chunk targets", () => {
		expect(() => receiveRequestChunk(chunkMeta("bad-target", 0, 1, "/api/session/init"), Buffer.from("{}"))).toThrow(
			"Unsupported chunk target: /api/session/init",
		);
	});

	it("registers every static ChunkRequest.postJson target used by pi-client and coding-agent", () => {
		const repoRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
		const clientFiles = [
			"packages/coding-agent/src/core/pi-server-client.ts",
			"packages/coding-agent/src/core/pi-server-accounts.ts",
			"packages/coding-agent/src/core/pi-server-observer.ts",
			"packages/pi-client/bin/send.js",
		];
		const targets = new Set<string>();
		for (const relPath of clientFiles) {
			const source = readFileSync(resolve(repoRoot, relPath), "utf-8");
			for (const match of source.matchAll(/\.postJson\(\s*(?:[\r\n\s]*)?"(\/api\/[^"]+)"/g)) {
				targets.add(match[1]);
			}
			for (const match of source.matchAll(/endpoint:\s*([^;\n]+)/g)) {
				for (const literal of match[1].matchAll(/"(\/api\/[^"]+)"/g)) {
					targets.add(literal[1]);
				}
			}
		}
		expect(targets.size).toBeGreaterThanOrEqual(15);
		for (const target of targets) {
			const completed = receiveRequestChunk(chunkMeta(`allow-${target}`, 0, 1, target), Buffer.from("{}"));
			expect(completed).toMatchObject({ complete: true, target, bodyJson: "{}" });
		}
	});

	it("keeps the earliest request version through out-of-order parsing and duplicates", () => {
		const payload = Buffer.from(JSON.stringify({ sessionId: "versioned" }));
		const first = payload.subarray(0, 4);
		const last = payload.subarray(4);
		const early: RequestVersion = { version: 3, deletion: { sessionId: "deleted", next: { version: 9 } } };
		receiveRequestChunk(chunkMeta("versioned", 0, 2), first, { requestVersion: { version: 8 } });
		receiveRequestChunk(chunkMeta("versioned", 0, 2), first, { requestVersion: early });
		const completed = receiveRequestChunk(chunkMeta("versioned", 1, 2), last, { requestVersion: { version: 10 } });
		expect(completed).toMatchObject({ complete: true, requestVersion: early });
		expect(Reflect.get(completed, "requestVersion")).toBe(early);
	});

	it("preserves the retained checkpoint for duplicate chunks with the same version", () => {
		const payload = Buffer.from(JSON.stringify({ sessionId: "same-version" }));
		const first = payload.subarray(0, 4);
		const last = payload.subarray(4);
		const checkpoint: RequestVersion = { version: 3 };
		receiveRequestChunk(chunkMeta("same-version", 0, 2), first, { requestVersion: checkpoint });
		checkpoint.deletion = { sessionId: "deleted", next: { version: 4 } };
		receiveRequestChunk(chunkMeta("same-version", 0, 2), first, { requestVersion: { version: 3 } });
		const completed = receiveRequestChunk(chunkMeta("same-version", 1, 2), last, { requestVersion: { version: 3 } });
		expect(Reflect.get(completed, "requestVersion")).toBe(checkpoint);
	});
});
