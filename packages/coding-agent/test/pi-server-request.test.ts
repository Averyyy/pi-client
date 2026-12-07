import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChunkRequest, decodePiServerBody } from "../src/core/pi-server-request.ts";

function parseChunkUrl(url: string) {
	const parsed = new URL(url);
	return {
		pathname: parsed.pathname,
		id: parsed.searchParams.get("id") ?? "",
		target: parsed.searchParams.get("t") ?? "",
		index: Number(parsed.searchParams.get("i")),
		total: Number(parsed.searchParams.get("n")),
	};
}

function makeIncompressibleText(bytes: number): string {
	return randomBytes(bytes).toString("base64");
}

describe("ChunkRequest", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		delete process.env.PI_CLIENT_MAX_REQUEST_KB;
	});

	it("gzip-compresses large compressible payloads into a single direct post under limit", async () => {
		process.env.PI_CLIENT_MAX_REQUEST_KB = "2";
		const capturedRequests: { url: string; contentType: string | null; body: Buffer }[] = [];

		const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
			const headers = new Headers(init?.headers);
			const raw = init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.from(String(init?.body ?? ""));
			capturedRequests.push({ url, contentType: headers.get("Content-Type"), body: raw });
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});

		vi.stubGlobal("fetch", mockFetch);

		const payload = { sessionId: "gzip-direct", text: "x".repeat(64 * 1024) };
		const request = new ChunkRequest({ serverUrl: "http://pi-server.test", authToken: "token" });
		const response = await request.postJson("/api/stream", payload);

		expect(response.ok).toBe(true);
		expect(capturedRequests).toHaveLength(1);
		expect(capturedRequests[0].url).toBe("http://pi-server.test/api/stream");
		expect(capturedRequests[0].contentType).toBe("application/octet-stream");
		expect(capturedRequests[0].body.byteLength).toBeLessThan(2048);
		expect(JSON.parse(decodePiServerBody(capturedRequests[0].body))).toEqual(payload);
	});

	it("routes oversized incompressible posts through raw binary chunks with 202 acks", async () => {
		process.env.PI_CLIENT_MAX_REQUEST_KB = "2";
		const maxBytes = 2 * 1024;
		const capturedChunks: { url: string; bytes: number; data: Buffer }[] = [];

		const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
			const meta = parseChunkUrl(url);
			const data = init?.body instanceof Uint8Array ? Buffer.from(init.body) : Buffer.alloc(0);
			capturedChunks.push({ url, bytes: data.byteLength, data });

			if (meta.pathname === "/api/request/chunk") {
				if (capturedChunks.length < meta.total) {
					return new Response(null, { status: 202 });
				}
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}

			return new Response("unexpected direct request", { status: 500 });
		});

		vi.stubGlobal("fetch", mockFetch);

		const payload = {
			sessionId: "chunk-class-test",
			content: makeIncompressibleText(20 * 1024),
		};
		const request = new ChunkRequest({ serverUrl: "http://pi-server.test", authToken: "token" });
		const response = await request.postJson("/api/session/compact", payload);

		expect(response.ok).toBe(true);
		expect(capturedChunks.length).toBeGreaterThan(1);
		expect(capturedChunks.every((chunk) => chunk.bytes <= maxBytes)).toBe(true);
		expect(capturedChunks.every((chunk) => parseChunkUrl(chunk.url).pathname === "/api/request/chunk")).toBe(true);
		expect(capturedChunks.every((chunk) => parseChunkUrl(chunk.url).target === "/api/session/compact")).toBe(true);

		const ordered = capturedChunks
			.slice()
			.sort((left, right) => parseChunkUrl(left.url).index - parseChunkUrl(right.url).index)
			.map((chunk) => chunk.data);
		expect(JSON.parse(decodePiServerBody(Buffer.concat(ordered)))).toEqual(payload);
	});

	it("does not add provider timeout signals to chunk uploads", async () => {
		process.env.PI_CLIENT_MAX_REQUEST_KB = "2";
		const controller = new AbortController();
		const seenSignals: (AbortSignal | null | undefined)[] = [];
		let received = 0;

		const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
			seenSignals.push(init?.signal);
			const meta = parseChunkUrl(url);
			received++;
			if (received < meta.total) {
				return new Response(null, { status: 202 });
			}
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		vi.stubGlobal("fetch", mockFetch);

		const request = new ChunkRequest({
			serverUrl: "http://pi-server.test",
			authToken: "token",
			signal: controller.signal,
		});
		const response = await request.postJson("/api/stream", {
			sessionId: "chunk-timeout-test",
			content: makeIncompressibleText(20 * 1024),
		});

		expect(response.ok).toBe(true);
		expect(seenSignals.length).toBeGreaterThan(1);
		expect(seenSignals.every((signal) => signal === controller.signal)).toBe(true);
	});

	it("uploads chunks with at most four concurrent requests", async () => {
		process.env.PI_CLIENT_MAX_REQUEST_KB = "2";
		let activeRequests = 0;
		let maxActiveRequests = 0;
		const receivedChunks = new Set<number>();

		const mockFetch = vi.fn(async (url: string) => {
			const meta = parseChunkUrl(url);
			activeRequests++;
			maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
			await new Promise<void>((resolve) => {
				setTimeout(resolve, 5);
			});
			activeRequests--;
			receivedChunks.add(meta.index);
			if (receivedChunks.size === meta.total) {
				return new Response(JSON.stringify({ ok: true }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}
			return new Response(null, { status: 202 });
		});

		vi.stubGlobal("fetch", mockFetch);

		const request = new ChunkRequest({ serverUrl: "http://pi-server.test", authToken: "token" });
		const response = await request.postJson("/api/session/compact", {
			sessionId: "chunk-parallel-test",
			content: makeIncompressibleText(24 * 1024),
		});

		expect(response.ok).toBe(true);
		expect(mockFetch.mock.calls.length).toBeGreaterThan(4);
		expect(maxActiveRequests).toBe(4);
	});

	it("uses the same pi-server request object for bodyless gets", async () => {
		const capturedRequests: { url: string; method?: string; body?: RequestInit["body"] }[] = [];
		const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
			capturedRequests.push({ url, method: init?.method, body: init?.body });
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { "Content-Type": "application/json" },
			});
		});

		vi.stubGlobal("fetch", mockFetch);

		const request = new ChunkRequest({ serverUrl: "http://pi-server.test", authToken: "" });
		const response = await request.getJson("/api/session/session-a/history");

		expect(response.ok).toBe(true);
		expect(capturedRequests).toEqual([
			{
				url: "http://pi-server.test/api/session/session-a/history",
				method: "GET",
				body: undefined,
			},
		]);
	});
});
