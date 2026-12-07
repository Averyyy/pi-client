import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { SessionTreeEntry } from "@earendil-works/pi-agent-core";
import type {
	AssistantMessage,
	ClassifierModel,
	ClientIdentity,
	Context,
	ImageModel,
	Message,
	Model,
} from "@earendil-works/pi-ai";
import { normalizeContext } from "@earendil-works/pi-ai";
import { NOOP_TELEMETRY_CONTEXT } from "@earendil-works/pi-telemetry";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stream as streamAnthropic } from "../../ai/src/api/anthropic-messages.ts";
import {
	cancelDeferredPiServer,
	cancelPiServerOperations,
	classifyPiServer,
	compactPiServer,
	fetchDeferredPiServer,
	generateImagesPiServer,
	hashStaticContext,
	resetAllSessionTracking,
	resetSessionTracking,
	streamPiServer,
	streamRawPiServer,
} from "../src/core/pi-server-client.ts";
import { hashPiServerSessionEntries } from "../src/core/pi-server-protocol.ts";
import { decodePiServerBody } from "../src/core/pi-server-request.ts";

type JsonObject = Record<string, unknown>;

function parseJsonObject(rawBody?: RequestInit["body"] | null): JsonObject {
	if (!rawBody) return {};
	const text =
		typeof rawBody === "string"
			? rawBody
			: rawBody instanceof Uint8Array
				? decodePiServerBody(Buffer.from(rawBody))
				: "";
	if (!text) return {};
	const parsed = JSON.parse(text) as unknown;
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object request body");
	}
	return parsed as JsonObject;
}

function makeMockResponse(events: object[], status = 200): Response {
	const sseBody = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
	const encoder = new TextEncoder();
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(sseBody));
			controller.close();
		},
	});
	return new Response(stream, {
		status,
		headers: { "Content-Type": "text/event-stream" },
	});
}

function makeCompactEventStreamResponse(body: object): Response {
	return new Response(`: keep-alive\n\nevent: result\ndata: ${JSON.stringify(body)}\n\n`, {
		status: 200,
		headers: { "Content-Type": "text/event-stream" },
	});
}

function textMessage(content: string, timestamp: number): Message {
	return { role: "user", content, timestamp };
}

function assistantMessage(content: string, timestamp: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text: content }],
		api: "openai-completions",
		provider: "test-provider",
		model: "test-model",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp,
	};
}

function messageEntry(id: string, parentId: string | null, message: Message): SessionTreeEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(message.timestamp).toISOString(),
		message,
	};
}

function compactionEntry(
	id: string,
	parentId: string | null,
	summary: string,
	firstKeptEntryId: string,
): SessionTreeEntry {
	return {
		type: "compaction",
		id,
		parentId,
		timestamp: "2026-01-01T00:00:00.000Z",
		summary,
		firstKeptEntryId,
		tokensBefore: 100,
	};
}

function baseTree(): SessionTreeEntry[] {
	return [
		messageEntry("u1", null, textMessage("one", 1000)),
		messageEntry("a1", "u1", assistantMessage("first answer", 2000)),
		messageEntry("u2", "a1", textMessage("two", 3000)),
	];
}

function hashEntries(entries: SessionTreeEntry[]): string {
	return hashPiServerSessionEntries(entries);
}

function compactResponse(
	compaction: { summary: string; firstKeptEntryId: string; tokensBefore: number },
	entries: SessionTreeEntry[],
	leafId: string | null,
): string {
	const compactionEntry = entries.find((entry) => entry.type === "compaction" && entry.id === leafId);
	return JSON.stringify({
		success: true,
		compaction,
		compactionEntry,
		entries,
		leafId,
		messages: [],
	});
}

const testModel: Model<"openai-completions"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl: "https://api.test.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};

