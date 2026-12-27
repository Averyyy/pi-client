import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getModel } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { decodePiServerBody } from "../src/core/pi-server-request.ts";
import { createAgentSession as createSdkAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "./model-runtime-test-utils.ts";
import { createHarness } from "./test-harness.ts";
import { createTestResourceLoader } from "./utilities.ts";

async function createAgentSession(options: Parameters<typeof createSdkAgentSession>[0] = {}) {
	return createSdkAgentSession({ autoSessionName: false, ...options });
}

async function createTestModelRuntime(provider: string) {
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(provider, async () => ({ type: "api_key", key: "test-key" }));
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	return getModelRuntime(modelRegistry);
}

function rawRequestBytes(rawBody?: RequestInit["body"] | null): Uint8Array {
	if (!rawBody) return new Uint8Array(0);
	if (typeof rawBody === "string") return Buffer.from(rawBody, "utf-8");
	if (ArrayBuffer.isView(rawBody)) {
		return new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
	}
	if (rawBody instanceof ArrayBuffer) return new Uint8Array(rawBody);
	return new Uint8Array(0);
}

function parseJsonObject(rawBody?: RequestInit["body"] | null): Record<string, unknown> {
	const bytes = rawRequestBytes(rawBody);
	if (bytes.byteLength === 0) return {};
	const text = decodePiServerBody(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
	const parsed = JSON.parse(text) as unknown;
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("Expected JSON object request body");
	}
	return parsed as Record<string, unknown>;
}

describe("AgentSession pi-server sync", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		delete process.env.PI_SERVER_MODE;
		delete process.env.PI_CLIENT_MAX_REQUEST_KB;
	});

	it("keeps explicit tree navigation local until the next provider request", async () => {
		const harness = await createHarness({ responses: ["answer one", "answer two"] });
		const capturedRequests: { url: string; body: Record<string, unknown> }[] = [];

		try {
			await harness.session.prompt("question one");
			await harness.agent.waitForIdle();
			await harness.session.prompt("question two");
			await harness.agent.waitForIdle();

			const userTwoEntry = harness.sessionManager
				.getEntries()
				.find(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "user" &&
						Array.isArray(entry.message.content) &&
						entry.message.content.some((content) => content.type === "text" && content.text === "question two"),
				);
			expect(userTwoEntry).toBeDefined();

			const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
				if (url.endsWith("/api/observer")) {
					return Response.json({ accepted: true, watching: false });
				}
				const body = parseJsonObject(init?.body);
				capturedRequests.push({ url, body });

				return new Response("Unexpected request", { status: 500 });
			});

			vi.stubGlobal("fetch", mockFetch);
			process.env.PI_SERVER_MODE = "true";

			const result = await harness.session.navigateTree(userTwoEntry!.id, { summarize: false });
			expect(result.editorText).toBe("question two");
			expect(capturedRequests).toEqual([]);
		} finally {
			harness.cleanup();
		}
	});

	it("streams projected context from an existing non-pi-client session without bootstrapping its tree", async () => {
		const tempDir = join(tmpdir(), `pi-existing-session-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const legacyUserId = sessionManager.appendMessage({ role: "user", content: "legacy question", timestamp: 1000 });
		const legacyAssistantId = sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "legacy answer" }],
			api: model!.api,
			provider: model!.provider,
			model: model!.id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2000,
		});
		const capturedRequests: { url: string; body: Record<string, unknown> }[] = [];

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);
					capturedRequests.push({ url, body });

					if (url.endsWith("/api/stream")) {
						return new Response(
							[
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
								'data: {"type":"start"}\n\n',
								'data: {"type":"text_start","contentIndex":0}\n\n',
								'data: {"type":"text_delta","contentIndex":0,"delta":"ok"}\n\n',
								'data: {"type":"text_end","contentIndex":0}\n\n',
								'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
							].join(""),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-existing",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				resourceLoader: createTestResourceLoader(),
			});
			try {
				await session.prompt("fresh question");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(legacyUserId).toBeTruthy();
			expect(legacyAssistantId).toBeTruthy();
			expect(capturedRequests.some((request) => request.url.includes("/api/session/tree/"))).toBe(false);
			const streamRequest = capturedRequests.find((request) => request.url.endsWith("/api/stream"));
			const context = streamRequest?.body.context as {
				base?: string;
				messages: Array<{ role: string; content: unknown }>;
			};
			// A resumed session references the prefix its previous turn sent and uploads the rest of the projection.
			expect(context.base).toEqual(expect.any(String));
			expect(context.messages.map((message) => message.role)).toEqual(["assistant", "system", "user"]);
			expect(
				context.messages.some(
					(message) =>
						Array.isArray(message.content) &&
						message.content.some((content) => content.type === "text" && content.text === "fresh question"),
				),
			).toBe(true);
			expect(streamRequest?.body).not.toHaveProperty("messages");
			expect(streamRequest?.body).not.toHaveProperty("entries");
			expect(streamRequest?.body).not.toHaveProperty("delta");
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("retries a retryable pi-server stream error without synchronizing the durable tree", async () => {
		const tempDir = join(tmpdir(), `pi-stream-error-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
		const capturedRequests: { url: string; body: Record<string, unknown> }[] = [];
		let streamCount = 0;

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);
					capturedRequests.push({ url, body });

					if (url.endsWith("/api/stream")) {
						streamCount++;
						if (streamCount === 2) {
							return new Response(
								[
									'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
									'data: {"type":"start"}\n\n',
									'data: {"type":"text_start","contentIndex":0}\n\n',
									'data: {"type":"text_delta","contentIndex":0,"delta":"recovered"}\n\n',
									'data: {"type":"text_end","contentIndex":0}\n\n',
									'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
								].join(""),
								{ status: 200, headers: { "Content-Type": "text/event-stream" } },
							);
						}
						return new Response(
							'data: {"type":"error","reason":"error","errorMessage":"connection lost","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0}}\n\n',
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-error",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				settingsManager,
				resourceLoader: createTestResourceLoader(),
			});
			const events: string[] = [];
			session.subscribe((event) => {
				if (event.type === "auto_retry_start") events.push(`start:${event.attempt}`);
				if (event.type === "auto_retry_end") events.push(`end:success=${event.success}`);
			});
			try {
				await session.prompt("will fail");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			const treeRequests = capturedRequests.filter((request) => request.url.includes("/api/session/tree/"));
			expect(treeRequests).toEqual([]);
			expect(streamCount).toBe(2);
			expect(events).toEqual(["start:1", "end:success=true"]);
			expect(session.state.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("does not retry a pi-server provider balance error", async () => {
		const tempDir = join(tmpdir(), `pi-stream-balance-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
		let streamCount = 0;

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);

					if (url.endsWith("/api/stream")) {
						streamCount++;
						return new Response(
							'data: {"type":"error","reason":"error","errorMessage":"401 Insufficient balance","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0}}\n\n',
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-balance",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				settingsManager,
				resourceLoader: createTestResourceLoader(),
			});
			const events: string[] = [];
			session.subscribe((event) => {
				if (event.type === "auto_retry_start") events.push(`start:${event.attempt}`);
			});
			try {
				await session.prompt("will fail for balance");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(streamCount).toBe(1);
			expect(events).toEqual([]);
			expect(session.state.messages.map((message) => message.role)).toEqual(["system", "user"]);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("retries from the last valid pi-server leaf after an HTTP 524 stream failure", async () => {
		const tempDir = join(tmpdir(), `pi-stream-524-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
		const capturedRequests: { url: string; body: Record<string, unknown> }[] = [];
		let streamCount = 0;

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);
					capturedRequests.push({ url, body });

					if (url.endsWith("/api/stream")) {
						streamCount++;
						if (streamCount === 1) {
							return new Response("Cloudflare timeout", { status: 524, statusText: "A timeout occurred" });
						}
						return new Response(
							[
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
								'data: {"type":"start"}\n\n',
								'data: {"type":"text_start","contentIndex":0}\n\n',
								'data: {"type":"text_delta","contentIndex":0,"delta":"recovered"}\n\n',
								'data: {"type":"text_end","contentIndex":0}\n\n',
								'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
							].join(""),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-524",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				settingsManager,
				resourceLoader: createTestResourceLoader(),
			});
			const events: string[] = [];
			session.subscribe((event) => {
				if (event.type === "auto_retry_start") events.push(`start:${event.attempt}`);
				if (event.type === "auto_retry_end") events.push(`end:success=${event.success}`);
			});
			try {
				await session.prompt("will 524");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(streamCount).toBe(2);
			expect(events).toEqual(["start:1", "end:success=true"]);
			const activeMessages = sessionManager.buildSessionContext().messages;
			expect(activeMessages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
			expect(
				activeMessages.some(
					(message) =>
						message.role === "assistant" &&
						message.stopReason === "error" &&
						message.errorMessage?.includes("524"),
				),
			).toBe(false);
			const errorEntries = sessionManager
				.getEntries()
				.filter(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.stopReason === "error" &&
						entry.message.errorMessage?.includes("524"),
				);
			expect(errorEntries).toHaveLength(1);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("retries a pi-server HTTP 502 stream failure even when run recovery is also 502", async () => {
		const tempDir = join(tmpdir(), `pi-stream-502-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
		const capturedRequests: { url: string; body: Record<string, unknown> }[] = [];
		let streamCount = 0;

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					const body = parseJsonObject((init?.body as string | undefined) ?? "");
					capturedRequests.push({ url, body });

					if (url.includes("/runs/")) {
						return new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" });
					}

					if (url.endsWith("/api/stream")) {
						streamCount++;
						if (streamCount === 1) {
							return new Response("<html>Bad gateway</html>", {
								status: 502,
								statusText: "Bad Gateway",
								headers: { "Content-Type": "text/html" },
							});
						}
						return new Response(
							[
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
								'data: {"type":"start"}\n\n',
								'data: {"type":"text_start","contentIndex":0}\n\n',
								'data: {"type":"text_delta","contentIndex":0,"delta":"recovered"}\n\n',
								'data: {"type":"text_end","contentIndex":0}\n\n',
								'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
							].join(""),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-502",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				settingsManager,
				resourceLoader: createTestResourceLoader(),
			});
			const events: string[] = [];
			session.subscribe((event) => {
				if (event.type === "auto_retry_start") events.push(`start:${event.attempt}`);
				if (event.type === "auto_retry_end") events.push(`end:success=${event.success}`);
			});
			try {
				await session.prompt("will 502");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(streamCount).toBe(2);
			expect(events).toEqual(["start:1", "end:success=true"]);
			expect(capturedRequests.some((request) => request.url.includes("/runs/"))).toBe(false);
			const activeMessages = sessionManager.buildSessionContext().messages;
			expect(activeMessages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
			expect(
				activeMessages.some(
					(message) =>
						message.role === "assistant" &&
						message.stopReason === "error" &&
						message.errorMessage?.includes("502"),
				),
			).toBe(false);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("continues from the last valid leaf when an existing session ends on an assistant failure", async () => {
		const tempDir = join(
			tmpdir(),
			`pi-existing-failure-session-${Date.now()}-${Math.random().toString(36).slice(2)}`,
		);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		sessionManager.appendMessage({ role: "user", content: "old question", timestamp: 1000 });
		const oldErrorId = sessionManager.appendMessage({
			role: "assistant",
			content: [],
			api: model!.api,
			provider: model!.provider,
			model: model!.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "previous 524",
			timestamp: 2000,
		});
		const capturedRequests: { url: string; body: Record<string, unknown> }[] = [];

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);
					capturedRequests.push({ url, body });

					if (url.endsWith("/api/stream")) {
						return new Response(
							[
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
								'data: {"type":"start"}\n\n',
								'data: {"type":"text_start","contentIndex":0}\n\n',
								'data: {"type":"text_delta","contentIndex":0,"delta":"ok"}\n\n',
								'data: {"type":"text_end","contentIndex":0}\n\n',
								'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
							].join(""),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-existing-failure",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				resourceLoader: createTestResourceLoader(),
			});
			try {
				await session.prompt("continue from old failure");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(oldErrorId).toBeTruthy();
			expect(capturedRequests.some((request) => request.url.includes("/api/session/tree/"))).toBe(false);
			const streamRequest = capturedRequests.find((request) => request.url.endsWith("/api/stream"));
			const context = streamRequest?.body.context as {
				base?: string;
				messages: Array<{ role: string; stopReason?: string; errorMessage?: string }>;
			};
			expect(context.base).toBeUndefined();
			expect(
				context.messages.some(
					(message) => message.stopReason === "error" && message.errorMessage === "previous 524",
				),
			).toBe(false);
			const activeMessages = sessionManager.buildSessionContext().messages;
			expect(activeMessages.map((message) => message.role)).toEqual(["user", "system", "user", "assistant"]);
			expect(
				activeMessages.some(
					(message) =>
						message.role === "assistant" &&
						message.stopReason === "error" &&
						message.errorMessage === "previous 524",
				),
			).toBe(false);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("chunks projected provider context for a long session without uploading its tree", async () => {
		const tempDir = join(tmpdir(), `pi-long-legacy-session-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		for (let index = 0; index < 30; index++) {
			sessionManager.appendMessage({
				role: "user",
				content: `legacy question ${index} ${randomBytes(200).toString("base64")}`,
				timestamp: 1000 + index * 2,
			});
			sessionManager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: `legacy answer ${index} ${randomBytes(200).toString("base64")}` }],
				api: model!.api,
				provider: model!.provider,
				model: model!.id,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: 1001 + index * 2,
			});
		}

		const maxBytes = 2 * 1024;
		const capturedRequests: { url: string; path: string; target?: string; bodyBytes: number }[] = [];
		const chunksByRequest = new Map<string, { chunks: Array<Uint8Array | undefined>; received: number }>();

		try {
			process.env.PI_SERVER_MODE = "true";
			process.env.PI_CLIENT_MAX_REQUEST_KB = "2";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					const parsedUrl = new URL(url);
					const path = parsedUrl.pathname;
					if (path === "/api/observer") {
						return Response.json({ accepted: true, watching: false });
					}
					const rawBytes = rawRequestBytes(init?.body);

					if (path === "/api/request/chunk") {
						const requestId = parsedUrl.searchParams.get("id");
						const target = parsedUrl.searchParams.get("t");
						const index = Number(parsedUrl.searchParams.get("i"));
						const total = Number(parsedUrl.searchParams.get("n"));
						if (!requestId || !target || !Number.isInteger(index) || !Number.isInteger(total) || total <= 0) {
							throw new Error("Expected chunk query parameters");
						}
						capturedRequests.push({ url, path, target, bodyBytes: rawBytes.byteLength });
						let state = chunksByRequest.get(requestId);
						if (!state) {
							state = { chunks: Array.from({ length: total }), received: 0 };
							chunksByRequest.set(requestId, state);
						}
						if (!state.chunks[index]) {
							state.chunks[index] = rawBytes;
							state.received++;
						}
						if (state.received < total) {
							return new Response(null, { status: 202 });
						}
						chunksByRequest.delete(requestId);
						parseJsonObject(Buffer.concat(state.chunks.map((chunk) => Buffer.from(chunk!))));
						if (target === "/api/stream") {
							return new Response(
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n' +
									'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
								{ status: 200, headers: { "Content-Type": "text/event-stream" } },
							);
						}
						return new Response(JSON.stringify({ ok: true }), {
							status: 200,
							headers: { "Content-Type": "application/json" },
						});
					}

					const body = parseJsonObject(init?.body);
					capturedRequests.push({ url, path, bodyBytes: rawBytes.byteLength });

					if (path === "/api/stream") {
						return new Response(
							[
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
								'data: {"type":"start"}\n\n',
								'data: {"type":"text_start","contentIndex":0}\n\n',
								'data: {"type":"text_delta","contentIndex":0,"delta":"ok"}\n\n',
								'data: {"type":"text_end","contentIndex":0}\n\n',
								'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
							].join(""),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-long-legacy",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				resourceLoader: createTestResourceLoader(),
			});
			try {
				await session.prompt("fresh question");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(capturedRequests.every((request) => request.bodyBytes <= maxBytes)).toBe(true);
			const chunkTargets = capturedRequests
				.filter((request) => request.path === "/api/request/chunk")
				.map((request) => request.target);
			expect(chunkTargets).toContain("/api/stream");
			expect(chunkTargets.some((target) => target?.startsWith("/api/session/tree/"))).toBe(false);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("does not retry or resync after aborting a pi-server stream", async () => {
		const tempDir = join(tmpdir(), `pi-stream-abort-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const capturedRequests: { url: string; body: Record<string, unknown> }[] = [];
		let streamRequestStarted = () => {};
		const streamRequestPromise = new Promise<void>((resolve) => {
			streamRequestStarted = resolve;
		});

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);
					capturedRequests.push({ url, body });

					if (url.endsWith("/api/stream")) {
						streamRequestStarted();
						const signal = init?.signal;
						return await new Promise<Response>((_resolve, reject) => {
							if (signal?.aborted) {
								reject(new Error("Request aborted by test"));
								return;
							}
							signal?.addEventListener("abort", () => reject(new Error("Request aborted by test")), {
								once: true,
							});
						});
					}
					if (url.endsWith("/abort")) {
						return new Response(
							JSON.stringify({ sessionId: body.sessionId, runId: body.runId, status: "aborted" }),
							{ status: 200, headers: { "Content-Type": "application/json" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-abort",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				resourceLoader: createTestResourceLoader(),
			});
			const events: Array<{ type: string; willRetry?: boolean }> = [];
			session.subscribe((event) => {
				if (event.type === "agent_end") {
					events.push({ type: event.type, willRetry: event.willRetry });
				} else if (event.type === "auto_retry_start") {
					events.push({ type: event.type });
				}
			});
			try {
				const promptPromise = session.prompt("abort me");
				await streamRequestPromise;
				await session.abort();
				await promptPromise;
			} finally {
				session.dispose();
			}

			const treeRequests = capturedRequests.filter((request) => request.url.includes("/api/session/tree/"));
			expect(treeRequests).toEqual([]);
			expect(events).toEqual([{ type: "agent_end", willRetry: false }]);
			const leaf = sessionManager.getLeafEntry();
			expect(leaf?.type).toBe("message");
			expect(leaf?.type === "message" ? leaf.message.role : undefined).toBe("user");
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("passes the active abort signal to the pi-server provider stream", async () => {
		const tempDir = join(tmpdir(), `pi-post-stream-sync-signal-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const streamSignals: Array<AbortSignal | null> = [];

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);
					if (url.endsWith("/api/stream")) {
						streamSignals.push(init?.signal ?? null);
					}

					if (url.endsWith("/api/stream")) {
						return new Response(
							[
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
								'data: {"type":"start"}\n\n',
								'data: {"type":"text_start","contentIndex":0}\n\n',
								'data: {"type":"text_delta","contentIndex":0,"delta":"ok"}\n\n',
								'data: {"type":"text_end","contentIndex":0}\n\n',
								'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
							].join(""),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-post-stream",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				resourceLoader: createTestResourceLoader(),
			});
			try {
				await session.prompt("hello");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(streamSignals).toHaveLength(1);
			expect(streamSignals[0]).toBeInstanceOf(AbortSignal);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("does not perform a post-stream pi-server tree append", async () => {
		const tempDir = join(tmpdir(), `pi-post-stream-append-fail-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6");
		expect(model).toBeDefined();
		const modelRuntime = await createTestModelRuntime(model!.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.applyOverrides({ retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } });
		const capturedRequests: { url: string; body: Record<string, unknown> }[] = [];
		let streamCount = 0;

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);
					capturedRequests.push({ url, body });

					if (url.endsWith("/api/stream")) {
						streamCount++;
						return new Response(
							[
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
								'data: {"type":"start"}\n\n',
								'data: {"type":"text_start","contentIndex":0}\n\n',
								'data: {"type":"text_delta","contentIndex":0,"delta":"ok"}\n\n',
								'data: {"type":"text_end","contentIndex":0}\n\n',
								'data: {"type":"done","reason":"stop","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2}}\n\n',
							].join(""),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					if (url.endsWith("/api/session/tree/append")) {
						return new Response(JSON.stringify({ error: "CONNECT timeout" }), {
							status: 502,
							statusText: "Bad Gateway",
							headers: { "Content-Type": "application/json" },
						});
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-post-stream-append-fail",
							entryCount: Array.isArray(body.entries) ? body.entries.length : 0,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model: model!,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				settingsManager,
				resourceLoader: createTestResourceLoader(),
			});
			const events: Array<{ type: string; willRetry?: boolean }> = [];
			session.subscribe((event) => {
				if (event.type === "agent_end") {
					events.push({ type: event.type, willRetry: event.willRetry });
				} else if (event.type === "auto_retry_start" || event.type === "auto_retry_end") {
					events.push({ type: event.type });
				}
			});
			try {
				await session.prompt("post stream sync fails");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(streamCount).toBe(1);
			expect(events).toEqual([{ type: "agent_end", willRetry: false }]);
			expect(session.state.messages.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
			expect(capturedRequests.some((request) => request.url.includes("/api/session/tree/"))).toBe(false);
			const syncErrorEntries = sessionManager
				.getEntries()
				.filter(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.errorMessage?.includes("Session tree append failed"),
				);
			expect(syncErrorEntries).toHaveLength(0);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("compacts pi-server length overflow without keeping the length assistant on the active branch", async () => {
		const tempDir = join(tmpdir(), `pi-length-overflow-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const baseModel = getModel("anthropic", "claude-sonnet-4-6");
		expect(baseModel).toBeDefined();
		const model = { ...baseModel!, contextWindow: 100, maxTokens: 20 };
		const modelRuntime = await createTestModelRuntime(model.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const settingsManager = SettingsManager.create(cwd, agentDir);
		settingsManager.applyOverrides({ compaction: { enabled: true, reserveTokens: 20, keepRecentTokens: 1 } });
		let streamCount = 0;
		let serverEntries: Array<Record<string, unknown>> = [];
		let serverLeafId: string | null = null;

		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) {
						return Response.json({ accepted: true, watching: false });
					}
					const body = parseJsonObject(init?.body);

					if (url.endsWith("/api/stream")) {
						streamCount++;
						if (streamCount === 1) {
							return new Response(
								[
									'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
									'data: {"type":"start"}\n\n',
									'data: {"type":"text_start","contentIndex":0}\n\n',
									'data: {"type":"text_delta","contentIndex":0,"delta":"first ok"}\n\n',
									'data: {"type":"text_end","contentIndex":0}\n\n',
									'data: {"type":"done","reason":"stop","usage":{"input":10,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":11}}\n\n',
								].join(""),
								{ status: 200, headers: { "Content-Type": "text/event-stream" } },
							);
						}
						if (streamCount === 2) {
							return new Response(
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n' +
									'data: {"type":"done","reason":"length","usage":{"input":100,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":100}}\n\n',
								{ status: 200, headers: { "Content-Type": "text/event-stream" } },
							);
						}
						return new Response(
							[
								'event: cache_policy\ndata: {"cacheRetention":"short"}\n\n',
								'data: {"type":"start"}\n\n',
								'data: {"type":"text_start","contentIndex":0}\n\n',
								'data: {"type":"text_delta","contentIndex":0,"delta":"recovered"}\n\n',
								'data: {"type":"text_end","contentIndex":0}\n\n',
								'data: {"type":"done","reason":"stop","usage":{"input":20,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":21}}\n\n',
							].join(""),
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}

					if (url.endsWith("/api/session/compact")) {
						const treeOp = body.tree as
							| { mode?: string; entries?: Array<Record<string, unknown>>; leafId?: string | null }
							| undefined;
						if (treeOp?.mode === "sync") {
							serverEntries = [...(treeOp.entries ?? [])];
							serverLeafId = treeOp.leafId ?? null;
						} else if (treeOp?.mode === "append") {
							const existingIds = new Set(serverEntries.map((entry) => entry.id));
							for (const entry of treeOp.entries ?? []) {
								if (!existingIds.has(entry.id)) {
									serverEntries.push(entry);
									existingIds.add(entry.id);
								}
							}
							serverLeafId = treeOp.leafId ?? serverLeafId;
						} else if (treeOp?.mode === "switch") {
							serverLeafId = treeOp.leafId ?? null;
						}
						const compactionEntry = {
							type: "compaction",
							id: "server-compact-1",
							parentId: serverLeafId,
							timestamp: "2026-01-01T00:00:00.000Z",
							summary: "server summary",
							firstKeptEntryId: serverLeafId,
							tokensBefore: 100,
						};
						serverEntries = [...serverEntries, compactionEntry];
						serverLeafId = compactionEntry.id;
						return new Response(
							JSON.stringify({
								success: true,
								compaction: {
									summary: compactionEntry.summary,
									firstKeptEntryId: compactionEntry.firstKeptEntryId,
									tokensBefore: compactionEntry.tokensBefore,
								},
								compactionEntry,
								entries: serverEntries,
								leafId: serverLeafId,
								messages: [],
							}),
							{ status: 200, headers: { "Content-Type": "application/json" } },
						);
					}

					return new Response(
						JSON.stringify({
							sessionId: body.sessionId,
							leafId: body.leafId,
							staticContextHash: "hash-length",
							entryCount: serverEntries.length,
						}),
						{ status: 200, headers: { "Content-Type": "application/json" } },
					);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				settingsManager,
				resourceLoader: createTestResourceLoader(),
			});
			try {
				await session.prompt("first");
				await session.agent.waitForIdle();
				await session.prompt("overflow");
				await session.agent.waitForIdle();
			} finally {
				session.dispose();
			}

			expect(streamCount).toBe(3);
			const allLengthEntries = sessionManager
				.getEntries()
				.filter(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.stopReason === "length",
				);
			expect(allLengthEntries).toHaveLength(1);
			const activeLengthEntries = sessionManager
				.getBranch()
				.filter(
					(entry) =>
						entry.type === "message" &&
						entry.message.role === "assistant" &&
						entry.message.stopReason === "length",
				);
			expect(activeLengthEntries).toHaveLength(0);
			expect(
				sessionManager
					.buildSessionContext()
					.messages.some((message) => message.role === "assistant" && message.stopReason === "length"),
			).toBe(false);
			const lastMessage = session.messages.at(-1);
			expect(lastMessage?.role).toBe("assistant");
			expect(lastMessage?.role === "assistant" ? lastMessage.content : undefined).toEqual([
				{ type: "text", text: "recovered" },
			]);
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});

	it("omits local cache-warming usage entries and reconnects parent and leaf IDs in legacy compact trees", async () => {
		const tempDir = join(tmpdir(), `pi-usage-tree-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const cwd = join(tempDir, "project");
		const agentDir = join(tempDir, "agent");
		mkdirSync(cwd, { recursive: true });
		mkdirSync(agentDir, { recursive: true });
		const model = getModel("anthropic", "claude-sonnet-4-6")!;
		const modelRuntime = await createTestModelRuntime(model.provider);
		const sessionManager = SessionManager.inMemory(cwd);
		const settingsManager = SettingsManager.create(cwd, agentDir);

		const user1Id = sessionManager.appendMessage({ role: "user", content: "turn 1", timestamp: 1 });
		const assistant1Id = sessionManager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "reply 1" }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		});
		const usageMidId = sessionManager.appendUsage("cache_warm", model.provider, model.id, {
			input: 0,
			output: 1,
			cacheRead: 10,
			cacheWrite: 0,
			totalTokens: 11,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		}).id;
		const user2Id = sessionManager.appendMessage({ role: "user", content: "turn 2", timestamp: 3 });

		let capturedTree:
			| { entries?: Array<{ id: string; parentId: string | null; type: string }>; leafId?: string | null }
			| undefined;
		try {
			process.env.PI_SERVER_MODE = "true";
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					if (url.endsWith("/api/observer")) return Response.json({ accepted: true, watching: false });
					if (url.endsWith("/api/session/compact")) {
						const body = parseJsonObject(init?.body);
						capturedTree = body.tree as typeof capturedTree;
						const entries = capturedTree?.entries ?? [];
						const compactionEntry = {
							type: "compaction",
							id: "compact-usage-1",
							parentId: capturedTree?.leafId ?? null,
							timestamp: "2026-01-01T00:00:00.000Z",
							summary: "compacted cleanly",
							firstKeptEntryId: user2Id,
							tokensBefore: 100,
						};
						return new Response(
							`event: result\ndata: ${JSON.stringify({
								success: true,
								compaction: {
									summary: compactionEntry.summary,
									firstKeptEntryId: compactionEntry.firstKeptEntryId,
									tokensBefore: compactionEntry.tokensBefore,
								},
								compactionEntry,
								entries: [...entries, compactionEntry],
								leafId: compactionEntry.id,
								messages: [],
							})}\n\n`,
							{ status: 200, headers: { "Content-Type": "text/event-stream" } },
						);
					}
					throw new Error(`Unexpected request: ${url}`);
				}),
			);

			const { session } = await createAgentSession({
				cwd,
				agentDir,
				model,
				thinkingLevel: "off",
				modelRuntime,
				sessionManager,
				settingsManager,
				resourceLoader: createTestResourceLoader(),
			});
			const lastNonUsageLeafId = sessionManager.getLeafId();
			const usageLeafId = sessionManager.appendUsage("cache_warm", model.provider, model.id, {
				input: 0,
				output: 1,
				cacheRead: 12,
				cacheWrite: 0,
				totalTokens: 13,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			}).id;
			expect(sessionManager.getLeafId()).toBe(usageLeafId);
			try {
				await session.compact();
			} finally {
				session.dispose();
			}

			expect(capturedTree).toBeDefined();
			expect(capturedTree?.entries?.some((entry) => entry.type === "usage")).toBe(false);
			expect(capturedTree?.entries?.some((entry) => entry.id === usageMidId || entry.id === usageLeafId)).toBe(
				false,
			);
			expect(capturedTree?.leafId).toBe(lastNonUsageLeafId);
			const sentUser2 = capturedTree?.entries?.find((entry) => entry.id === user2Id);
			expect(sentUser2?.parentId).toBe(assistant1Id);
			expect(capturedTree?.entries?.find((entry) => entry.id === user1Id)).toBeDefined();
		} finally {
			if (existsSync(tempDir)) {
				rmSync(tempDir, { recursive: true, force: true });
			}
		}
	});
});