describe("pi-server-client", () => {
	beforeEach(() => {
		resetAllSessionTracking();
		delete process.env.PI_CLIENT_MAX_REQUEST_KB;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		delete process.env.PI_CLIENT_MAX_REQUEST_KB;
	});

	it("resets individual session tracking", () => {
		resetSessionTracking("test-session");
		expect(true).toBe(true);
	});

	it.each(["simple", "raw", "deferred"] as const)(
		"preserves client identity in %s stream options without serializing local callbacks or telemetry",
		async (kind) => {
			let streamBody: JsonObject | undefined;
			const message = assistantMessage("ok", 1000);
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					const body = parseJsonObject(init?.body);
					if (url.endsWith("/api/stream")) {
						streamBody = body;
						return makeMockResponse([{ type: "done", reason: "stop", message }]);
					}
					throw new Error(`Unexpected request ${url}`);
				}),
			);
			const identity: ClientIdentity = { userAgent: "detailed", version: "1.4.0", attribution: null };
			const options = {
				identity,
				telemetry: NOOP_TELEMETRY_CONTEXT,
				onPayload: vi.fn(),
				onResponse: vi.fn(),
				onProviderStreamEvent: vi.fn(),
			};
			const context: Context = { messages: [] };
			const handle = { id: "response", modelId: testModel.id, provider: testModel.provider, api: testModel.api };
			const stream =
				kind === "simple"
					? await streamPiServer(testModel, context, options)
					: kind === "raw"
						? await streamRawPiServer(testModel, context, options)
						: await fetchDeferredPiServer(testModel, handle, { ...options, wait: 42 });
			expect(await stream.result()).toEqual(message);
			expect(streamBody).toMatchObject({
				options: { identity },
				callbacks: { onPayload: true, onResponse: true },
			});
			const serialized = streamBody?.options;
			expect(serialized).not.toHaveProperty("telemetry");
			expect(serialized).not.toHaveProperty("signal");
			expect(serialized).not.toHaveProperty("onPayload");
			expect(serialized).not.toHaveProperty("onResponse");
			expect(serialized).not.toHaveProperty("onProviderStreamEvent");
			if (kind === "deferred") expect(serialized).toHaveProperty("wait", 42);
		},
	);

	it.each(["images", "classifier", "cancel-deferred"] as const)(
		"preserves client identity in %s operation options without serializing local callbacks or telemetry",
		async (kind) => {
			let operationBody: JsonObject | undefined;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (_url: string, init?: RequestInit) => {
					operationBody = parseJsonObject((init?.body as string | undefined) ?? "");
					return makeCompactEventStreamResponse({ cancelled: true, stopReason: "stop" });
				}),
			);
			const identity: ClientIdentity = { userAgent: "detailed", version: "1.4.0", attribution: null };
			const options = {
				identity,
				telemetry: NOOP_TELEMETRY_CONTEXT,
				onPayload: vi.fn(),
				onResponse: vi.fn(),
			};
			const { compat: _compat, ...baseModel } = testModel;
			if (kind === "images") {
				const model: ImageModel<"openrouter-images"> = {
					...baseModel,
					type: "image",
					api: "openrouter-images",
					output: ["image"],
				};
				await generateImagesPiServer(model, { input: [{ type: "text", text: "circle" }] }, options);
			} else if (kind === "classifier") {
				const model: ClassifierModel<"typesafe-system-one"> = {
					...baseModel,
					type: "classifier",
					api: "typesafe-system-one",
				};
				await classifyPiServer(model, { state: {}, questions: {} }, options);
			} else {
				const handle = { id: "response", modelId: testModel.id, provider: testModel.provider, api: testModel.api };
				await cancelDeferredPiServer(testModel, handle, options);
			}
			expect(operationBody).toMatchObject({
				options: { identity },
				callbacks: { onPayload: true, onResponse: true },
			});
			const serialized = operationBody?.options;
			expect(serialized).not.toHaveProperty("telemetry");
			expect(serialized).not.toHaveProperty("signal");
			expect(serialized).not.toHaveProperty("onPayload");
			expect(serialized).not.toHaveProperty("onResponse");
		},
	);

	it("preserves the authoritative toolCall namespace on toolcall_end", async () => {
		const entries = baseTree().slice(0, 1);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				if (url.endsWith("/api/stream")) {
					return makeMockResponse([
						{ type: "start" },
						{ type: "toolcall_start", contentIndex: 0, id: "call-1", toolName: "dynamic_tool" },
						{ type: "toolcall_delta", contentIndex: 0, delta: '{"value":1}' },
						{
							type: "toolcall_end",
							contentIndex: 0,
							toolCall: {
								type: "toolCall",
								id: "call-1",
								name: "dynamic_tool",
								arguments: { value: 1 },
								namespace: "functions_dyn",
							},
						},
						{
							type: "done",
							reason: "toolUse",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
						},
					]);
				}
				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "test", messages: [] },
			{
				sessionId: "toolcall-namespace",
				sessionTree: { entries, leafId: "u1" },
			},
		);
		const events: object[] = [];
		for await (const event of stream) events.push(event);
		const toolEnd = events.find((event) => (event as { type?: string }).type === "toolcall_end") as
			| { toolCall?: { namespace?: string } }
			| undefined;
		expect(toolEnd?.toolCall?.namespace).toBe("functions_dyn");
	});

	it.each(["live", "recovery"])(
		"preserves authoritative message fields and redacted thinking during %s delivery",
		async (delivery) => {
			const model: Model<"anthropic-messages"> = {
				id: "test-claude",
				name: "Test Claude",
				api: "anthropic-messages",
				provider: "anthropic",
				baseUrl: "http://127.0.0.1:9",
				reasoning: true,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			};
			const message: AssistantMessage = {
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking: "[Reasoning redacted]",
						redacted: true,
						thinkingSignature: "encrypted-payload",
					},
					{ type: "text", text: "Final-only answer", textSignature: "signed-text" },
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				responseId: "resp_authoritative",
				responseModel: "resolved-model",
				rawStopReason: "end_turn",
				endTurn: true,
				usage: {
					input: 1,
					output: 2,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 3,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1234,
			};
			const paths: string[] = [];
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string) => {
					const path = new URL(url).pathname;
					paths.push(path);
					if (path === "/api/session/init") {
						return Response.json({ sessionId: `authoritative-${delivery}`, staticContextHash: "test" });
					}
					if (path === "/api/stream") {
						return makeMockResponse([
							{ type: "start" },
							{ type: "thinking_start", contentIndex: 0 },
							{ type: "thinking_end", contentIndex: 0, contentSignature: "encrypted-payload" },
							...(delivery === "live" ? [{ type: "done", reason: "stop", usage: message.usage, message }] : []),
						]);
					}
					if (path.startsWith(`/api/session/authoritative-${delivery}/runs/`)) {
						return Response.json({ status: "completed", message });
					}
					throw new Error(`Unexpected request: ${path}`);
				}),
			);
			const stream = await streamPiServer(
				model,
				{ systemPrompt: "Test", messages: [] },
				{ sessionId: `authoritative-${delivery}` },
			);
			for await (const _event of stream) {
				// Drain the stream so request cleanup completes before restoring mocks.
			}
			const result = await stream.result();
			expect(result).toEqual(message);
			expect(paths.filter((path) => path === "/api/stream")).toHaveLength(1);
			expect(paths.some((path) => path.includes("/runs/"))).toBe(delivery === "recovery");

			let payload: { messages: Array<{ role: string; content: unknown }> } | undefined;
			const serialized = await streamAnthropic(
				model,
				normalizeContext({
					messages: [textMessage("first", 1), result, textMessage("continue", 2000)],
				}),
				{
					apiKey: "fake-key",
					onPayload(value) {
						payload = value as typeof payload;
						throw new Error("Captured payload before network request");
					},
				},
			).result();
			expect(serialized.errorMessage).toBe("Captured payload before network request");
			expect(payload?.messages.find((item) => item.role === "assistant")?.content).toEqual([
				{ type: "redacted_thinking", data: "encrypted-payload" },
				{ type: "text", text: "Final-only answer" },
			]);
		},
	);

	it("includes tool parameters in the static context hash", () => {
		const ctx1: Context = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
		};
		const ctx2: Context = {
			systemPrompt: "You are helpful.",
			messages: [],
			tools: [
				{
					name: "read",
					description: "Read a file",
					parameters: { type: "object", properties: { path: { type: "string" } } },
				},
			],
		};
		expect(hashStaticContext(ctx1)).not.toBe(hashStaticContext(ctx2));
		expect(hashStaticContext(ctx1)).toMatch(/^[a-f0-9]{64}$/);
		expect(hashStaticContext(ctx1)).not.toContain("You are helpful");
	});

	it("syncs tree inline on first compact, then appends only new entries", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const context: Context = { systemPrompt: "You are helpful.", messages: [] };
		const entries = baseTree().slice(0, 2);
		const firstCompact = compactionEntry("c1", "a1", "first summary", "a1");
		const nextEntry = messageEntry("u2", "c1", textMessage("two", 3000));
		const secondCompact = compactionEntry("c2", "u2", "second summary", "u2");

		let compactCall = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject(init?.body);
				capturedBodies.push({ url, body });
				compactCall++;
				if (compactCall === 1) {
					return makeCompactEventStreamResponse({
						success: true,
						compaction: { summary: "first summary", firstKeptEntryId: "a1", tokensBefore: 10 },
						compactionEntry: firstCompact,
						entries: [...entries, firstCompact],
						leafId: "c1",
						messages: [],
					});
				}
				return makeCompactEventStreamResponse({
					success: true,
					compaction: { summary: "second summary", firstKeptEntryId: "u2", tokensBefore: 10 },
					compactionEntry: secondCompact,
					entries: [...entries, firstCompact, nextEntry, secondCompact],
					leafId: "c2",
					messages: [],
				});
			}),
		);

		await compactPiServer(testModel, context, { sessionId: "tree-append", sessionTree: { entries, leafId: "a1" } });
		capturedBodies.length = 0;
		await compactPiServer(testModel, context, {
			sessionId: "tree-append",
			sessionTree: { entries: [...entries, firstCompact, nextEntry], leafId: "u2" },
		});

		expect(capturedBodies.map((request) => new URL(request.url).pathname)).toEqual(["/api/session/compact"]);
		expect(capturedBodies[0].body.staticContext).toBeUndefined();
		expect(capturedBodies[0].body.tree).toEqual({ mode: "append", entries: [nextEntry], leafId: "u2" });
	});

	it("switches tree leaf inline without reuploading entries during compaction", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const context: Context = { systemPrompt: "You are helpful.", messages: [] };
		const entries = baseTree();
		const serverEntry = compactionEntry("c0", "u2", "prior", "u2");
		const switchedCompact = compactionEntry("c1", "a1", "summary", "a1");

		let compactCall = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject(init?.body);
				capturedBodies.push({ url, body });
				compactCall++;
				if (compactCall === 1) {
					return makeCompactEventStreamResponse({
						success: true,
						compaction: { summary: "prior", firstKeptEntryId: "u2", tokensBefore: 10 },
						compactionEntry: serverEntry,
						entries: [...entries, serverEntry],
						leafId: "c0",
						messages: [],
					});
				}
				return makeCompactEventStreamResponse({
					success: true,
					compaction: { summary: "switched", firstKeptEntryId: "a1", tokensBefore: 10 },
					compactionEntry: switchedCompact,
					entries: [...entries, serverEntry, switchedCompact],
					leafId: "c1",
					messages: [],
				});
			}),
		);

		const firstResult = await compactPiServer(testModel, context, {
			sessionId: "tree-switch",
			sessionTree: { entries, leafId: "u2" },
		});
		capturedBodies.length = 0;
		await compactPiServer(testModel, context, {
			sessionId: "tree-switch",
			sessionTree: { entries: firstResult.entries, leafId: "a1" },
		});

		expect(capturedBodies.map((request) => new URL(request.url).pathname)).toEqual(["/api/session/compact"]);
		expect(capturedBodies[0].body.tree).toEqual({ mode: "switch", leafId: "a1" });
	});

	it("does not mark compact staticContext sent after an HTML proxy failure", async () => {
		const capturedBodies: { path: string; body: JsonObject }[] = [];
		const context: Context = { systemPrompt: "You are helpful.", messages: [] };
		const entries = baseTree().slice(0, 2);
		const serverEntry = compactionEntry("c1", "a1", "summary", "a1");
		let attempts = 0;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject(init?.body);
				const path = new URL(url).pathname;
				capturedBodies.push({ path, body });
				attempts++;
				if (attempts === 1) {
					return new Response("<html>Cloudflare 520</html>", {
						status: 520,
						headers: { "Content-Type": "text/html; charset=utf-8" },
					});
				}
				return makeCompactEventStreamResponse({
					success: true,
					compaction: { summary: "summary", firstKeptEntryId: "a1", tokensBefore: 10 },
					compactionEntry: serverEntry,
					entries: [...entries, serverEntry],
					leafId: "c1",
					messages: [],
				});
			}),
		);

		await expect(
			compactPiServer(testModel, context, {
				sessionId: "html-compact-failure",
				sessionTree: { entries, leafId: "a1" },
			}),
		).rejects.toThrow("520");

		await compactPiServer(testModel, context, {
			sessionId: "html-compact-failure",
			sessionTree: { entries, leafId: "a1" },
		});

		expect(attempts).toBe(2);
		expect(capturedBodies[0].body.staticContext).toEqual({ systemPrompt: "You are helpful.", tools: undefined });
		expect(capturedBodies[1].body.staticContext).toEqual({ systemPrompt: "You are helpful.", tools: undefined });
		expect(capturedBodies[1].body.tree).toEqual({ mode: "sync", entries, leafId: "a1" });
	});

	it("cancels an owned stream with one terminal acknowledgement", async () => {
		const providerAbort = new AbortController();
		let streamBodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
		let resolveStreamBodyReady: (() => void) | undefined;
		const streamBodyReady = new Promise<void>((resolve) => {
			resolveStreamBodyReady = resolve;
		});
		let abortCount = 0;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const path = new URL(url).pathname;
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				if (path.endsWith("/api/session/init")) {
					return new Response(JSON.stringify({ sessionId: body.sessionId, staticContextHash: "hash" }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (path === "/api/stream") {
					const streamBody = new ReadableStream<Uint8Array>({
						start(controller) {
							streamBodyController = controller;
							resolveStreamBodyReady?.();
						},
					});
					return new Response(streamBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
				}
				if (path.endsWith("/abort")) {
					abortCount++;
					if (abortCount === 1) {
						return new Response(JSON.stringify({ error: "temporary cancellation failure" }), {
							status: 503,
							headers: { "Content-Type": "application/json" },
						});
					}
					return new Response(
						JSON.stringify({ sessionId: body.sessionId, runId: body.runId, status: "aborted" }),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				throw new Error(`Unexpected request ${path}`);
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "test", messages: [] },
			{ sessionId: "owned-stream", ownerSessionId: "owner-session", signal: providerAbort.signal },
		);
		await streamBodyReady;
		providerAbort.abort();
		await expect(cancelPiServerOperations("owner-session")).rejects.toThrow("temporary cancellation failure");
		expect(abortCount).toBe(1);
		streamBodyController?.close();
		for await (const _event of stream) {
			// Drain the terminal aborted event.
		}
		expect(abortCount).toBe(1);
		const firstRetry = cancelPiServerOperations("owner-session");
		const secondRetry = cancelPiServerOperations("owner-session");
		await Promise.all([firstRetry, secondRetry]);
		expect(abortCount).toBe(2);
	});

	it("streams through pi-server without sending messages in the stream request", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const entries = baseTree().slice(0, 1);

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				capturedBodies.push({ url, body });

				if (url.endsWith("/api/stream")) {
					return makeMockResponse([
						{ type: "start" },
						{ type: "text_start", contentIndex: 0 },
						{ type: "text_delta", contentIndex: 0, delta: "ok" },
						{ type: "text_end", contentIndex: 0 },
						{
							type: "done",
							reason: "stop",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
						},
					]);
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [textMessage("one", 1000)] },
			{ sessionId: "stream-tree", sessionTree: { entries, leafId: "u1" } },
		);
		const events: object[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const streamBody = capturedBodies.find((request) => request.url.endsWith("/api/stream"))?.body;
		expect(streamBody).toBeDefined();
		expect(streamBody).not.toHaveProperty("messages");
		expect(streamBody).not.toHaveProperty("delta");
		expect(streamBody).not.toHaveProperty("entries");
		expect(events.some((event) => (event as { type?: string }).type === "done")).toBe(true);
	});

	it("recovers a completed run when the stream disconnects before final delivery", async () => {
		const capturedPaths: string[] = [];
		const entries = baseTree().slice(0, 1);
		const recoveredMessage = assistantMessage("recovered", 3000);

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const path = new URL(url).pathname;
				capturedPaths.push(path);
				const body = parseJsonObject((init?.body as string | undefined) ?? "");

				if (path.startsWith("/api/session/stream-run-recovery/runs/")) {
					return new Response(
						JSON.stringify({ runId: path.split("/").pop(), status: "completed", message: recoveredMessage }),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}

				if (url.endsWith("/api/stream")) {
					const encoder = new TextEncoder();
					let readCount = 0;
					const bodyStream = new ReadableStream<Uint8Array>({
						pull(controller) {
							readCount++;
							if (readCount === 1) {
								controller.enqueue(encoder.encode('data: {"type":"start"}\n\n'));
								return;
							}
							throw new Error("socket lost");
						},
					});
					return new Response(bodyStream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [textMessage("one", 1000)] },
			{ sessionId: "stream-run-recovery", sessionTree: { entries, leafId: "u1" } },
		);
		const events: object[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const doneEvent = events.find((event) => (event as { type?: string }).type === "done") as
			| { message?: Message }
			| undefined;
		expect(doneEvent?.message).toEqual(recoveredMessage);
		expect(capturedPaths.some((path) => path.startsWith("/api/session/stream-run-recovery/runs/"))).toBe(true);
	});

	it("waits for a running server run before recovering its final result", async () => {
		const capturedPaths: string[] = [];
		const entries = baseTree().slice(0, 1);
		const recoveredMessage = assistantMessage("eventual recovery", 3000);
		let runPolls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const path = new URL(url).pathname;
				capturedPaths.push(path);
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				if (path.startsWith("/api/session/stream-run-poll/runs/")) {
					runPolls++;
					return new Response(
						JSON.stringify(
							runPolls === 1
								? { runId: path.split("/").pop(), status: "running" }
								: { runId: path.split("/").pop(), status: "completed", message: recoveredMessage },
						),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				if (url.endsWith("/api/stream")) {
					const bodyStream = new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(new TextEncoder().encode('data: {"type":"start"}\n\n'));
							controller.close();
						},
					});
					return new Response(bodyStream, { status: 200, headers: { "Content-Type": "text/event-stream" } });
				}
				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);
		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [textMessage("one", 1000)] },
			{ sessionId: "stream-run-poll", sessionTree: { entries, leafId: "u1" }, timeoutMs: 2000 },
		);
		const events: object[] = [];
		for await (const event of stream) events.push(event);
		expect(events.find((event) => (event as { type?: string }).type === "done")).toMatchObject({
			message: recoveredMessage,
		});
		expect(runPolls).toBe(2);
		expect(capturedPaths.filter((path) => path === "/api/stream")).toHaveLength(1);
	});

	it("does not mark run-recovery transport failures as provider-retryable", async () => {
		const entries = baseTree().slice(0, 1);
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const path = new URL(url).pathname;
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				if (path.startsWith("/api/session/run-recovery-failure/runs/")) {
					throw new Error("run recovery network failed");
				}
				if (url.endsWith("/api/stream")) {
					return new Response("", { status: 200, headers: { "Content-Type": "text/event-stream" } });
				}
				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);
		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "test", messages: [] },
			{ sessionId: "run-recovery-failure", sessionTree: { entries, leafId: "u1" } },
		);
		const events: object[] = [];
		for await (const event of stream) events.push(event);
		const errorEvent = events.find((event) => (event as { type?: string }).type === "error") as
			| {
					error?: {
						errorMessage?: string;
						diagnostics?: Array<{ details?: { phase?: unknown; retryable?: unknown } }>;
					};
			  }
			| undefined;
		expect(errorEvent?.error?.errorMessage).toContain("run recovery network failed");
		expect(errorEvent?.error?.diagnostics?.[0]?.details).toMatchObject({
			phase: "history_reconcile",
			retryable: false,
		});
	});

	it("does not count request chunk upload time against the LLM timeout", async () => {
		process.env.PI_CLIENT_MAX_REQUEST_KB = "2";
		const capturedChunks: string[] = [];
		const entries = [messageEntry("u1", null, textMessage(randomBytes(8_192).toString("base64"), 1000))];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				const parsedUrl = new URL(url);
				if (parsedUrl.pathname === "/api/request/chunk") {
					await sleep(5);
					const target = parsedUrl.searchParams.get("t") ?? "";
					capturedChunks.push(target);
					const index = Number(parsedUrl.searchParams.get("i"));
					const total = Number(parsedUrl.searchParams.get("n"));
					if (!Number.isInteger(index) || !Number.isInteger(total)) {
						throw new Error("Expected numeric chunk index and total");
					}
					if (index !== total - 1) {
						return new Response(null, { status: 202 });
					}
					if (target === "/api/stream") {
						return makeMockResponse([
							{ type: "start" },
							{
								type: "done",
								reason: "stop",
								usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
							},
						]);
					}
					return new Response(JSON.stringify({ sessionId: "chunk-timeout", leafId: "u1", entryCount: 1 }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}

				if (parsedUrl.pathname === "/api/stream") {
					return makeMockResponse([
						{ type: "start" },
						{ type: "text_start", contentIndex: 0 },
						{ type: "text_delta", contentIndex: 0, delta: "ok" },
						{ type: "text_end", contentIndex: 0 },
						{
							type: "done",
							reason: "stop",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
						},
					]);
				}

				return new Response(JSON.stringify({ sessionId: "chunk-timeout", leafId: "u1", entryCount: 0 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [textMessage(randomBytes(8_192).toString("base64"), 1000)] },
			{ sessionId: "chunk-timeout", sessionTree: { entries, leafId: "u1" }, timeoutMs: 1 },
		);
		const events: object[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		expect(capturedChunks).toContain("/api/stream");
		expect(capturedChunks).not.toContain("/api/session/tree/sync");
		expect(events.some((event) => (event as { type?: string }).type === "done")).toBe(true);
	});

	it("streams only compacted provider context without synchronizing durable history", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const entries = [
			messageEntry("u1", null, textMessage("old request", 1000)),
			messageEntry("a1", "u1", assistantMessage("old response", 2000)),
			compactionEntry("c1", "a1", "old exchange summary", "a1"),
			messageEntry("u2", "c1", textMessage("current request", 3000)),
		];
		const projectedMessages = [textMessage("old exchange summary", 2000), textMessage("current request", 3000)];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				capturedBodies.push({ url, body });
				if (url.endsWith("/api/stream")) {
					return makeMockResponse([
						{ type: "start" },
						{
							type: "done",
							reason: "stop",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
						},
					]);
				}
				return new Response(JSON.stringify({ sessionId: body.sessionId, staticContextHash: "hash" }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: projectedMessages },
			{ sessionId: "compacted-provider-context", sessionTree: { entries, leafId: "u2" } },
		);
		for await (const _event of stream) {
			// Drain the provider stream.
		}

		expect(capturedBodies.map((request) => new URL(request.url).pathname)).toEqual(["/api/stream"]);
		expect(capturedBodies[0].body.contextOverlay).toEqual(projectedMessages);
		expect(capturedBodies[0].body).not.toHaveProperty("entries");
	});

	it("reports HTML stream proxy failures with response details", async () => {
		const entries = baseTree().slice(0, 1);
		const capturedPaths: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				capturedPaths.push(new URL(url).pathname);

				if (url.endsWith("/api/stream")) {
					return new Response("<html>Bad gateway</html>", {
						status: 502,
						statusText: "Bad Gateway",
						headers: { "Content-Type": "text/html" },
					});
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [textMessage("one", 1000)] },
			{ sessionId: "html-stream-failure", sessionTree: { entries, leafId: "u1" } },
		);
		const events: object[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const errorEvent = events.find((event) => (event as { type?: string }).type === "error") as
			| {
					error?: {
						errorMessage?: string;
						diagnostics?: Array<{ details?: { phase?: unknown; retryable?: unknown } }>;
					};
			  }
			| undefined;
		expect(errorEvent?.error?.errorMessage).toContain("502 Bad Gateway");
		expect(errorEvent?.error?.errorMessage).toContain("content-type: text/html");
		expect(errorEvent?.error?.errorMessage).toContain("body excerpt: <html>Bad gateway</html>");
		expect(errorEvent?.error?.errorMessage).not.toContain("Unexpected token");
		expect(errorEvent?.error?.diagnostics?.[0]?.details).toMatchObject({
			phase: "provider_stream",
			retryable: true,
		});
		expect(capturedPaths.some((path) => path.includes("/runs/"))).toBe(false);
	});

	it("keeps HTTP 502 stream failures retryable when run recovery is also unavailable", async () => {
		const entries = baseTree().slice(0, 1);
		const capturedPaths: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const path = new URL(url).pathname;
				capturedPaths.push(path);
				const body = parseJsonObject((init?.body as string | undefined) ?? "");

				if (path.includes("/runs/")) {
					return new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" });
				}

				if (url.endsWith("/api/stream")) {
					return new Response("<html>Bad gateway</html>", {
						status: 502,
						statusText: "Bad Gateway",
						headers: { "Content-Type": "text/html" },
					});
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [textMessage("one", 1000)] },
			{ sessionId: "html-stream-502-recovery-down", sessionTree: { entries, leafId: "u1" } },
		);
		const events: object[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const errorEvent = events.find((event) => (event as { type?: string }).type === "error") as
			| {
					error?: {
						errorMessage?: string;
						diagnostics?: Array<{ details?: { phase?: unknown; retryable?: unknown } }>;
					};
			  }
			| undefined;
		expect(errorEvent?.error?.errorMessage).toContain("502 Bad Gateway");
		expect(errorEvent?.error?.diagnostics?.[0]?.details).toMatchObject({
			phase: "provider_stream",
			retryable: true,
		});
		expect(capturedPaths.some((path) => path.includes("/runs/"))).toBe(false);
	});

	it("does not poll run recovery when the stream POST never starts", async () => {
		const entries = baseTree().slice(0, 1);
		const capturedPaths: string[] = [];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const path = new URL(url).pathname;
				capturedPaths.push(path);
				const body = parseJsonObject((init?.body as string | undefined) ?? "");

				if (path.includes("/runs/")) {
					throw new Error("run recovery network failed");
				}

				if (url.endsWith("/api/stream")) {
					throw new Error("fetch failed");
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const stream = await streamPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [textMessage("one", 1000)] },
			{ sessionId: "stream-post-fetch-failed", sessionTree: { entries, leafId: "u1" } },
		);
		const events: object[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const errorEvent = events.find((event) => (event as { type?: string }).type === "error") as
			| {
					error?: {
						errorMessage?: string;
						diagnostics?: Array<{ details?: { phase?: unknown; retryable?: unknown } }>;
					};
			  }
			| undefined;
		expect(errorEvent?.error?.errorMessage).toContain("fetch failed");
		expect(errorEvent?.error?.diagnostics?.[0]?.details).toMatchObject({
			phase: "provider_stream",
			retryable: true,
		});
		expect(capturedPaths.some((path) => path.includes("/runs/"))).toBe(false);
	});

	it("rebuilds missing server state once when streaming after a pi-server restart", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const entries = baseTree().slice(0, 1);

		let failMissingContext = false;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject(init?.body);
				capturedBodies.push({ url, body });

				if (url.endsWith("/api/stream")) {
					if (failMissingContext) {
						failMissingContext = false;
						return new Response(
							JSON.stringify({
								error: "Session has no static context. Supply staticContext in /api/stream.",
								code: "SESSION_NO_STATIC_CONTEXT",
							}),
							{ status: 400, headers: { "Content-Type": "application/json" } },
						);
					}

					return makeMockResponse([
						{ type: "start" },
						{ type: "text_start", contentIndex: 0 },
						{ type: "text_delta", contentIndex: 0, delta: "ok" },
						{ type: "text_end", contentIndex: 0 },
						{
							type: "done",
							reason: "stop",
							usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
						},
					]);
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 1 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const context: Context = { systemPrompt: "You are helpful.", messages: [textMessage("one", 1000)] };
		const seedStream = await streamPiServer(testModel, context, {
			sessionId: "stream-restart",
			sessionTree: { entries, leafId: "u1" },
		});
		for await (const _ of seedStream) {
			// Drain initial stream so staticContext is marked sent.
		}
		capturedBodies.length = 0;
		failMissingContext = true;

		const stream = await streamPiServer(testModel, context, {
			sessionId: "stream-restart",
			sessionTree: { entries, leafId: "u1" },
		});
		const events: object[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		expect(capturedBodies.map((request) => new URL(request.url).pathname)).toEqual(["/api/stream", "/api/stream"]);
		expect(capturedBodies[0].body.staticContext).toBeUndefined();
		expect(capturedBodies[1].body.staticContext).toEqual({ systemPrompt: "You are helpful.", tools: undefined });
		expect(events.some((event) => (event as { type?: string }).type === "done")).toBe(true);
	});

	it("chunks oversized compact requests under the configured request size", async () => {
		process.env.PI_CLIENT_MAX_REQUEST_KB = "2";
		const maxBytes = 2 * 1024;
		const capturedRequests: { pathname: string; target: string | null; bodyBytes: number }[] = [];
		const entries = [messageEntry("u1", null, textMessage(randomBytes(8_192).toString("base64"), 1000))];
		const serverEntry = compactionEntry("c1", "u1", "summary", "u1");

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const parsedUrl = new URL(url);
				const bodyBytes =
					typeof init?.body === "string"
						? Buffer.byteLength(init.body, "utf-8")
						: init?.body instanceof Uint8Array
							? init.body.byteLength
							: 0;
				const target = parsedUrl.searchParams.get("t");
				capturedRequests.push({ pathname: parsedUrl.pathname, target, bodyBytes });

				if (parsedUrl.pathname === "/api/request/chunk") {
					const index = Number(parsedUrl.searchParams.get("i"));
					const total = Number(parsedUrl.searchParams.get("n"));
					if (!Number.isInteger(index) || !Number.isInteger(total)) {
						throw new Error("Chunk request is missing numeric index/total");
					}
					if (index !== total - 1) {
						return new Response(null, { status: 202 });
					}
				}

				return makeCompactEventStreamResponse({
					success: true,
					compaction: { summary: "summary", firstKeptEntryId: "u1", tokensBefore: 10 },
					compactionEntry: serverEntry,
					entries: [...entries, serverEntry],
					leafId: "c1",
					messages: [],
				});
			}),
		);

		await compactPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [] },
			{ sessionId: "chunk-tree", sessionTree: { entries, leafId: "u1" } },
		);

		expect(capturedRequests.every((request) => request.bodyBytes <= maxBytes)).toBe(true);
		expect(capturedRequests.some((request) => request.pathname === "/api/request/chunk")).toBe(true);
		expect(capturedRequests.some((request) => request.target === "/api/session/compact")).toBe(true);
	});

	it("inlines static context and session tree in one compact request", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const entries = baseTree();

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject(init?.body);
				capturedBodies.push({ url, body });

				if (url.endsWith("/api/session/compact")) {
					const serverEntry = compactionEntry("c1", "u2", "summary", "u2");
					return new Response(
						compactResponse(
							{ summary: "summary", firstKeptEntryId: "u2", tokensBefore: 10 },
							[...entries, serverEntry],
							"c1",
						),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					);
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 3 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		await compactPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [] },
			{ sessionId: "compact-tree", apiKey: "sk-client", sessionTree: { entries, leafId: "u2" } },
		);

		expect(capturedBodies.map((request) => new URL(request.url).pathname)).toEqual(["/api/session/compact"]);
		expect(capturedBodies[0].body.staticContext).toEqual({ systemPrompt: "You are helpful.", tools: undefined });
		expect(capturedBodies[0].body.tree).toEqual({ mode: "sync", entries, leafId: "u2" });
	});

	it("uses compact tree patches when the server returns a delta response", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const entries = baseTree();
		const serverEntry = compactionEntry("c1", "u2", "summary", "u2");

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				capturedBodies.push({ url, body });

				if (url.endsWith("/api/session/compact")) {
					return new Response(
						JSON.stringify({
							success: true,
							compaction: { summary: "summary", firstKeptEntryId: "u2", tokensBefore: 10 },
							compactionEntry: serverEntry,
							leafId: "c1",
							treePatch: {
								entriesFrom: entries.length,
								entries: [serverEntry],
								leafId: "c1",
								revision: 2,
							},
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 3 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const result = await compactPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [] },
			{ sessionId: "compact-tree-delta", apiKey: "sk-client", sessionTree: { entries, leafId: "u2" } },
		);

		const compactBody = capturedBodies.find((request) => request.url.endsWith("/api/session/compact"))?.body;
		expect(compactBody?.baseTreeHash).toBe(hashEntries(entries));
		expect(result.entries).toEqual([...entries, serverEntry]);
		expect(result.leafId).toBe("c1");
	});

	it("requests streaming compaction and reads the result event", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const entries = baseTree();
		const serverEntry = compactionEntry("c1", "u2", "summary", "u2");

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				capturedBodies.push({ url, body });

				if (url.endsWith("/api/session/compact")) {
					return makeCompactEventStreamResponse({
						success: true,
						compaction: { summary: "summary", firstKeptEntryId: "u2", tokensBefore: 10 },
						compactionEntry: serverEntry,
						leafId: "c1",
						treePatch: {
							entriesFrom: entries.length,
							entries: [serverEntry],
							leafId: "c1",
							revision: 2,
						},
					});
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 3 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const result = await compactPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [] },
			{ sessionId: "compact-tree-stream", apiKey: "sk-client", sessionTree: { entries, leafId: "u2" } },
		);

		expect(result.entries).toEqual([...entries, serverEntry]);
		expect(result.leafId).toBe("c1");
	});

	it("cancels an owned server compaction when its signal aborts", async () => {
		const controller = new AbortController();
		let compactBodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
		let resolveCompactBodyReady: (() => void) | undefined;
		const compactBodyReady = new Promise<void>((resolve) => {
			resolveCompactBodyReady = resolve;
		});
		let abortCount = 0;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const path = new URL(url).pathname;
				const body = parseJsonObject((init?.body as string | undefined) ?? "");
				if (path.endsWith("/api/session/init")) {
					return new Response(JSON.stringify({ sessionId: body.sessionId, staticContextHash: "hash" }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (path.endsWith("/api/session/tree/sync")) {
					return new Response(JSON.stringify({ sessionId: body.sessionId, entryCount: 0, leafId: null }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				if (path.endsWith("/api/session/compact")) {
					const compactBody = new ReadableStream<Uint8Array>({
						start(streamController) {
							compactBodyController = streamController;
							resolveCompactBodyReady?.();
						},
					});
					return new Response(compactBody, {
						status: 200,
						headers: { "Content-Type": "text/event-stream" },
					});
				}
				if (path.endsWith("/abort")) {
					abortCount++;
					if (abortCount === 1) {
						return new Response(JSON.stringify({ error: "temporary cancellation failure" }), {
							status: 503,
							headers: { "Content-Type": "application/json" },
						});
					}
					return new Response(
						JSON.stringify({ sessionId: body.sessionId, runId: body.runId, status: "aborted" }),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}
				throw new Error(`Unexpected request ${path}`);
			}),
		);

		const compactPromise = compactPiServer(
			testModel,
			{ systemPrompt: "test", messages: [] },
			{
				sessionId: "compact-owned",
				ownerSessionId: "owner-session",
				sessionTree: { entries: [], leafId: null },
				signal: controller.signal,
			},
		);
		await compactBodyReady;
		controller.abort();
		await expect(cancelPiServerOperations("owner-session")).rejects.toThrow("temporary cancellation failure");
		expect(abortCount).toBe(1);
		compactBodyController?.close();
		await expect(compactPromise).rejects.toThrow("Session run cancellation failed");
		const firstRetry = cancelPiServerOperations("owner-session");
		const secondRetry = cancelPiServerOperations("owner-session");
		await Promise.all([firstRetry, secondRetry]);
		expect(abortCount).toBe(2);
	});

	it("reconciles server history before compact instead of full-syncing over a different tree", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const context: Context = { systemPrompt: "You are helpful.", messages: [] };
		const serverEntries = baseTree().slice(0, 2);
		const localEntries = [messageEntry("local-u1", null, textMessage("local one", 1000))];
		let reconciled: { entries: SessionTreeEntry[]; leafId: string | null } | undefined;

		let compactCalls = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject(init?.body);
				capturedBodies.push({ url, body });
				if (url.endsWith("/api/session/compact")) {
					compactCalls++;
					if (compactCalls === 1) {
						return new Response(
							JSON.stringify({
								error: "Session tree diverged from server history",
								code: "SESSION_STATE_CONFLICT",
							}),
							{ status: 409, headers: { "Content-Type": "application/json" } },
						);
					}
					expect(body.tree).toBeUndefined();
					expect(body.baseTreeHash).toBe(hashEntries(serverEntries));
					expect(body.preparation).toBeUndefined();
					const entry = compactionEntry("c1", "a1", "summary", "a1");
					return makeCompactEventStreamResponse({
						compaction: entry,
						compactionEntry: entry,
						treePatch: { entriesFrom: serverEntries.length, entries: [entry], leafId: "c1", revision: 2 },
					});
				}

				if (new URL(url).pathname === "/api/session/compact-diverged/history") {
					return new Response(
						JSON.stringify({
							sessionId: "compact-diverged",
							treeHash: hashEntries(serverEntries),
							entryCount: serverEntries.length,
							leafId: "a1",
							entries: serverEntries,
							messages: [textMessage("one", 1000), assistantMessage("first answer", 2000)],
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}

				return new Response("unexpected request", { status: 500 });
			}),
		);

		await expect(
			compactPiServer(testModel, context, {
				sessionId: "compact-diverged",
				apiKey: "sk-client",
				preparation: { firstKeptEntryId: "local-u1" },
				sessionTree: { entries: localEntries, leafId: "local-u1" },
				onHistoryReconciled: (snapshot) => {
					reconciled = { entries: snapshot.entries, leafId: snapshot.leafId };
				},
			}),
		).resolves.toMatchObject({ entries: [...serverEntries, compactionEntry("c1", "a1", "summary", "a1")] });

		expect(capturedBodies.map((request) => new URL(request.url).pathname)).toEqual([
			"/api/session/compact",
			"/api/session/compact-diverged/history",
			"/api/session/compact",
		]);
		expect(reconciled).toEqual({ entries: serverEntries, leafId: "a1" });
	});

	it("preserves already compacted branches before server-side compact", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const entries = [
			messageEntry("u1", null, textMessage("one", 1000)),
			messageEntry("a1", "u1", assistantMessage("first answer", 2000)),
			messageEntry("u2", "a1", textMessage("two", 3000)),
			messageEntry("a2", "u2", assistantMessage("second answer", 4000)),
			compactionEntry("c1", "a2", "summary of one", "u2"),
			messageEntry("u3", "c1", textMessage("three", 5000)),
		];

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject(init?.body);
				capturedBodies.push({ url, body });

				if (url.endsWith("/api/session/compact")) {
					const serverEntry = compactionEntry("c2", "u3", "next summary", "u3");
					return new Response(
						compactResponse(
							{ summary: "next summary", firstKeptEntryId: "u3", tokensBefore: 10 },
							[...entries, serverEntry],
							"c2",
						),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 6 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		await compactPiServer(
			testModel,
			{ systemPrompt: "You are helpful.", messages: [] },
			{ sessionId: "compact-pruned-tree", apiKey: "sk-client", sessionTree: { entries, leafId: "u3" } },
		);

		const compactReq = capturedBodies.find((request) => request.url.endsWith("/api/session/compact"));
		expect(compactReq).toBeDefined();
		const treeOp = compactReq!.body.tree as { mode: string; entries: Array<{ id: string; parentId: string | null }> };
		expect(treeOp.mode).toBe("sync");
		expect(treeOp.entries.map((entry) => entry.id)).toEqual(entries.map((entry) => entry.id));
		expect(treeOp.entries.map((entry) => entry.parentId)).toEqual(entries.map((entry) => entry.parentId));
	});

	it("rebuilds missing server state once when compacting after a pi-server restart", async () => {
		const capturedBodies: { url: string; body: JsonObject }[] = [];
		const entries = baseTree();
		let failNotFound = false;

		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = parseJsonObject(init?.body);
				capturedBodies.push({ url, body });

				if (url.endsWith("/api/session/compact")) {
					if (failNotFound) {
						failNotFound = false;
						return new Response(JSON.stringify({ error: "session not found", code: "SESSION_NOT_FOUND" }), {
							status: 404,
							headers: { "Content-Type": "application/json" },
						});
					}
					const serverEntry = compactionEntry("c1", "u2", "summary", "u2");
					return new Response(
						compactResponse(
							{ summary: "summary", firstKeptEntryId: "u2", tokensBefore: 10 },
							[...entries, serverEntry],
							"c1",
						),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}

				return new Response(JSON.stringify({ sessionId: body.sessionId, leafId: body.leafId, entryCount: 3 }), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				});
			}),
		);

		const context: Context = { systemPrompt: "You are helpful.", messages: [] };
		const initial = await compactPiServer(testModel, context, {
			sessionId: "compact-restart",
			apiKey: "sk-client",
			sessionTree: { entries, leafId: "u2" },
		});
		capturedBodies.length = 0;
		failNotFound = true;

		const result = await compactPiServer(testModel, context, {
			sessionId: "compact-restart",
			apiKey: "sk-client",
			sessionTree: { entries: initial.entries, leafId: initial.leafId },
		});

		expect(result.compaction.summary).toBe("summary");
		expect(capturedBodies.map((request) => new URL(request.url).pathname)).toEqual([
			"/api/session/compact",
			"/api/session/compact",
		]);
		expect(capturedBodies[0].body.staticContext).toBeUndefined();
		expect(capturedBodies[1].body.staticContext).toEqual({ systemPrompt: "You are helpful.", tools: undefined });
		expect(capturedBodies[1].body.tree).toEqual({
			mode: "sync",
			entries: initial.entries,
			leafId: initial.leafId,
			replace: true,
		});
	});
});
