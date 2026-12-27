import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type AssistantMessage,
	InMemoryCredentialStore,
	InMemoryModelsStore,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextStore } from "../../pi-server/src/context-store.ts";
import { createPiServer } from "../../pi-server/src/server.ts";
import { ENV_AGENT_DIR, VERSION } from "../src/config.ts";
import { ANTIGRAVITY_COMPACTION_CUSTOM_TYPE, getAntigravityOsUser } from "../src/core/antigravity-acp.ts";
import type { AntigravityToolDisplay } from "../src/core/antigravity-native-tools.ts";
import { type AntigravityClient, AntigravityRuntime } from "../src/core/antigravity-runtime.ts";
import { AntigravityWorkspace } from "../src/core/antigravity-workspace.ts";
import { createEventBus } from "../src/core/event-bus.ts";
import type { ReadonlyFooterDataProvider } from "../src/core/footer-data-provider.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { resetAllSessionTracking, streamPiServerAntigravity } from "../src/core/pi-server-client.ts";
import { closePiServerObserver } from "../src/core/pi-server-observer.ts";
import { decodePiServerBody } from "../src/core/pi-server-request.ts";
import { createAgentSession } from "../src/core/sdk.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import type { Skill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { VIRTUAL_MODEL_API } from "../src/core/virtual-models.ts";
import { createCodemodeExtension } from "../src/extensions/codemode/index.ts";
import { FooterComponent } from "../src/modes/interactive/components/footer.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createTestUiContext } from "./suite/harness.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.ts";

const providerId = "google-antigravity";
let cwd: string;
const servers: Server[] = [];

async function listen(server: Server): Promise<string> {
	servers.push(server);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP server address");
	return `http://127.0.0.1:${address.port}`;
}

function trace(): { method: string; params?: unknown; result?: unknown }[] {
	return readFileSync(join(cwd, "trace.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

function argvTrace(): string[][] {
	return readFileSync(join(cwd, "argv.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
}

/** Give the server's agy workspace the fixture CLI and return the requested session store. */
function serverStore(name: string): string {
	const workspace = join(cwd, "home", ".pi", "antigravity-workspace");
	mkdirSync(workspace, { recursive: true });
	copyFileSync(join(cwd, "acp"), join(workspace, "acp"));
	return join(cwd, name);
}

function signedIn(): void {
	writeFileSync(join(cwd, "signed-in"), "");
}

function createRuntime(credentials = new InMemoryCredentialStore(), modelsPath: string | null = null) {
	return ModelRuntime.create({ credentials, modelsPath, modelsStore: new InMemoryModelsStore() });
}

beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "pi-antigravity-acp-"));
	copyFileSync(new URL("./fixtures/antigravity-acp.cjs", import.meta.url), join(cwd, "acp"));
	vi.spyOn(process, "cwd").mockReturnValue(cwd);
	vi.stubEnv("PI_ANTIGRAVITY_CLI", process.execPath);
	vi.stubEnv("PI_ACP_FIXTURE_DIR", cwd);
	vi.stubEnv("PI_SERVER_MODE", "false");
	// agy's native rule and skill files go to its user's home; keep them out of the real one.
	vi.stubEnv("HOME", join(cwd, "home"));
	vi.stubEnv("USERPROFILE", join(cwd, "home"));
});

afterEach(async () => {
	for (const server of servers.splice(0).reverse()) {
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	rmSync(cwd, { recursive: true, force: true });
});

describe("Antigravity ACP", () => {
	it("loads models from an existing agy sign-in without touching Pi credentials", async () => {
		const old = { type: "oauth" as const, access: "old", refresh: "old", expires: 0 };
		const credentials = new InMemoryCredentialStore();
		await credentials.modify(providerId, async () => old);
		const network = vi.fn(() => {
			throw new Error("Unexpected Pi HTTP request");
		});
		vi.stubGlobal("fetch", network);
		const runtime = await createRuntime(credentials);
		expect(runtime.getModels(providerId)).toEqual([]);
		expect(await runtime.listCredentials()).toEqual([]);

		const notify = vi.fn();
		const prompt = vi.fn();
		const osUser = getAntigravityOsUser();
		await expect(runtime.login(providerId, "oauth", { notify, prompt })).rejects.toThrow(
			`Sign in to agy${osUser ? ` as ${osUser}` : ""} on the machine running Pi, then retry /login google-antigravity.`,
		);
		signedIn();
		expect(await runtime.login(providerId, "oauth", { notify, prompt })).toEqual({ type: "local", providerId });
		expect(notify).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
		expect(
			runtime.getModels(providerId).map(({ id, name, reasoning, thinkingLevelMap }) => ({
				id,
				name,
				reasoning,
				thinkingLevelMap,
			})),
		).toEqual([
			{
				id: "gemini-test",
				name: "Gemini Test",
				reasoning: true,
				thinkingLevelMap: {
					off: "off",
					minimal: null,
					low: null,
					medium: "medium",
					high: "high",
					xhigh: null,
					max: null,
				},
			},
			{
				id: "orchestrator-test",
				name: "Orchestrator (Argon)",
				reasoning: false,
				thinkingLevelMap: {
					off: null,
					minimal: null,
					low: null,
					medium: null,
					high: null,
					xhigh: null,
					max: null,
				},
			},
		]);
		const discoveryMethods = trace().map(({ method }) => method);
		expect(discoveryMethods).not.toContain("session/set_config_option");
		expect(discoveryMethods.slice(-3)).toEqual(["initialize", "session/new", "session/close"]);
		expect(await runtime.checkAuth(providerId)).toEqual({ type: "oauth", source: "local Antigravity CLI" });
		expect(await runtime.getAuth(providerId)).toBeUndefined();
		expect(await credentials.read(providerId)).toEqual(old);
		await runtime.logout(providerId);
		expect(runtime.getModels(providerId)).toEqual([]);
		expect(await runtime.listCredentials()).toEqual([]);
		expect(argvTrace().every((args) => args.length === 0)).toBe(true);
		expect(network).not.toHaveBeenCalled();
	});

	it("hands off prior context on a new agy session, refuses standalone requests, and selects the advertised Orchestrator", async () => {
		signedIn();
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "orchestrator-test")!;
		const prompt = [
			{ type: "text" as const, text: "你好" },
			{ type: "image" as const, mimeType: "image/png", data: "cG5n" },
		];
		const context = normalizeContext({
			systemPrompt: "Pi prompt",
			messages: [
				{ role: "user", content: "earlier question", timestamp: 1 },
				{
					role: "assistant",
					content: [{ type: "text", text: "another model's answer" }],
					api: "anthropic-messages",
					provider: "anthropic",
					model: "claude",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 2,
				},
				{ role: "user", content: prompt, timestamp: 3 },
			],
		});
		// Standalone/one-off requests never reach agy: no session, no process.
		const traced = existsSync(join(cwd, "trace.jsonl")) ? trace().length : 0;
		expect(await runtime.streamSimple(model, context).result()).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("requires an active avery-ui session turn"),
		});
		expect(trace()).toHaveLength(traced);
		const adapter = new AntigravityRuntime(cwd);
		try {
			const stream = adapter.stream(model, context, {}, {});
			const events = [];
			for await (const event of stream) events.push(event.type);
			expect(events).toEqual([
				"start",
				"thinking_start",
				"thinking_delta",
				"thinking_end",
				"text_start",
				"text_delta",
				"text_delta",
				"text_end",
				"done",
			]);
			expect(await stream.result()).toMatchObject({
				content: [
					{ type: "thinking", thinking: "Planning" },
					{ type: "text", text: "orchestrator-test: 你好" },
				],
				stopReason: "stop",
			});
			// A new agy session receives compact prior-thread handoff before the verbatim user turn, without Pi's base prompt.
			expect(
				trace()
					.slice(traced)
					.map(({ method, params }) => ({ method, params })),
			).toEqual([
				{
					method: "initialize",
					params: {
						protocolVersion: 1,
						clientInfo: { name: "avery-ui", title: "avery-ui", version: VERSION },
						clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
					},
				},
				{ method: "session/new", params: { cwd, mcpServers: [] } },
				{
					method: "session/set_config_option",
					params: { sessionId: "mock-agy-session", configId: "mode", value: "auto" },
				},
				{
					method: "session/set_config_option",
					params: { sessionId: "mock-agy-session", configId: "model", value: "orchestrator-test" },
				},
				{
					method: "session/prompt",
					params: {
						sessionId: "mock-agy-session",
						prompt: [
							{
								type: "text",
								text: "Prior conversation context before this turn:\n\nUser:\nearlier question\n\nAssistant (anthropic/claude):\nanother model's answer",
							},
							...prompt,
						],
					},
				},
			]);
			expect(argvTrace().at(-1)).toEqual(["--dangerously-skip-permissions"]);
		} finally {
			await adapter.close();
		}
	});

	it("discovers server agy models and sends incremental turns and tools through a 64 KiB proxy", async () => {
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		vi.stubEnv("PI_CLIENT_MAX_REQUEST_KB", "64");
		const backendUrl = await listen(
			createPiServer({
				sessionStoreDir: serverStore("server"),
				accountStoreDir: join(cwd, "accounts"),
				authToken: "fixture",
			}),
		);
		const requests: {
			path: string;
			target?: string;
			body?: { providerId?: string; contextOverlay?: unknown[] };
			bytes: number;
		}[] = [];
		let released = false;
		const proxy = createServer(async (request, response) => {
			try {
				const chunks: Buffer[] = [];
				for await (const chunk of request) chunks.push(Buffer.from(chunk));
				const body = Buffer.concat(chunks);
				const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
				const path = parsedUrl.pathname;
				const target = path === "/api/request/chunk" ? (parsedUrl.searchParams.get("t") ?? undefined) : undefined;
				requests.push({
					path,
					target,
					bytes: body.byteLength,
					body:
						body.byteLength && path !== "/api/request/chunk" ? JSON.parse(decodePiServerBody(body)) : undefined,
				});
				if (body.byteLength > 65_536) {
					response.writeHead(413).end();
					return;
				}
				const upstream = await fetch(`${backendUrl}${request.url}`, {
					method: request.method,
					headers: {
						authorization: request.headers.authorization ?? "",
						"content-type": request.headers["content-type"] ?? "application/json",
					},
					...(body.byteLength ? { body } : {}),
				});
				response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "" });
				response.flushHeaders();
				if (upstream.body) for await (const chunk of upstream.body) response.write(chunk);
				response.end();
				if (path === "/api/antigravity/release") released = upstream.ok;
			} catch (error) {
				if (response.headersSent) response.destroy(error as Error);
				else response.writeHead(500).end(String(error));
			}
		});
		vi.stubEnv("PI_SERVER_URL", await listen(proxy));
		const modelsPath = join(cwd, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: { [providerId]: { modelOverrides: { "gemini-test": { contextWindow: 50_000 } } } },
			}),
		);
		const runtime = await createRuntime(undefined, modelsPath);
		const interaction = { notify: vi.fn(), prompt: vi.fn() };
		const osUser = getAntigravityOsUser();
		await expect(runtime.login(providerId, "oauth", interaction)).rejects.toThrow(
			`Sign in to agy${osUser ? ` as ${osUser}` : ""} on the machine running PiServer, then retry /login google-antigravity.`,
		);
		signedIn();
		await runtime.login(providerId, "oauth", interaction);
		expect(interaction.notify).not.toHaveBeenCalled();
		expect(interaction.prompt).not.toHaveBeenCalled();
		// Startup reads PiServer's cached catalog with the accounts; each login asks it to rediscover.
		expect(
			requests
				.filter(({ path }) => path.startsWith("/api/accounts"))
				.map(({ path, body }) => [path, body?.providerId]),
		).toEqual([
			["/api/accounts", undefined],
			["/api/accounts/refresh", "google-antigravity"],
			["/api/accounts/refresh", "google-antigravity"],
		]);
		const discoveryRequests = trace().length;
		const model = runtime.getModel(providerId, "gemini-test")!;
		expect(model.contextWindow).toBe(50_000);
		const largeToolValue = randomBytes(72_000).toString("base64");
		const execute = vi.fn(async (_id: string, params: { key: string }) => ({
			content: [{ type: "text" as const, text: `Found ${params.key}` }],
			details: { found: params.key },
			structuredContent: { value: largeToolValue },
		}));
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.on("tool_result", (event) => {
						if (event.toolName === "lookup") {
							return {
								content: [{ type: "text", text: "Reviewed 答案" }],
								structuredContent: event.structuredContent,
							};
						}
					});
				},
			],
			cwd,
		);
		const sessionManager = SessionManager.create(cwd, cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager,
			settingsManager: SettingsManager.inMemory({
				compaction: { keepRecentTokens: 1 },
				antigravity: { tools: ["lookup"] },
			}),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			noTools: "builtin",
			autoSessionName: false,
			customTools: [
				{
					name: "lookup",
					label: "Lookup",
					description: "Find an answer",
					parameters: Type.Object({ key: Type.String() }),
					execute,
				},
			],
		});
		const toolEvents: string[] = [];
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		const resolve = vi.spyOn(ContextStore.prototype, "resolve");
		const select = vi.fn(async () => "Allow once");
		session.subscribe((event) => {
			if (event.type === "tool_execution_start" || event.type === "tool_execution_end") toolEvents.push(event.type);
		});
		try {
			await session.bindExtensions({ mode: "tui", uiContext: createTestUiContext({ select }) });
			await session.prompt("custom");
			expect(session.messages.findLast((message) => message.role === "assistant")).toMatchObject({
				stopReason: "stop",
			});
			const largePrompt = randomBytes(72_000).toString("base64");
			await session.prompt(largePrompt);
			await session.prompt("follow-up");
			expect(execute).toHaveBeenCalledExactlyOnceWith(
				expect.any(String),
				{ key: "答案" },
				expect.any(AbortSignal),
				expect.any(Function),
				expect.any(Object),
			);
			expect(toolEvents).toEqual(["tool_execution_start", "tool_execution_end"]);
			const messages = session.messages.filter((message) => message.role === "assistant");
			expect(messages.map((message) => message.content.at(-1))).toEqual([
				{ type: "text", text: "Reviewed 答案" },
				{ type: "text", text: `gemini-test: ${largePrompt}` },
				{ type: "text", text: "gemini-test: follow-up" },
			]);
			expect(requests.some(({ path, target }) => path === "/api/request/chunk" && target === "/api/stream")).toBe(
				true,
			);
			expect(
				requests.some(({ path, target }) => path === "/api/request/chunk" && target === "/api/provider-callback"),
			).toBe(true);
			expect(requests.every(({ bytes }) => bytes <= 65_536)).toBe(true);
			// Each turn uploads only the new prompt; PiServer already holds the reply and the relayed tool result.
			const deltas = resolve.mock.calls.slice(0, 3).map(([, delta]) => ({
				base: delta.base !== undefined,
				messages: delta.messages.map((message) => (typeof message === "string" ? "hash" : message.role)),
			}));
			expect(deltas).toEqual([
				{ base: false, messages: ["system", "user"] },
				{ base: true, messages: ["hash", "hash", "user"] },
				{ base: true, messages: ["hash", "user"] },
			]);
			const acpRequests = trace().slice(discoveryRequests);
			expect(acpRequests.filter((entry) => entry.method === "session/new")).toHaveLength(1);
			expect(acpRequests.filter((entry) => entry.method === "session/prompt").map((entry) => entry.params)).toEqual([
				{ sessionId: "mock-agy-session", prompt: [{ type: "text", text: "custom" }] },
				{ sessionId: "mock-agy-session", prompt: [{ type: "text", text: largePrompt }] },
				{ sessionId: "mock-agy-session", prompt: [{ type: "text", text: "follow-up" }] },
			]);
			expect(acpRequests.find((entry) => entry.method === "mock/tools/list")?.result).toEqual({
				tools: [
					{
						name: "lookup",
						description: "Find an answer",
						inputSchema: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
					},
				],
			});
			expect(acpRequests.find((entry) => entry.method === "mock/tools/call")?.result).toEqual({
				content: [{ type: "text", text: "Reviewed 答案" }],
				structuredContent: { value: largeToolValue },
				isError: false,
			});
			const reopen = () => SessionManager.open(sessionManager.getSessionFile()!, cwd).getBranch();
			const results = reopen().flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
			);
			expect(results).toMatchObject([
				{
					toolName: "lookup",
					toolCallId: execute.mock.calls[0][0],
					content: [{ type: "text", text: "Reviewed 答案" }],
					details: { found: "答案" },
					structuredContent: { value: largeToolValue },
					isError: false,
				},
			]);
			// The tool call sits where agy ran it, between the thinking before it and the reply after it.
			expect(messages[0].content).toMatchObject([
				{ type: "thinking", thinking: "Planning" },
				{ type: "toolCall", id: results[0].toolCallId },
				{ type: "text", text: "Reviewed 答案" },
			]);
			await session.prompt("permission");
			expect(select).toHaveBeenCalledWith("Run native tool", ["Allow once"], { signal: expect.any(AbortSignal) });
			// Manual /compact compacts the live agy conversation over ACP without touching Pi's session tree.
			const newCallsBeforeCompact = trace().filter(({ method }) => method === "session/new").length;
			await expect(session.compact()).resolves.toBeUndefined();
			expect(trace().at(-1)).toMatchObject({
				method: "session/prompt",
				params: { sessionId: "mock-agy-session", prompt: [{ type: "text", text: "/compact" }] },
			});
			expect(trace().filter(({ method }) => method === "session/new")).toHaveLength(newCallsBeforeCompact);
			expect(requests.some(({ path }) => path === "/api/antigravity/compact")).toBe(true);
			expect(reopen().some((entry) => entry.type === "compaction")).toBe(false);
			expect(reopen()).toContainEqual(expect.objectContaining({ type: "message", message: results[0] }));
			expect(requests.some(({ path }) => path.startsWith("/api/session/tree/"))).toBe(false);
			const callsBeforeAbort = trace().filter(({ method }) => method === "mock/tools/call").length;
			const prompt = session.prompt("custom-cancel");
			try {
				await vi.waitFor(
					() =>
						expect(trace().filter(({ method }) => method === "mock/tools/call")).toHaveLength(
							callsBeforeAbort + 1,
						),
					{ timeout: 5_000 },
				);
			} finally {
				await session.abort();
				await prompt;
			}
			expect(trace().at(-1)).toMatchObject({ method: "session/cancel" });
			expect(
				reopen().findLast((entry) => entry.type === "message" && entry.message.role === "toolResult"),
			).toMatchObject({ message: { toolCallId: execute.mock.calls.at(-1)?.[0] } });
			await session.prompt("after cancellation");
		} finally {
			session.dispose();
			await Promise.all([closePiServerObserver(session), ...close.mock.results.map(({ value }) => value)]);
		}
		await vi.waitFor(() => expect(released).toBe(true), { timeout: 5_000 });
	});

	it("resumes the agy session after a PiServer restart and uploads the context whole only when the store is gone", async () => {
		signedIn();
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		let backend: Server | undefined;
		let backendUrl = "";
		// A restart stops the previous process before the next one opens the same store.
		const restartServer = async (store: string) => {
			if (backend) {
				const stopped = backend;
				servers.splice(servers.indexOf(stopped), 1);
				stopped.closeAllConnections();
				await new Promise<void>((resolve, reject) => stopped.close((error) => (error ? reject(error) : resolve())));
			}
			backend = createPiServer({
				sessionStoreDir: serverStore(store),
				accountStoreDir: join(cwd, "accounts"),
				authToken: "fixture",
			});
			backendUrl = await listen(backend);
		};
		await restartServer("store");
		const streams: { context?: { base?: string; messages: unknown[] }; contextOverlay?: unknown[] }[] = [];
		const statuses: number[] = [];
		let released = false;
		const proxy = createServer(async (request, response) => {
			try {
				const chunks: Buffer[] = [];
				for await (const chunk of request) chunks.push(Buffer.from(chunk));
				const body = Buffer.concat(chunks);
				const parsedUrl = new URL(request.url ?? "/", "http://127.0.0.1");
				const upstream = await fetch(`${backendUrl}${request.url}`, {
					method: request.method,
					headers: {
						authorization: request.headers.authorization ?? "",
						"content-type": request.headers["content-type"] ?? "application/json",
					},
					...(body.byteLength ? { body } : {}),
				});
				if (parsedUrl.pathname === "/api/stream") {
					streams.push(JSON.parse(decodePiServerBody(body)));
					statuses.push(upstream.status);
				}
				response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "" });
				response.flushHeaders();
				if (upstream.body) for await (const chunk of upstream.body) response.write(chunk);
				response.end();
				if (parsedUrl.pathname === "/api/antigravity/release") released = upstream.ok;
			} catch (error) {
				if (response.headersSent) response.destroy(error as Error);
				else response.writeHead(500).end(String(error));
			}
		});
		vi.stubEnv("PI_SERVER_URL", await listen(proxy));
		const runtime = await createRuntime();
		const discovery = trace().length;
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("first");
			await restartServer("store");
			const beforeResume = trace().length;
			await session.prompt("second");
			expect(trace().slice(beforeResume)).not.toContainEqual(
				expect.objectContaining({
					method: "session/set_config_option",
					params: expect.objectContaining({ configId: "mode" }),
				}),
			);
			await restartServer("lost");
			await session.prompt("third");
			expect(session.messages.findLast((message) => message.role === "assistant")).toMatchObject({
				stopReason: "stop",
				content: [{ type: "thinking" }, { type: "text", text: "gemini-test: third" }],
			});
			const sent = streams.map(({ context, contextOverlay }) => ({
				base: context?.base !== undefined,
				roles: context?.messages.map((message) => (typeof message === "string" ? "hash" : message)),
				contextOverlay,
			}));
			const user = (text: string) => expect.objectContaining({ role: "user", content: [{ type: "text", text }] });
			const assistant = (text: string) =>
				expect.objectContaining({ role: "assistant", content: [expect.anything(), { type: "text", text }] });
			const system = expect.objectContaining({ role: "system" });
			expect(sent).toEqual([
				{ base: false, roles: [system, user("first")], contextOverlay: undefined },
				{ base: true, roles: ["hash", user("second")], contextOverlay: undefined },
				{ base: true, roles: ["hash", user("third")], contextOverlay: undefined },
				{
					base: false,
					roles: [
						system,
						user("first"),
						assistant("gemini-test: first"),
						user("second"),
						assistant("gemini-test: second"),
						user("third"),
					],
					contextOverlay: undefined,
				},
			]);
			expect(statuses).toEqual([200, 200, 409, 200]);
			const acp = trace().slice(discovery);
			// The restarted process loads the saved agy session in PiServer's isolated workspace and receives only the new prompt.
			expect(acp.filter((entry) => entry.method === "session/load").map((entry) => entry.params)).toEqual([
				expect.objectContaining({
					sessionId: "mock-agy-session",
					cwd: join(cwd, "home", ".pi", "antigravity-workspace"),
				}),
			]);
			const prompts = acp.filter((entry) => entry.method === "session/prompt").map((entry) => entry.params);
			expect(prompts.slice(0, 2)).toEqual([
				{ sessionId: "mock-agy-session", prompt: [{ type: "text", text: "first" }] },
				{ sessionId: "mock-agy-session", prompt: [{ type: "text", text: "second" }] },
			]);
			// The lost store also lost the saved session; a new agy session gets prior thread handoff before this turn.
			expect(prompts[2]).toEqual({
				sessionId: "mock-agy-session",
				prompt: [
					{
						type: "text",
						text: [
							"Prior conversation context before this turn:",
							"",
							"User:",
							"first",
							"",
							"Assistant (google-antigravity/gemini-test):",
							"gemini-test: first",
							"",
							"User:",
							"second",
							"",
							"Assistant (google-antigravity/gemini-test):",
							"gemini-test: second",
						].join("\n"),
					},
					{ type: "text", text: "third" },
				],
			});
		} finally {
			session.dispose();
			await Promise.all([closePiServerObserver(session), ...close.mock.results.map(({ value }) => value)]);
		}
		await vi.waitFor(() => expect(released).toBe(true), { timeout: 5_000 });
	});

	it("translates global AGENTS.md and Pi skills into ACP systemPrompt.append without writing host files", async () => {
		signedIn();
		const runtime = await createRuntime();
		const discovery = trace().length;
		const agentDir = join(cwd, "home", ".pi", "agent");
		const skillPath = (name: string) => join(agentDir, "skills", name, "SKILL.md");
		for (const name of ["review", "manual"]) {
			mkdirSync(dirname(skillPath(name)), { recursive: true });
			writeFileSync(skillPath(name), `Read ${name}: keep .pi in user content.`);
		}
		const skill = (name: string, disableModelInvocation: boolean): Skill => ({
			name,
			description: `Use ${name}`,
			filePath: skillPath(name),
			baseDir: dirname(skillPath(name)),
			sourceInfo: createSyntheticSourceInfo(skillPath(name), { source: "user" }),
			disableModelInvocation,
		});
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: {
				...createTestResourceLoader(),
				getAgentsFiles: () => ({
					agentsFiles: [
						{ path: join(agentDir, "AGENTS.md"), content: "Global rules" },
						{ path: join(cwd, "AGENTS.md"), content: "Project rules" },
					],
				}),
				getSkills: () => ({ skills: [skill("review", false), skill("manual", true)], diagnostics: [] }),
			},
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("read-skill review");
			expect(session.messages.at(-1)).toMatchObject({
				content: expect.arrayContaining([{ type: "text", text: "Read review: keep .pi in user content." }]),
			});
			await session.prompt("/skill:manual use .pi verbatim");
			const gemini = join(cwd, "home", ".gemini");
			expect(existsSync(join(gemini, "config", "rules", "avery-ui-agents.md"))).toBe(false);
			expect(existsSync(join(gemini, "antigravity-cli", "skills"))).toBe(false);
			expect(existsSync(join(cwd, "home", ".avery-ui", "skills"))).toBe(false);
			const requests = trace().slice(discovery);
			const sessionNew = requests.find((entry) => entry.method === "session/new");
			const appended = (sessionNew?.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } })
				?._meta?.antigravity?.systemPrompt?.append;
			expect(appended).toContain("Global rules");
			expect(appended).not.toContain("Project rules");
			expect(appended).toContain(`<location>${skillPath("review")}</location>`);
			expect(appended).not.toContain("<name>manual</name>");
			expect(requests.filter((entry) => entry.method === "session/prompt").map((entry) => entry.params)).toEqual([
				{ sessionId: "mock-agy-session", prompt: [{ type: "text", text: "read-skill review" }] },
				{
					sessionId: "mock-agy-session",
					prompt: [
						{
							type: "text",
							text: `<skill name="manual" location="${skillPath("manual")}">\nReferences are relative to ${dirname(skillPath("manual"))}.\n\nRead manual: keep .pi in user content.\n</skill>\n\nuse .pi verbatim`,
						},
					],
				},
			]);
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("translates client instructions on PiServer and reads remote client skills through MCP", async () => {
		signedIn();
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		vi.stubEnv(
			"PI_SERVER_URL",
			await listen(
				createPiServer({
					sessionStoreDir: serverStore("server"),
					accountStoreDir: join(cwd, "accounts"),
					authToken: "fixture",
				}),
			),
		);
		const models = await createRuntime();
		const remoteSkillPath = "/remote-client/.pi/agent/skills/deploy/SKILL.md";
		const readCalls: string[] = [];
		const stream = await streamPiServerAntigravity(
			models.getModel(providerId, "gemini-test")!,
			normalizeContext({
				tools: [
					{ name: "read", description: "Read file", parameters: Type.Object({ path: Type.String() }) },
					{ name: "ssh_list", description: "List ssh", parameters: Type.Object({}) },
				],
				messages: [{ role: "user", content: "read-skill deploy", timestamp: 1 }],
			}),
			{ sessionId: "instructions-session", antigravityCwd: "/remote-client/project" },
			{
				toolNames: ["read", "ssh_list"],
				executeTool: async (call) => {
					if (call.name === "read") {
						const path = String(call.arguments.path);
						readCalls.push(path);
						return {
							toolCall: call,
							result: { content: [{ type: "text", text: "Client deploy instructions" }], details: {} },
							isError: false,
						};
					}
					return {
						toolCall: call,
						result: { content: [{ type: "text", text: "ok" }], details: {} },
						isError: false,
					};
				},
				instructions: {
					agentsFile: { path: "/remote-client/.pi/agent/AGENTS.md", content: "Client rules" },
					skills: [
						{
							name: "deploy",
							description: "Deploy the app",
							filePath: remoteSkillPath,
							baseDir: "/remote-client/.pi/agent/skills/deploy",
						},
					],
				},
			},
		);
		expect(await stream.result()).toMatchObject({
			stopReason: "stop",
			content: expect.arrayContaining([{ type: "text", text: "Client deploy instructions" }]),
		});
		expect(readCalls).toEqual([remoteSkillPath]);
		const gemini = join(cwd, "home", ".gemini");
		expect(existsSync(join(gemini, "config", "rules", "avery-ui-agents.md"))).toBe(false);
		expect(existsSync(join(gemini, "antigravity-cli", "skills"))).toBe(false);
		const sessionNew = trace().findLast((entry) => entry.method === "session/new");
		expect(sessionNew?.params).toMatchObject({
			cwd: join(cwd, "home", ".pi", "antigravity-workspace"),
		});
		const appended = (sessionNew?.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } })
			?._meta?.antigravity?.systemPrompt?.append;
		expect(appended).toContain("Client rules");
		expect(appended).toContain("mcp_avery-ui_read");
		expect(appended).toContain(`<location>${remoteSkillPath}</location>`);
	});

	it("isolates PiServer agy cwd, injects project AGENTS.md, and exposes client workspace tools over MCP", async () => {
		signedIn();
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		vi.stubEnv(
			"PI_SERVER_URL",
			await listen(
				createPiServer({
					sessionStoreDir: serverStore("server"),
					accountStoreDir: join(cwd, "accounts"),
					authToken: "fixture",
				}),
			),
		);
		const models = await createRuntime();
		const agentDir = join(cwd, "home", ".pi", "agent");
		const skillPath = join(agentDir, "skills", "project-skill", "SKILL.md");
		mkdirSync(dirname(skillPath), { recursive: true });
		writeFileSync(skillPath, "Live client skill body");
		const skill: Skill = {
			name: "project-skill",
			description: "Project helper",
			filePath: skillPath,
			baseDir: dirname(skillPath),
			sourceInfo: createSyntheticSourceInfo(skillPath, { source: "user" }),
			disableModelInvocation: false,
		};
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			model: models.getModel(providerId, "gemini-test")!,
			modelRuntime: models,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: {
				...createTestResourceLoader(),
				getAgentsFiles: () => ({
					agentsFiles: [
						{ path: join(agentDir, "AGENTS.md"), content: "Global client rule" },
						{ path: join(cwd, "AGENTS.md"), content: "Repo client rule" },
					],
				}),
				getSkills: () => ({ skills: [skill], diagnostics: [] }),
			},
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			const before = trace().length;
			await session.prompt("read-skill project-skill");
			expect(session.messages.at(-1)).toMatchObject({
				content: expect.arrayContaining([
					{ type: "text", text: expect.stringContaining("Live client skill body") },
				]),
			});
			const sessionNew = trace()
				.slice(before)
				.find((entry) => entry.method === "session/new");
			// Even though `cwd` exists locally in tests, PiServer isolates agy in ~/.pi/antigravity-workspace.
			expect(sessionNew?.params).toMatchObject({
				cwd: join(cwd, "home", ".pi", "antigravity-workspace"),
				mcpServers: [expect.objectContaining({ name: "avery-ui" })],
			});
			const appended = (sessionNew?.params as { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } })
				?._meta?.antigravity?.systemPrompt?.append;
			expect(appended).toContain("Global client rule");
			expect(appended).toContain("Repo client rule");
			expect(appended).toContain("`mcp_avery-ui_read`");
			expect(appended).toContain("`mcp_avery-ui_edit`");
			expect(appended).toContain("`mcp_avery-ui_write`");
			expect(appended).toContain("`mcp_avery-ui_bash`");
			expect(appended).toContain(`<location>${skillPath}</location>`);
			// PiServer runs agy without --dangerously-skip-permissions and without mode=auto.
			expect(argvTrace().at(-1)).toEqual([]);
			expect(trace().slice(before)).not.toContainEqual(
				expect.objectContaining({
					method: "session/set_config_option",
					params: expect.objectContaining({ configId: "mode" }),
				}),
			);

			// PiServer hard-denies host workspace tools and auto-approves client MCP tools without prompting the client.
			const promptPermission = vi.fn(async () => "Allow");
			await session.bindExtensions({ mode: "tui", uiContext: createTestUiContext({ select: promptPermission }) });
			await session.prompt("server-gate");
			const gateReply = session.messages.at(-1);
			const gateText =
				gateReply?.role === "assistant"
					? gateReply.content.find((block) => block.type === "text")?.text
					: undefined;
			expect(JSON.parse(gateText ?? "{}")).toEqual({
				host: { outcome: "selected", optionId: "deny" },
				mcp: { outcome: "selected", optionId: "allow" },
			});
			expect(promptPermission).not.toHaveBeenCalled();
		} finally {
			session.dispose();
			await Promise.all([closePiServerObserver(session), ...close.mock.results.map(({ value }) => value)]);
		}
	});

	it("keeps automatic session naming out of the live agy conversation", async () => {
		signedIn();
		const runtime = await createRuntime();
		const discovery = trace().length;
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("first");
			await session.prompt("second");
			const requests = trace().slice(discovery);
			expect(requests.filter((entry) => entry.method === "session/new")).toHaveLength(1);
			expect(requests.filter((entry) => entry.method === "session/prompt").map((entry) => entry.params)).toEqual([
				{ sessionId: "mock-agy-session", prompt: [{ type: "text", text: "first" }] },
				{ sessionId: "mock-agy-session", prompt: [{ type: "text", text: "second" }] },
			]);
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it.each([
		{ label: "an unknown context window", contextWindow: 0, automatic: false },
		{ label: "a configured context window", contextWindow: 50_000, automatic: true },
	])(
		"auto-compacts agy on threshold only when $label is configured and avoids re-looping",
		async ({ contextWindow, automatic }) => {
			signedIn();
			let modelsPath: string | null = null;
			if (contextWindow > 0) {
				modelsPath = join(cwd, "models.json");
				writeFileSync(
					modelsPath,
					JSON.stringify({
						providers: { [providerId]: { modelOverrides: { "gemini-test": { contextWindow } } } },
					}),
				);
			}
			const runtime = await createRuntime(undefined, modelsPath);
			const model = runtime.getModel(providerId, "gemini-test")!;
			expect(model.contextWindow).toBe(contextWindow);
			const sessionManager = SessionManager.inMemory(cwd);
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime: runtime,
				sessionManager,
				settingsManager: SettingsManager.inMemory({
					compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 5_000 },
				}),
				resourceLoader: createTestResourceLoader(),
				noTools: "all",
				autoSessionName: false,
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			const reasons: string[] = [];
			const appendedTypes: string[] = [];
			session.subscribe((event) => {
				if (event.type === "compaction_start") reasons.push(event.reason);
				if (event.type === "entry_appended" && event.entry.type === "custom") {
					appendedTypes.push(event.entry.customType);
				}
			});
			try {
				await session.bindExtensions({ mode: "tui" });
				await session.prompt("Remember the initial requirement");
				await session.prompt("usage-turn");
				expect(reasons).toEqual(automatic ? ["threshold"] : []);
				if (automatic) {
					expect(session.getContextUsage()).toEqual({
						tokens: null,
						contextWindow: 50_000,
						percent: null,
					});
					expect(session.getAntigravityUsage()).toBeUndefined();
					expect(appendedTypes).toEqual([ANTIGRAVITY_COMPACTION_CUSTOM_TYPE]);
					// Following turn with unchanged still-over-threshold usage must not re-loop compaction.
					await session.prompt("follow-up");
					expect(reasons).toEqual(["threshold"]);
					expect(session.getContextUsage()).toEqual({
						tokens: null,
						contextWindow: 50_000,
						percent: null,
					});
					// Once usage drops below threshold and rises over it again, auto-compaction triggers once more.
					await session.prompt("usage-turn:10000");
					expect(reasons).toEqual(["threshold"]);
					expect(session.getContextUsage()).toEqual({
						tokens: 10_000,
						contextWindow: 50_000,
						percent: 20,
					});
					await session.prompt("usage-turn:45000");
					expect(reasons).toEqual(["threshold", "threshold"]);
					expect(session.getContextUsage()).toEqual({
						tokens: null,
						contextWindow: 50_000,
						percent: null,
					});
				}
				await expect(session.compact("Keep the initial requirement")).resolves.toBeUndefined();
				expect(session.getContextUsage()).toEqual({
					tokens: null,
					contextWindow: automatic ? 50_000 : 1_048_576,
					percent: null,
				});
				expect(sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(0);
				expect(
					sessionManager
						.getBranch()
						.filter(
							(entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE,
						),
				).toHaveLength(automatic ? 3 : 1);
				expect(
					trace()
						.filter((entry) => entry.method === "session/prompt")
						.map((entry) => (entry.params as { prompt: unknown }).prompt),
				).toEqual(
					automatic
						? [
								[{ type: "text", text: "Remember the initial requirement" }],
								[{ type: "text", text: "usage-turn" }],
								[{ type: "text", text: "/compact" }],
								[{ type: "text", text: "follow-up" }],
								[{ type: "text", text: "usage-turn:10000" }],
								[{ type: "text", text: "usage-turn:45000" }],
								[{ type: "text", text: "/compact" }],
								[{ type: "text", text: "/compact Keep the initial requirement" }],
							]
						: [
								[{ type: "text", text: "Remember the initial requirement" }],
								[{ type: "text", text: "usage-turn" }],
								[{ type: "text", text: "/compact Keep the initial requirement" }],
							],
				);
			} finally {
				session.dispose();
				await Promise.all(close.mock.results.map(({ value }) => value));
			}
		},
	);

	it.each([
		{ label: "no compaction model", piCompaction: false },
		{ label: "a compaction model", piCompaction: true },
	])("shows agy's own compaction and compacts Pi's transcript with $label", async ({ piCompaction }) => {
		signedIn();
		const runtime = await createRuntime();
		const faux = fauxProvider({ models: [{ id: "summarizer", contextWindow: 1_000_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		// The cut splits the last turn, so Pi summarizes the history and that turn's prefix.
		faux.setResponses([fauxAssistantMessage("Pi history summary"), fauxAssistantMessage("Pi turn prefix summary")]);
		const discovery = trace().length;
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager,
			settingsManager: SettingsManager.inMemory({
				compaction: {
					enabled: true,
					keepRecentTokens: 1,
					...(piCompaction ? { model: `${faux.provider.id}/summarizer` } : {}),
				},
			}),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		const events: string[] = [];
		session.subscribe((event) => {
			if (event.type === "compaction_start") events.push(`start:${event.reason}`);
			if (event.type === "compaction_end")
				events.push(`end:${event.result ? "summary" : (event.errorMessage ?? "agy")}`);
		});
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("first");
			await session.prompt("compact");
			// agy's compaction shows as Pi events; Pi then summarizes its own copy with the compaction model.
			expect(events).toEqual(
				piCompaction
					? ["start:threshold", "end:agy", "start:threshold", "end:summary"]
					: ["start:threshold", "end:agy"],
			);
			expect(sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(
				piCompaction ? 1 : 0,
			);
			expect(
				sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE),
			).toHaveLength(piCompaction ? 0 : 1);
			// The agy session continues, and Pi's summary never reaches it.
			await session.prompt("after");
			const acp = trace().slice(discovery);
			expect(acp.filter((entry) => entry.method === "session/new")).toHaveLength(1);
			expect(acp.filter((entry) => entry.method === "session/prompt").at(-1)?.params).toEqual({
				sessionId: "mock-agy-session",
				prompt: [{ type: "text", text: "after" }],
			});
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("continues agy's session after another model with compact handoff of the intervening turns", async () => {
		signedIn();
		const runtime = await createRuntime();
		const faux = fauxProvider({ models: [{ id: "other", contextWindow: 1_000_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		faux.setResponses([fauxAssistantMessage("another model's answer")]);
		const agy = runtime.getModel(providerId, "gemini-test")!;
		const discovery = trace().length;
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: agy,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("first");
			await session.setModel(runtime.getModel(faux.provider.id, "other")!);
			await session.prompt("asked meanwhile");
			await session.setModel(agy);
			await session.prompt("back");
			const acp = trace().slice(discovery);
			expect(acp.filter((entry) => entry.method === "session/new")).toHaveLength(1);
			// agy continues its own session and receives the intervening turn's handoff before the new prompt.
			expect(acp.filter((entry) => entry.method === "session/prompt").at(-1)?.params).toEqual({
				sessionId: "mock-agy-session",
				prompt: [
					{
						type: "text",
						text: `Prior conversation context before this turn:\n\nUser:\nasked meanwhile\n\nAssistant (${faux.provider.id}/other):\nanother model's answer`,
					},
					{ type: "text", text: "back" },
				],
			});
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("stores native ACP results, maps the native plan and form to Pi extension records, and preserves cancelled Pi tool results", async () => {
		signedIn();
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		const manager = SessionManager.create(cwd, cwd);
		const events = createEventBus();
		const asked = vi.fn();
		const blocked = vi.fn();
		events.on("rpiv:ask-user:prompt", asked);
		events.on("rpiv:ask-user:blocked", blocked);
		const todoReplay = vi.fn();
		const piTool = vi.fn(async () => ({ content: [], details: {} }));
		const tool = (name: string) => ({
			name,
			label: name,
			description: name,
			promptSnippet: `Use Pi's ${name}`,
			promptGuidelines: [`Prefer Pi's ${name}`],
			parameters: Type.Object({}),
			execute: piTool,
		});
		const lookup = vi.fn(async (_id: string, { key }: { key: string }) => {
			if (key === "fail") throw new Error("Lookup failed");
			return { content: [{ type: "text" as const, text: key }], details: { key } };
		});
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.registerTool(tool("todo"));
					pi.registerTool(tool("ask_user_question"));
					pi.on("session_tree", (_event, ctx) => {
						todoReplay(ctx.sessionManager.getBranch().at(-1));
					});
				},
			],
			cwd,
		);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager: manager,
			settingsManager: SettingsManager.inMemory({ antigravity: { tools: ["lookup"] } }),
			autoSessionName: false,
			noTools: "builtin",
			resourceLoader: { ...createTestResourceLoader({ extensionsResult }), getEventBus: () => events },
			customTools: [
				{
					...tool("lookup"),
					parameters: Type.Object({ key: Type.String() }),
					execute: lookup,
				},
			],
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		const nativeRows: [string, string][] = [];
		session.subscribe((event) => {
			if (
				(event.type === "tool_execution_start" ||
					event.type === "tool_execution_update" ||
					event.type === "tool_execution_end") &&
				(event.toolName === "read" || event.toolName === "search")
			) {
				nativeRows.push([event.type, event.toolName]);
			}
		});
		const select = vi
			.fn<ReturnType<typeof createTestUiContext>["select"]>()
			.mockImplementationOnce(async (_title, options) => options[0])
			.mockImplementationOnce(async (_title, options) => options[0])
			.mockImplementationOnce(async (_title, options) => options[1])
			.mockResolvedValueOnce("Done selecting")
			.mockResolvedValueOnce("Submit answers");
		const results = () =>
			SessionManager.open(manager.getSessionFile()!, cwd)
				.getBranch()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
				);
		try {
			await session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ select, input: async () => "Keep both" }),
			});
			await session.prompt("follow-up");
			await session.prompt("interactions");
			// The SDK tool reaches agy over MCP and its prompt guidelines travel via supported prompt extensions.
			expect(trace()).toContainEqual(
				expect.objectContaining({
					method: "session/new",
					params: {
						cwd,
						mcpServers: [expect.objectContaining({ name: "avery-ui" })],
						_meta: { antigravity: { systemPrompt: { append: "- Prefer Pi's lookup" } } },
					},
				}),
			);
			expect(trace().find((entry) => entry.method === "mock/tools/list")?.result).toMatchObject({
				tools: [{ name: "lookup" }],
			});
			expect(trace()).toContainEqual(
				expect.objectContaining({
					id: "elicitation",
					result: {
						action: "accept",
						content: { choice: "balanced", features: ["Audit", "Metrics"], note: "Keep both" },
					},
				}),
			);
			expect(piTool).not.toHaveBeenCalled();
			expect(asked).toHaveBeenCalledWith(
				expect.objectContaining({
					questions: expect.arrayContaining([expect.objectContaining({ header: "features", multiSelect: true })]),
				}),
			);
			expect(blocked.mock.calls).toEqual([[{ active: true }], [{ active: false }]]);
			expect(todoReplay).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					message: expect.objectContaining({ role: "toolResult", toolName: "todo" }),
				}),
			);
			expect(results()).toMatchObject([
				{ toolName: "lookup", details: { key: "答案" }, isError: false },
				{
					toolName: "read",
					content: [{ type: "text", text: "first chunk" }],
					details: { rawOutput: { lines: 2 } },
					isError: false,
				},
				{
					toolName: "ask_user_question",
					details: {
						cancelled: false,
						answers: [
							{ kind: "option", answer: "Balanced" },
							{ kind: "multi", selected: ["Audit", "Metrics"] },
							{ kind: "custom", answer: "Keep both" },
						],
					},
				},
				{
					toolName: "todo",
					details: { tasks: [{ id: 1, subject: "Review choices", status: "completed" }], nextId: 2 },
				},
			]);
			// agy's own tool calls showed as live Pi tool rows before their results reached the transcript.
			expect(nativeRows).toEqual([
				["tool_execution_start", "read"],
				["tool_execution_update", "read"],
				["tool_execution_end", "read"],
				["tool_execution_start", "search"],
				["tool_execution_end", "search"],
			]);
			// The transcript records agy's read as Pi's read, and its search, which no Pi tool describes, as a note.
			const replyContent = SessionManager.open(manager.getSessionFile()!, cwd)
				.getBranch()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "assistant" ? entry.message.content : [],
				);
			expect(replyContent).toContainEqual(
				expect.objectContaining({ type: "toolCall", name: "read", arguments: { path: "notes.txt", offset: 1 } }),
			);
			expect(replyContent).toContainEqual({ type: "text", text: '[Antigravity ran: Search for TODO]\n{"hits":1}' });
			expect(replyContent).not.toContainEqual(expect.objectContaining({ name: "search" }));
			select.mockImplementationOnce(async (_title, options) => options[1]).mockResolvedValueOnce("Submit answers");
			await session.prompt("native-choice");
			expect(trace()).toContainEqual(
				expect.objectContaining({
					id: "permission",
					result: { outcome: { outcome: "selected", optionId: "file" } },
				}),
			);
			expect(results().at(-1)).toMatchObject({
				toolName: "ask_user_question",
				details: { cancelled: false, answers: [{ kind: "option", answer: "File" }] },
			});
			await session.prompt("custom-error");
			expect(results().at(-1)).toMatchObject({
				toolName: "lookup",
				content: [{ type: "text", text: "Lookup failed" }],
				isError: true,
			});
			const prompt = session.prompt("custom-cancel");
			await vi.waitFor(() =>
				expect(trace().at(-1)).toMatchObject({ method: "mock/tools/call", result: { isError: false } }),
			);
			await session.abort();
			await prompt;
			expect(results().at(-1)).toMatchObject({ toolName: "lookup", details: { key: "答案" }, isError: false });
			expect(lookup).toHaveBeenCalledTimes(3);
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("exposes non-builtin extension tools by default and supports antigravity.tools filtering and disabling", async () => {
		signedIn();
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		const tool = (name: string) => ({
			name,
			label: name,
			description: `Run ${name}`,
			parameters: Type.Object({ key: Type.String() }),
			execute: async (_id: string, { key }: { key: string }) => ({
				content: [{ type: "text" as const, text: `${name}:${key}` }],
				details: {},
			}),
		});
		const settingsManager = SettingsManager.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			resourceLoader: createTestResourceLoader(),
			autoSessionName: false,
			customTools: [tool("lookup"), tool("other_tool")],
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			const beforeDefault = trace().length;
			await session.prompt("custom");
			const defaultTrace = trace().slice(beforeDefault);
			expect(defaultTrace).toContainEqual(
				expect.objectContaining({
					method: "session/new",
					params: { cwd, mcpServers: [expect.objectContaining({ name: "avery-ui" })] },
				}),
			);
			// By default, all non-builtin tools are exposed while Pi's built-in tools stay out of MCP.
			expect(defaultTrace.find((entry) => entry.method === "mock/tools/list")?.result).toEqual({
				tools: [
					{
						name: "lookup",
						description: "Run lookup",
						inputSchema: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
					},
					{
						name: "other_tool",
						description: "Run other_tool",
						inputSchema: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
					},
				],
			});

			// Setting antigravity.tools filters with exact names and `*` wildcards live over MCP without restarting agy.
			settingsManager.setAntigravityTools(["look*", "read"]);
			const beforeAllowed = trace().length;
			await session.prompt("custom");
			const allowedTrace = trace().slice(beforeAllowed);
			expect(allowedTrace.some((entry) => entry.method === "session/load")).toBe(false);
			expect(allowedTrace.some((entry) => entry.method === "session/new")).toBe(false);
			expect(allowedTrace.find((entry) => entry.method === "mock/tools/list")?.result).toEqual({
				tools: [
					{
						name: "lookup",
						description: "Run lookup",
						inputSchema: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
					},
				],
			});

			// Setting antigravity.tools to [] disables MCP tool exposure explicitly.
			settingsManager.setAntigravityTools([]);
			const beforeDisabled = trace().length;
			await session.prompt("hello");
			expect(trace().slice(beforeDisabled)).toContainEqual(
				expect.objectContaining({
					method: "session/load",
					params: expect.objectContaining({
						sessionId: "mock-agy-session",
						cwd,
						mcpServers: [],
					}),
				}),
			);
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("rejects ACP HTTP MCP tools only when initialize explicitly reports mcpCapabilities.http as false", async () => {
		signedIn();
		vi.stubEnv("PI_ACP_FIXTURE_MCP_HTTP", "false");
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		const adapter = new AntigravityRuntime(cwd);
		const context = normalizeContext({
			tools: [{ name: "lookup", description: "Find an answer", parameters: Type.Object({ key: Type.String() }) }],
			messages: [{ role: "user", content: "custom", timestamp: 1 }],
		});
		try {
			const rejected = await adapter
				.stream(
					model,
					context,
					{},
					{
						toolNames: ["lookup"],
						executeTool: async (call) => ({
							toolCall: call,
							result: { content: [{ type: "text", text: "ok" }], details: {} },
							isError: false,
						}),
					},
				)
				.result();
			expect(rejected).toMatchObject({
				stopReason: "error",
				errorMessage: "Antigravity CLI does not support ACP HTTP MCP servers. Update agy.",
			});

			// Turns without exposed MCP tools still run when mcpCapabilities.http is false.
			const allowed = await adapter
				.stream(
					model,
					normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 2 }] }),
					{},
					{
						toolNames: [],
					},
				)
				.result();
			expect(allowed).toMatchObject({
				stopReason: "stop",
				content: [{ type: "thinking" }, { type: "text", text: "gemini-test: hello" }],
			});
		} finally {
			await adapter.close();
		}
	});

	it("allows concurrent Antigravity turns across different sessions on PiServer while serializing the same session", async () => {
		signedIn();
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		vi.stubEnv(
			"PI_SERVER_URL",
			await listen(
				createPiServer({
					sessionStoreDir: serverStore("server"),
					accountStoreDir: join(cwd, "accounts"),
					authToken: "fixture",
				}),
			),
		);
		const models = await createRuntime();
		const model = models.getModel(providerId, "gemini-test")!;
		const context = (content: string) => normalizeContext({ messages: [{ role: "user", content, timestamp: 1 }] });
		const controller = new AbortController();
		const first = await streamPiServerAntigravity(
			model,
			context("cancel"),
			{ sessionId: "session-a", antigravityCwd: cwd, signal: controller.signal },
			{},
		);
		await vi.waitFor(() =>
			expect(trace().at(-1)).toMatchObject({
				method: "session/prompt",
				params: { prompt: [{ type: "text", text: "cancel" }] },
			}),
		);
		// Overlapping turn on the SAME session is rejected.
		const sameSession = await streamPiServerAntigravity(
			model,
			context("overlap"),
			{ sessionId: "session-a", antigravityCwd: cwd },
			{},
		);
		expect(await sameSession.result()).toMatchObject({
			stopReason: "error",
			errorMessage: expect.stringContaining("An Antigravity turn is already running for this session"),
		});
		// A different session runs concurrently while session-a is still active.
		const otherSession = await streamPiServerAntigravity(
			model,
			context("concurrent-b"),
			{ sessionId: "session-b", antigravityCwd: cwd },
			{},
		);
		expect(await otherSession.result()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "thinking" }, { type: "text", text: "gemini-test: concurrent-b" }],
		});
		controller.abort();
		expect(await first.result()).toMatchObject({ stopReason: "aborted" });
		const nextA = await streamPiServerAntigravity(
			model,
			context("after-cancel-a"),
			{ sessionId: "session-a", antigravityCwd: cwd },
			{},
		);
		expect(await nextA.result()).toMatchObject({
			stopReason: "stop",
			content: [{ type: "thinking" }, { type: "text", text: "gemini-test: after-cancel-a" }],
		});
	});

	it("forwards custom prompt extensions via ACP systemPrompt.append without leaking Pi's base prompt", async () => {
		signedIn();
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.sections.mode_rules = "Be brief";
					});
				},
			],
			cwd,
		);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: {
				...createTestResourceLoader({ extensionsResult }),
				getAppendSystemPrompt: () => ["Always cite line numbers."],
			},
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			const before = trace().length;
			await session.prompt("hello");
			const sessionNew = trace()
				.slice(before)
				.find((entry) => entry.method === "session/new");
			expect(sessionNew?.params).toEqual({
				cwd,
				mcpServers: [],
				_meta: {
					antigravity: {
						systemPrompt: {
							append: "Always cite line numbers.\n\n<mode_rules>\nBe brief\n</mode_rules>",
						},
					},
				},
			});
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it.each(["Pi", "PiServer"])("serves agy file and terminal requests in the %s client workspace", async (host) => {
		signedIn();
		writeFileSync(join(cwd, "notes.txt"), "one\ntwo\nthree");
		const workspace = new AntigravityWorkspace(cwd);
		const displays: AntigravityToolDisplay[] = [];
		const client: AntigravityClient = {
			workspace: (request, signal) => workspace.handle(request, signal),
			showToolCall: (display) => displays.push(display),
		};
		const context = normalizeContext({ messages: [{ role: "user", content: "workspace", timestamp: 1 }] });
		let runtime: AntigravityRuntime | undefined;
		try {
			let reply: AssistantMessage;
			if (host === "Pi") {
				const models = await createRuntime();
				runtime = new AntigravityRuntime(cwd);
				reply = await runtime.stream(models.getModel(providerId, "gemini-test")!, context, {}, client).result();
			} else {
				vi.stubEnv("PI_SERVER_MODE", "true");
				vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
				vi.stubEnv(
					"PI_SERVER_URL",
					await listen(
						createPiServer({
							sessionStoreDir: serverStore("server"),
							accountStoreDir: join(cwd, "accounts"),
							authToken: "fixture",
						}),
					),
				);
				const models = await createRuntime();
				const stream = await streamPiServerAntigravity(
					models.getModel(providerId, "gemini-test")!,
					context,
					{ sessionId: "workspace-session", antigravityCwd: cwd },
					client,
				);
				reply = await stream.result();
			}
			expect(trace()).toContainEqual(
				expect.objectContaining({
					method: "initialize",
					params: expect.objectContaining({
						clientCapabilities: expect.objectContaining({
							fs: { readTextFile: true, writeTextFile: true },
							terminal: true,
						}),
					}),
				}),
			);
			const text = reply.content.find((block) => block.type === "text");
			expect(JSON.parse(text?.type === "text" ? text.text : "")).toEqual({
				read: "two",
				exit: { exitCode: 0, signal: null },
				output: { output: "minal ok", truncated: true, exitStatus: { exitCode: 0, signal: null } },
			});
			expect(readFileSync(join(cwd, "out", "result.txt"), "utf8")).toBe("written");
			// The command agy ran in Pi's terminal is recorded and shown as Pi's bash, with the output agy read.
			const bash = { name: "bash", arguments: { command: expect.stringContaining(" -e 'process.stdout.write(") } };
			expect(reply.content).toContainEqual(expect.objectContaining(bash));
			expect(displays.map((display) => [display.type, display.toolCall.name])).toEqual([
				["start", "execute"],
				["update", "bash"],
				["end", "bash"],
			]);
			expect(displays.at(-1)).toMatchObject({ result: { content: [{ type: "text", text: "minal ok" }] } });
		} finally {
			workspace.close();
			await runtime?.close();
		}
	});

	it("answers agy's parallel tool calls concurrently through PiServer", { timeout: 10_000 }, async () => {
		signedIn();
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		vi.stubEnv(
			"PI_SERVER_URL",
			await listen(
				createPiServer({
					sessionStoreDir: serverStore("server"),
					accountStoreDir: join(cwd, "accounts"),
					authToken: "fixture",
				}),
			),
		);
		const models = await createRuntime();
		let secondStarted!: () => void;
		const second = new Promise<void>((resolve) => {
			secondStarted = resolve;
		});
		const client: AntigravityClient = {
			toolNames: ["lookup"],
			// The first call waits for the second, so answering callbacks one at a time would deadlock.
			executeTool: async (call) => {
				if (call.arguments.key === "first") await second;
				else secondStarted();
				return {
					toolCall: call,
					result: { content: [{ type: "text", text: String(call.arguments.key) }], details: {} },
					isError: false,
				};
			},
		};
		const stream = await streamPiServerAntigravity(
			models.getModel(providerId, "gemini-test")!,
			normalizeContext({
				tools: [{ name: "lookup", description: "Find an answer", parameters: Type.Object({ key: Type.String() }) }],
				messages: [{ role: "user", content: "parallel", timestamp: 1 }],
			}),
			{ sessionId: "parallel-session", antigravityCwd: cwd },
			client,
		);
		expect((await stream.result()).content.at(-1)).toEqual({ type: "text", text: "first+second" });
		expect(stream.executedToolResults?.map((result) => result.content)).toEqual(
			expect.arrayContaining([[{ type: "text", text: "first" }], [{ type: "text", text: "second" }]]),
		);
	});

	it("forwards native permission outcomes and waits for ACP cancellation", async () => {
		signedIn();
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		const adapter = new AntigravityRuntime(cwd);
		const context = (content: string) => normalizeContext({ messages: [{ role: "user", content, timestamp: 1 }] });
		const permission = vi.fn(async () => "Allow once");
		try {
			const stream = adapter.stream(
				model,
				context("permission"),
				{ reasoning: "high" },
				{ requestPermission: permission },
			);
			expect(await stream.result()).toMatchObject({
				content: [{ type: "thinking" }, { type: "text", text: "selected" }],
			});
			expect(permission).toHaveBeenCalledWith("Run native tool", ["Allow once"], expect.any(AbortSignal));
			expect(trace()).toContainEqual(
				expect.objectContaining({
					method: "session/set_config_option",
					params: { sessionId: "mock-agy-session", configId: "effort", value: "high" },
				}),
			);
			// Pi sends no level for "off"; agy must still leave "high".
			await adapter.stream(model, context("off"), {}, { requestPermission: permission }).result();
			expect(trace()).toContainEqual(
				expect.objectContaining({
					method: "session/set_config_option",
					params: { sessionId: "mock-agy-session", configId: "effort", value: "off" },
				}),
			);
			const controller = new AbortController();
			const cancelled = adapter.stream(model, context("cancel"), { signal: controller.signal }, {});
			try {
				await vi.waitFor(
					() =>
						expect(trace().at(-1)).toMatchObject({
							method: "session/prompt",
							params: { prompt: [{ type: "text", text: "cancel" }] },
						}),
					{ timeout: 5_000 },
				);
				controller.abort();
				expect(await cancelled.result()).toMatchObject({ stopReason: "aborted" });
				expect(trace().at(-1)).toMatchObject({
					method: "session/cancel",
					params: { sessionId: "mock-agy-session" },
				});
			} finally {
				controller.abort();
				await cancelled.result().catch(() => {});
			}
		} finally {
			await adapter.close();
		}
	});

	it("supports Antigravity in subagent, print, and JSON sessions", async () => {
		signedIn();
		const runtime = await createRuntime();
		const faux = fauxProvider({ models: [{ id: "other", contextWindow: 1_000_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		const agy = runtime.getModel(providerId, "gemini-test")!;
		const other = runtime.getModel(faux.provider.id, "other")!;
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");

		try {
			// In-process subagents run without binding `mode: "tui"` and pass custom system prompts via prompt extensions.
			const { session: subagent } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model: agy,
				scopedModels: [{ model: other }, { model: agy }],
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: {
					...createTestResourceLoader(),
					getSystemPrompt: () => "You are a focused code reviewer.",
				},
				noTools: "all",
				autoSessionName: false,
			});
			try {
				const beforeSubagent = trace().length;
				await subagent.prompt("review");
				expect(subagent.messages.findLast((message) => message.role === "assistant")).toMatchObject({
					stopReason: "stop",
					content: [{ type: "thinking" }, { type: "text", text: "gemini-test: review" }],
				});
				expect(
					trace()
						.slice(beforeSubagent)
						.find((entry) => entry.method === "session/new")?.params,
				).toEqual({
					cwd,
					mcpServers: [],
					_meta: { antigravity: { systemPrompt: { append: "You are a focused code reviewer." } } },
				});
				await subagent.setModel(other);
				expect((await subagent.cycleModel())?.model.id).toBe(agy.id);
			} finally {
				subagent.dispose();
			}

			// Print and JSON modes succeed with Antigravity and return exit code 0.
			for (const mode of ["text", "json"] as const) {
				const { session } = await createAgentSession({
					cwd,
					agentDir: cwd,
					model: agy,
					modelRuntime: runtime,
					sessionManager: SessionManager.inMemory(cwd),
					settingsManager: SettingsManager.inMemory(),
					resourceLoader: createTestResourceLoader(),
					noTools: "all",
					autoSessionName: false,
				});
				const chunks: string[] = [];
				const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation(((
					chunk: string | Uint8Array,
					encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
					callback?: (error?: Error | null) => void,
				) => {
					chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
					const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
					cb?.();
					return true;
				}) as typeof process.stdout.write);
				try {
					const code = await runPrintMode(
						{
							session,
							setRebindSession: () => {},
							takeUnreportedDiagnostics: () => [],
							dispose: async () => {
								session.dispose();
							},
						} as never,
						{ mode, initialMessage: "hi" },
					);
					expect(code).toBe(0);
					expect(chunks.join("")).toContain("gemini-test: hi");
				} finally {
					writeSpy.mockRestore();
				}
			}

			// Virtual model routing to Antigravity in a non-TUI session succeeds.
			const virtual = { ...other, id: "auto", provider: "router", api: VIRTUAL_MODEL_API };
			const { session: routed } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model: virtual,
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: createTestResourceLoader(),
				noTools: "all",
				autoSessionName: false,
			});
			try {
				const stream = await routed.agent.streamFunction(
					agy,
					normalizeContext({ messages: [{ role: "user", content: "routed", timestamp: 1 }] }),
					{ sessionId: routed.sessionId },
				);
				expect(await stream.result()).toMatchObject({
					stopReason: "stop",
					content: [{ type: "thinking" }, { type: "text", text: "gemini-test: routed" }],
				});
			} finally {
				routed.dispose();
			}
		} finally {
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("supports Antigravity in CLI -p, --mode json, and --mode rpc", { timeout: 20_000 }, () => {
		signedIn();
		const cliPath = resolve(__dirname, "../src/cli.ts");
		const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../src/experimental/source-resolver.ts")).href;
		const agentDir = join(cwd, "cli-agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					fake: {
						baseUrl: "http://127.0.0.1:9/v1",
						api: "openai-completions",
						apiKey: "test",
						models: [{ id: "fake-model" }],
					},
				},
			}),
		);
		const env = {
			...process.env,
			[ENV_AGENT_DIR]: agentDir,
			PI_ANTIGRAVITY_CLI: process.execPath,
			PI_ACP_FIXTURE_DIR: cwd,
			PI_SERVER_MODE: "false",
			PI_OFFLINE: "1",
			HOME: join(cwd, "home"),
			USERPROFILE: join(cwd, "home"),
		};

		const printRes = spawnSync(
			process.execPath,
			[
				"--import",
				sourceResolverUrl,
				cliPath,
				"-p",
				"--no-extensions",
				"--model",
				"google-antigravity/gemini-test",
				"hi",
			],
			{ cwd, env, encoding: "utf8", timeout: 15_000 },
		);
		expect(printRes.status).toBe(0);
		expect(printRes.stdout).toContain("gemini-test: hi");

		const jsonRes = spawnSync(
			process.execPath,
			[
				"--import",
				sourceResolverUrl,
				cliPath,
				"--mode",
				"json",
				"--no-extensions",
				"--model",
				"google-antigravity/gemini-test",
				"hi",
			],
			{ cwd, env, encoding: "utf8", timeout: 15_000 },
		);
		expect(jsonRes.status).toBe(0);
		expect(jsonRes.stdout).toContain("gemini-test: hi");

		// RPC started with another model allows switching to Antigravity via set_model.
		const rpc = spawnSync(
			process.execPath,
			["--import", sourceResolverUrl, cliPath, "--mode", "rpc", "--no-extensions", "--model", "fake/fake-model"],
			{
				cwd,
				env,
				encoding: "utf8",
				input: `${JSON.stringify({ id: "m1", type: "set_model", provider: "google-antigravity", modelId: "gemini-test" })}\n`,
				timeout: 15_000,
			},
		);
		expect(rpc.status).toBe(0);
		const responses = rpc.stdout
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
		expect(responses).toContainEqual(
			expect.objectContaining({
				id: "m1",
				type: "response",
				command: "set_model",
				success: true,
			}),
		);
	});

	it.each(["Pi", "PiServer"])(
		"runs codemode nested tool calls during mid-stream %s Antigravity turns",
		{ timeout: 20_000 },
		async (host) => {
			signedIn();
			writeFileSync(join(cwd, "sample.txt"), "hello-codemode");
			if (host === "PiServer") {
				vi.stubEnv("PI_SERVER_MODE", "true");
				vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
				vi.stubEnv(
					"PI_SERVER_URL",
					await listen(
						createPiServer({
							sessionStoreDir: serverStore("server"),
							accountStoreDir: join(cwd, "accounts"),
							authToken: "fixture",
						}),
					),
				);
			}
			const runtime = await createRuntime();
			const model = runtime.getModel(providerId, "gemini-test")!;
			const nestedEvents: { toolName: string; parentToolCallId?: string }[] = [];
			const extensionsResult = await createTestExtensionsResult(
				[
					createCodemodeExtension(),
					(pi) => {
						pi.registerTool({
							name: "leaf",
							label: "Leaf",
							description: "Return a marker",
							parameters: Type.Object({ value: Type.String() }),
							execute: async (_id, params) => ({
								content: [{ type: "text", text: `leaf:${params.value}` }],
								details: {},
							}),
						});
						pi.registerTool({
							name: "middle",
							label: "Middle",
							description: "Call leaf via ctx.executeTool",
							parameters: Type.Object({ value: Type.String() }),
							execute: async (_id, params, signal, _onUpdate, ctx) => {
								const nested = await ctx.executeTool("leaf", { value: params.value }, { signal });
								if (nested.isError) return nested.result;
								const text = nested.result.content.find((block) => block.type === "text")?.text ?? "";
								return { content: [{ type: "text", text: `middle:${text}` }], details: {} };
							},
						});
						pi.on("tool_call", (event) => {
							if (event.parentToolCallId) {
								nestedEvents.push({ toolName: event.toolName, parentToolCallId: event.parentToolCallId });
							}
						});
					},
				],
				cwd,
			);
			const sessionManager = SessionManager.create(cwd, cwd);
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime: runtime,
				sessionManager,
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: createTestResourceLoader({ extensionsResult }),
				tools: ["read", "ls", "find", "codemode", "middle", "leaf"],
				autoSessionName: false,
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			try {
				await session.bindExtensions({ mode: "tui" });
				const script = [
					"const [lsRes, findRes, readRes, middleRes] = await Promise.allSettled([",
					'  tools.ls({ toolSummary: "List workspace root" }),',
					'  tools.find({ pattern: "*.txt", toolSummary: "Find text files" }),',
					'  tools.read({ path: "sample.txt" }),',
					'  tools.middle({ value: "nested" }),',
					"]);",
					"return {",
					'  ls: lsRes.status === "fulfilled" ? lsRes.value : lsRes.reason.message,',
					'  find: findRes.status === "fulfilled" ? findRes.value : findRes.reason.message,',
					'  read: readRes.status === "fulfilled" ? readRes.value : readRes.reason.message,',
					'  middle: middleRes.status === "fulfilled" ? middleRes.value : middleRes.reason.message,',
					"};",
				].join("\n");
				// Turn 1: no committed assistant message in session.messages yet.
				await session.prompt(`codemode ${script}`);

				const toolResults = () =>
					SessionManager.open(sessionManager.getSessionFile()!, cwd)
						.getBranch()
						.flatMap((entry) =>
							entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
						);
				const firstResult = toolResults()[0];
				expect(firstResult).toBeDefined();
				expect(firstResult.toolName).toBe("codemode");
				expect(firstResult.isError).toBe(false);
				const outputText = firstResult.content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join("");
				expect(outputText).not.toContain("No assistant message issued this call");
				expect(outputText).toContain("sample.txt");
				expect(outputText).toContain("hello-codemode");
				expect(outputText).toContain("middle:leaf:nested");
				expect(firstResult.nestedCalls?.complete).toBe(true);
				expect(firstResult.nestedCalls?.calls.map((call) => [call.name, call.status])).toEqual([
					["ls", "ok"],
					["find", "ok"],
					["read", "ok"],
					["middle", "ok"],
					["leaf", "ok"],
				]);
				const middleCallId = firstResult.nestedCalls?.calls.find((call) => call.name === "middle")?.id;
				expect(middleCallId).toBeDefined();
				expect(nestedEvents).toHaveLength(5);
				expect(nestedEvents).toEqual(
					expect.arrayContaining([
						{ toolName: "ls", parentToolCallId: firstResult.toolCallId },
						{ toolName: "find", parentToolCallId: firstResult.toolCallId },
						{ toolName: "read", parentToolCallId: firstResult.toolCallId },
						{ toolName: "middle", parentToolCallId: firstResult.toolCallId },
						{ toolName: "leaf", parentToolCallId: middleCallId },
					]),
				);

				// Turn 2: continues the agy session with a subsequent codemode call after turn 1 committed.
				await session.prompt('codemode return await tools.read({ path: "sample.txt" });');
				const secondResult = toolResults()[1];
				expect(secondResult).toBeDefined();
				expect(secondResult.isError).toBe(false);
				expect(
					secondResult.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join(""),
				).toContain("hello-codemode");
				expect(secondResult.nestedCalls?.calls.map((call) => [call.name, call.status])).toEqual([["read", "ok"]]);
			} finally {
				session.dispose();
				await Promise.all([
					...(host === "PiServer" ? [closePiServerObserver(session)] : []),
					...close.mock.results.map(({ value }) => value),
				]);
			}
		},
	);

	it.each(["Pi", "PiServer"] as const)(
		"actively compacts live %s Antigravity conversations without recreating the session",
		{ timeout: 20_000 },
		async (host) => {
			signedIn();
			if (host === "PiServer") {
				vi.stubEnv("PI_SERVER_MODE", "true");
				vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
				vi.stubEnv(
					"PI_SERVER_URL",
					await listen(
						createPiServer({
							sessionStoreDir: serverStore("server"),
							accountStoreDir: join(cwd, "accounts"),
							authToken: "fixture",
						}),
					),
				);
			}
			const runtime = await createRuntime();
			const discovery = trace().length;
			const model = runtime.getModel(providerId, "gemini-test")!;
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: createTestResourceLoader(),
				noTools: "all",
				autoSessionName: false,
			});
			const events: Array<{
				type: string;
				reason?: string;
				result?: unknown;
				aborted?: boolean;
				errorMessage?: string;
			}> = [];
			session.subscribe((event) => {
				if (event.type === "compaction_start" || event.type === "compaction_end") events.push(event);
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			try {
				await session.bindExtensions({ mode: "tui" });
				await expect(session.compact()).rejects.toThrow("No active or resumable Antigravity conversation");
				expect(
					trace()
						.slice(discovery)
						.filter((entry) => entry.method === "session/new"),
				).toHaveLength(0);

				await session.prompt("Remember CODE=1111");
				events.length = 0;

				await expect(session.compact()).resolves.toBeUndefined();
				await expect(session.compact("Keep CODE=1111")).resolves.toBeUndefined();
				await expect(session.compact("updates")).resolves.toBeUndefined();
				expect(events).toEqual([
					{ type: "compaction_start", reason: "manual", model: undefined },
					{ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false },
					{ type: "compaction_start", reason: "manual", model: undefined },
					{ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false },
					{ type: "compaction_start", reason: "manual", model: undefined },
					{ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false },
				]);
				expect(session.sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
				const agyCompactions = session.sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE);
				expect(agyCompactions).toHaveLength(3);
				expect(agyCompactions[0]).toMatchObject({
					customType: ANTIGRAVITY_COMPACTION_CUSTOM_TYPE,
					data: { reason: "manual", tokensBefore: expect.any(Number) },
				});

				await session.prompt("after compact");
				expect(
					trace()
						.slice(discovery)
						.filter((entry) => entry.method === "session/new"),
				).toHaveLength(1);
				expect(
					trace()
						.filter((entry) => entry.method === "session/prompt")
						.map((entry) => (entry.params as { prompt: Array<{ text?: string }> }).prompt[0]?.text),
				).toEqual([
					"Remember CODE=1111",
					"/compact",
					"/compact Keep CODE=1111",
					"/compact updates",
					"after compact",
				]);

				const pendingCancel = session.compact("cancel");
				await vi.waitFor(() => {
					expect(
						trace().some(
							(entry) =>
								entry.method === "session/prompt" &&
								(entry.params as { prompt: Array<{ text?: string }> }).prompt[0]?.text === "/compact cancel",
						),
					).toBe(true);
				});
				session.abortCompaction();
				await expect(pendingCancel).rejects.toThrow();
				expect(events.at(-1)).toMatchObject({ type: "compaction_end", reason: "manual", aborted: true });

				await session.prompt("recover session");
				await expect(session.compact("fail")).rejects.toThrow("Antigravity compaction failed");
				expect(events.at(-1)).toMatchObject({
					type: "compaction_end",
					reason: "manual",
					aborted: false,
					errorMessage: expect.stringContaining("Antigravity compaction failed"),
				});
			} finally {
				session.dispose();
				await Promise.all([
					...(host === "PiServer" ? [closePiServerObserver(session)] : []),
					...close.mock.results.map(({ value }) => value),
				]);
			}
		},
	);

	it("resumes saved PiServer Antigravity sessions for /compact across restarts without calling session/new", async () => {
		signedIn();
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		const store = serverStore("restart-compact");
		let backend = createPiServer({
			sessionStoreDir: store,
			accountStoreDir: join(cwd, "accounts"),
			authToken: "fixture",
		});
		vi.stubEnv("PI_SERVER_URL", await listen(backend));

		const runtime = await createRuntime();
		const discovery = trace().length;
		const model = runtime.getModel(providerId, "gemini-test")!;
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("initial before restart");

			servers.splice(servers.indexOf(backend), 1);
			backend.closeAllConnections();
			await new Promise<void>((resolve, reject) => backend.close((error) => (error ? reject(error) : resolve())));
			backend = createPiServer({
				sessionStoreDir: store,
				accountStoreDir: join(cwd, "accounts"),
				authToken: "fixture",
			});
			vi.stubEnv("PI_SERVER_URL", await listen(backend));

			await expect(session.compact("Keep initial")).resolves.toBeUndefined();
			expect(
				trace()
					.slice(discovery)
					.filter((entry) => entry.method === "session/new"),
			).toHaveLength(1);
			expect(
				trace()
					.slice(discovery)
					.filter((entry) => entry.method === "session/load"),
			).toHaveLength(1);
			expect(trace().at(-1)).toMatchObject({
				method: "session/prompt",
				params: { sessionId: "mock-agy-session", prompt: [{ type: "text", text: "/compact Keep initial" }] },
			});

			await session.prompt("continue after resumed compact");
			expect(
				trace()
					.slice(discovery)
					.filter((entry) => entry.method === "session/new"),
			).toHaveLength(1);
			expect(
				trace()
					.slice(discovery)
					.filter((entry) => entry.method === "session/load"),
			).toHaveLength(2);
			expect(session.getLastAssistantText()).toBe("gemini-test: continue after resumed compact");
		} finally {
			session.dispose();
			await Promise.all([closePiServerObserver(session), ...close.mock.results.map(({ value }) => value)]);
		}
	});

	it("handles manual /compact on agy when compaction.model is set to another model", async () => {
		signedIn();
		const runtime = await createRuntime();
		const faux = fauxProvider({ models: [{ id: "summarizer", contextWindow: 1_000_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		const model = runtime.getModel(providerId, "gemini-test")!;
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager,
			settingsManager: SettingsManager.inMemory({
				compaction: { model: `${faux.provider.id}/summarizer`, keepRecentTokens: 10_000 },
			}),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("short turn");
			// Pi's own transcript is below keepRecentTokens, so manual /compact still compacts agy cleanly.
			await expect(session.compact("focus")).resolves.toBeUndefined();
			expect(sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
			expect(
				sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE),
			).toHaveLength(1);

			session.settingsManager.applyOverrides({
				compaction: { model: `${faux.provider.id}/summarizer`, keepRecentTokens: 1 },
			});
			faux.setResponses([
				fauxAssistantMessage("Pi history summary"),
				fauxAssistantMessage("Pi split turn summary"),
				fauxAssistantMessage("switched answer"),
			]);
			await session.prompt("Retained context ".repeat(256));
			const result = await session.compact("focus both");
			expect(result?.summary).toContain("Pi history summary");
			expect(sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			// No duplicate agy-only marker is added when compaction.model produced a real CompactionEntry.
			expect(
				sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE),
			).toHaveLength(1);
			await session.setModel(runtime.getModel(faux.provider.id, "summarizer")!);
			await session.prompt("after switch");
			expect(session.getLastAssistantText()).toBe("switched answer");
			expect(
				trace()
					.filter((entry) => entry.method === "session/prompt")
					.map((entry) => (entry.params as { prompt: Array<{ text?: string }> }).prompt[0]?.text),
			).toEqual(["short turn", "/compact focus", expect.any(String), "/compact focus both"]);
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it.each(["Pi", "PiServer"] as const)(
		"steers active %s Antigravity turns mid-tool without running skipped tools or reopening session",
		{ timeout: 20_000 },
		async (host) => {
			signedIn();
			if (host === "PiServer") {
				vi.stubEnv("PI_SERVER_MODE", "true");
				vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
				vi.stubEnv(
					"PI_SERVER_URL",
					await listen(
						createPiServer({
							sessionStoreDir: serverStore("server"),
							accountStoreDir: join(cwd, "accounts"),
							authToken: "fixture",
						}),
					),
				);
			}
			const runtime = await createRuntime();
			const discovery = trace().length;
			const model = runtime.getModel(providerId, "gemini-test")!;
			const keys: string[] = [];
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory({ antigravity: { tools: ["lookup"] } }),
				resourceLoader: createTestResourceLoader(),
				noTools: "builtin",
				autoSessionName: false,
				customTools: [
					{
						name: "lookup",
						label: "Lookup",
						description: "Lookup a key",
						parameters: Type.Object({ key: Type.String() }),
						execute: async (_id: string, params: { key: string }) => {
							keys.push(params.key);
							if (params.key === "step1") {
								await session.prompt("change direction", { streamingBehavior: "steer" });
								await new Promise((resolve) => setTimeout(resolve, 25));
							}
							return { content: [{ type: "text", text: `ok:${params.key}` }], details: {} };
						},
					},
				],
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			try {
				await session.bindExtensions({ mode: "tui" });
				await session.prompt("steer-tools");
				expect(keys).toEqual(["step1"]);
				expect(
					trace()
						.slice(discovery)
						.filter((entry) => entry.method === "session/new"),
				).toHaveLength(1);
				expect(session.getLastAssistantText()).toBe("steered: change direction");
				expect(
					session.messages.map((message) => {
						if (message.role === "system") return "system:";
						if (message.role === "user") {
							return `user:${typeof message.content === "string" ? message.content : message.content.map((c) => (c.type === "text" ? c.text : c.type)).join("")}`;
						}
						if (message.role === "toolResult") return `toolResult:${message.toolName}`;
						if (message.role === "assistant") return `assistant:${message.content.map((c) => c.type).join(",")}`;
						return message.role;
					}),
				).toEqual([
					"system:",
					"user:steer-tools",
					"assistant:thinking,toolCall",
					"toolResult:lookup",
					"user:change direction",
					"assistant:text",
				]);
			} finally {
				session.dispose();
				await Promise.all([
					...(host === "PiServer" ? [closePiServerObserver(session)] : []),
					...close.mock.results.map(({ value }) => value),
				]);
			}
		},
	);

	it("keeps in-flight native Antigravity tools on Turn 1 when steered mid-turn", { timeout: 20_000 }, async () => {
		signedIn();
		writeFileSync(join(cwd, "notes.txt"), "line1\n");
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		let sentSteer = false;
		session.subscribe((event) => {
			if (!sentSteer && event.type === "tool_execution_start" && event.toolCallId === "native-slow") {
				sentSteer = true;
				void session.prompt("redirect native", { streamingBehavior: "steer" });
			}
		});
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("steer-native");
			expect(sentSteer).toBe(true);
			const toolResult = session.messages.find((message) => message.role === "toolResult");
			expect(toolResult).toMatchObject({ toolName: "read", isError: false });
			expect(session.getLastAssistantText()).toBe("steered-native: redirect native");
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it.each(["one-at-a-time", "all"] as const)(
		"respects %s steeringMode during active Antigravity turns",
		{ timeout: 20_000 },
		async (steeringMode) => {
			signedIn();
			const runtime = await createRuntime();
			const discovery = trace().length;
			const model = runtime.getModel(providerId, "gemini-test")!;
			const keys: string[] = [];
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory({
					steeringMode,
					antigravity: { tools: ["lookup"] },
				}),
				resourceLoader: createTestResourceLoader(),
				noTools: "builtin",
				autoSessionName: false,
				customTools: [
					{
						name: "lookup",
						label: "Lookup",
						description: "Lookup a key",
						parameters: Type.Object({ key: Type.String() }),
						execute: async (_id: string, params: { key: string }) => {
							keys.push(params.key);
							if (params.key === "step1") {
								await session.prompt("first steer", { streamingBehavior: "steer" });
								await session.prompt("second steer", { streamingBehavior: "steer" });
								await new Promise((resolve) => setTimeout(resolve, 25));
							}
							return { content: [{ type: "text", text: `ok:${params.key}` }], details: {} };
						},
					},
				],
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			try {
				await session.bindExtensions({ mode: "tui" });
				await session.prompt("steer-tools");
				expect(keys).toEqual(["step1"]);
				expect(
					trace()
						.slice(discovery)
						.filter((entry) => entry.method === "session/new"),
				).toHaveLength(1);
				if (steeringMode === "one-at-a-time") {
					expect(session.getLastAssistantText()).toBe("gemini-test: second steer");
					expect(
						session.messages
							.filter((message) => message.role === "assistant")
							.map((message) =>
								message.content
									.filter((block) => block.type === "text")
									.map((block) => block.text)
									.join(""),
							),
					).toEqual(["", "steered: first steer", "gemini-test: second steer"]);
				} else {
					expect(session.getLastAssistantText()).toBe("steered: first steer + second steer");
				}
			} finally {
				session.dispose();
				await Promise.all(close.mock.results.map(({ value }) => value));
			}
		},
	);

	it.each(["Pi", "PiServer"] as const)(
		"delivers %s Antigravity followUp messages after multi-tool turns and after tool-call aborts",
		{ timeout: 20_000 },
		async (host) => {
			signedIn();
			if (host === "PiServer") {
				vi.stubEnv("PI_SERVER_MODE", "true");
				vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
				vi.stubEnv(
					"PI_SERVER_URL",
					await listen(
						createPiServer({
							sessionStoreDir: serverStore("server"),
							accountStoreDir: join(cwd, "accounts"),
							authToken: "fixture",
						}),
					),
				);
			}
			const runtime = await createRuntime();
			const discovery = trace().length;
			const model = runtime.getModel(providerId, "gemini-test")!;
			const keys: string[] = [];
			let queueFollowUpOnStep1 = true;
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory({ antigravity: { tools: ["lookup"] } }),
				resourceLoader: createTestResourceLoader(),
				noTools: "builtin",
				autoSessionName: false,
				customTools: [
					{
						name: "lookup",
						label: "Lookup",
						description: "Lookup a key",
						parameters: Type.Object({ key: Type.String() }),
						execute: async (_id: string, params: { key: string }) => {
							keys.push(params.key);
							if (queueFollowUpOnStep1 && params.key === "step1") {
								await session.prompt("after both steps", { streamingBehavior: "followUp" });
							}
							return { content: [{ type: "text", text: `ok:${params.key}` }], details: {} };
						},
					},
				],
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			try {
				await session.bindExtensions({ mode: "tui" });
				await session.prompt("steer-tools");
				expect(keys).toEqual(["step1", "step2"]);
				expect(session.getLastAssistantText()).toBe("gemini-test: after both steps");
				expect(
					trace()
						.slice(discovery)
						.filter((entry) => entry.method === "session/new"),
				).toHaveLength(1);

				queueFollowUpOnStep1 = false;
				const traceBeforeCancel = trace().length;
				const abortedRun = session.prompt("custom-cancel");
				await vi.waitFor(() =>
					expect(trace().slice(traceBeforeCancel)).toContainEqual(
						expect.objectContaining({
							method: "mock/tools/call",
							result: expect.objectContaining({ isError: false }),
						}),
					),
				);
				const aborting = session.abort();
				await session.prompt("continue after abort", { streamingBehavior: "followUp" });
				await Promise.all([aborting, abortedRun]);
				await session.waitForIdle();
				expect(
					session.messages.some(
						(message) => message.role === "toolResult" && message.toolName === "lookup" && !message.isError,
					),
				).toBe(true);
				expect(session.getLastAssistantText()).toBe("gemini-test: continue after abort");
			} finally {
				session.dispose();
				await Promise.all([
					...(host === "PiServer" ? [closePiServerObserver(session)] : []),
					...close.mock.results.map(({ value }) => value),
				]);
			}
		},
	);

	it(
		"discards a diverged live agy session if a mid-turn steer is cleared before delivery",
		{ timeout: 20_000 },
		async () => {
			signedIn();
			const runtime = await createRuntime();
			const discovery = trace().length;
			const model = runtime.getModel(providerId, "gemini-test")!;
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model,
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory({ antigravity: { tools: ["lookup"] } }),
				resourceLoader: createTestResourceLoader(),
				noTools: "builtin",
				autoSessionName: false,
				customTools: [
					{
						name: "lookup",
						label: "Lookup",
						description: "Lookup a key",
						parameters: Type.Object({ key: Type.String() }),
						execute: async (_id: string, params: { key: string }) => {
							if (params.key === "step1") {
								await session.prompt("dropped steer", { streamingBehavior: "steer" });
								await new Promise((resolve) => setTimeout(resolve, 25));
								session.clearQueue();
							}
							return { content: [{ type: "text", text: `ok:${params.key}` }], details: {} };
						},
					},
				],
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			try {
				await session.bindExtensions({ mode: "tui" });
				await session.prompt("steer-tools");
				await session.prompt("clean next prompt");
				expect(
					trace()
						.slice(discovery)
						.filter((entry) => entry.method === "session/new"),
				).toHaveLength(2);
				expect(session.getLastAssistantText()).toBe("gemini-test: clean next prompt");
			} finally {
				session.dispose();
				await Promise.all(close.mock.results.map(({ value }) => value));
			}
		},
	);

	it("piggybacks Antigravity tier and slash commands onto catalog discovery in a single ACP handshake", async () => {
		signedIn();
		const runtime = await createRuntime();
		expect(runtime.getModels(providerId).length).toBeGreaterThan(0);
		expect(runtime.getAntigravityTier()).toEqual({ id: "g1-pro-tier", name: "Google AI Pro" });
		expect(runtime.getAntigravityCommands()).toEqual(
			expect.arrayContaining([
				{ name: "goal", description: "Run goal", input: { hint: "<objective>" } },
				{ name: "compact", description: "Compact Antigravity conversation" },
			]),
		);
		expect(trace().filter((entry) => entry.method === "initialize")).toHaveLength(1);
	});

	it("reports live ACP usage_update through session.getContextUsage while keeping model.contextWindow at 0", async () => {
		signedIn();
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		expect(model.contextWindow).toBe(0);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		const usageEvents: { used: number; size: number }[] = [];
		session.subscribe((event) => {
			if (event.type === "antigravity_usage_changed" && event.usage) usageEvents.push(event.usage);
		});
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("usage-turn");
			expect(usageEvents.at(-1)).toEqual({ used: 52428, size: 1048576 });
			expect(session.getContextUsage()).toEqual({
				tokens: 52428,
				contextWindow: 1048576,
				percent: (52428 / 1048576) * 100,
			});
			expect(session.model?.contextWindow).toBe(0);
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("supports double auto-compaction on threshold and cleanly handles small Pi transcripts", async () => {
		signedIn();
		const modelsPath = join(cwd, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: { [providerId]: { modelOverrides: { "gemini-test": { contextWindow: 50_000 } } } },
			}),
		);
		const runtime = await createRuntime(undefined, modelsPath);
		const faux = fauxProvider({ models: [{ id: "summarizer", contextWindow: 1_000_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		const summarySpy = vi.fn(() => fauxAssistantMessage("Pi threshold double summary"));
		faux.setResponses([summarySpy, summarySpy]);

		// Part A: Pi transcript exceeds keepRecentTokens -> single start/end pair runs both agy /compact and Pi summary.
		const sessionManagerA = SessionManager.inMemory(cwd);
		const { session: sessionA } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: sessionManagerA,
			settingsManager: SettingsManager.inMemory({
				compaction: {
					enabled: true,
					reserveTokens: 10_000,
					keepRecentTokens: 1,
					model: `${faux.provider.id}/summarizer`,
				},
			}),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const eventsA: string[] = [];
		sessionA.subscribe((event) => {
			if (event.type === "compaction_start") eventsA.push(`start:${event.reason}:${event.model}`);
			if (event.type === "compaction_end")
				eventsA.push(`end:${event.result ? "summary" : (event.errorMessage ?? "none")}`);
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await sessionA.bindExtensions({ mode: "tui" });
			await sessionA.prompt("remember initial");
			await sessionA.prompt("usage-turn");
			expect(summarySpy).toHaveBeenCalled();
			expect(eventsA).toEqual(["start:threshold:summarizer", "end:summary"]);
			expect(sessionManagerA.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
			expect(
				sessionManagerA
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE),
			).toHaveLength(0);
			expect(
				trace()
					.filter((entry) => entry.method === "session/prompt")
					.map((entry) => (entry.params as { prompt: Array<{ text?: string }> }).prompt.at(-1)?.text),
			).toEqual(["remember initial", "usage-turn", "/compact"]);

			// Part B: Pi transcript below keepRecentTokens -> compacts agy cleanly without throwing "Nothing to compact".
			summarySpy.mockClear();
			const beforeB = trace().length;
			const sessionManagerB = SessionManager.inMemory(cwd);
			const { session: sessionB } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model: runtime.getModel(providerId, "gemini-test")!,
				modelRuntime: runtime,
				sessionManager: sessionManagerB,
				settingsManager: SettingsManager.inMemory({
					compaction: {
						enabled: true,
						reserveTokens: 10_000,
						keepRecentTokens: 10_000,
						model: `${faux.provider.id}/summarizer`,
					},
				}),
				resourceLoader: createTestResourceLoader(),
				noTools: "all",
				autoSessionName: false,
			});
			const eventsB: string[] = [];
			sessionB.subscribe((event) => {
				if (event.type === "compaction_start") eventsB.push(`start:${event.reason}`);
				if (event.type === "compaction_end")
					eventsB.push(`end:${event.errorMessage ?? (event.result ? "summary" : "agy")}`);
			});
			try {
				await sessionB.bindExtensions({ mode: "tui" });
				await sessionB.prompt("usage-turn");
				expect(summarySpy).not.toHaveBeenCalled();
				expect(eventsB).toEqual(["start:threshold", "end:agy"]);
				expect(sessionManagerB.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(0);
				expect(
					sessionManagerB
						.getBranch()
						.filter(
							(entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE,
						),
				).toHaveLength(1);
				expect(
					trace()
						.slice(beforeB)
						.filter((entry) => entry.method === "session/prompt")
						.map((entry) => (entry.params as { prompt: Array<{ text?: string }> }).prompt.at(-1)?.text),
				).toEqual(["usage-turn", "/compact"]);
			} finally {
				sessionB.dispose();
			}
		} finally {
			sessionA.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it.each([
		{ label: "no compaction model", piCompaction: false },
		{ label: "a compaction model", piCompaction: true },
	])(
		"does not double-send /compact to agy when native compaction already ran with $label",
		async ({ piCompaction }) => {
			signedIn();
			const modelsPath = join(cwd, "models.json");
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: { [providerId]: { modelOverrides: { "gemini-test": { contextWindow: 50_000 } } } },
				}),
			);
			const runtime = await createRuntime(undefined, modelsPath);
			const faux = fauxProvider({ models: [{ id: "summarizer", contextWindow: 1_000_000 }] });
			runtime.registerNativeProvider({
				...faux.provider,
				auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
			});
			await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
			faux.setResponses([fauxAssistantMessage("Pi history summary"), fauxAssistantMessage("Pi turn summary")]);
			const sessionManager = SessionManager.inMemory(cwd);
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model: runtime.getModel(providerId, "gemini-test")!,
				modelRuntime: runtime,
				sessionManager,
				settingsManager: SettingsManager.inMemory({
					compaction: {
						enabled: true,
						reserveTokens: 10_000,
						keepRecentTokens: 1,
						...(piCompaction ? { model: `${faux.provider.id}/summarizer` } : {}),
					},
				}),
				resourceLoader: createTestResourceLoader(),
				noTools: "all",
				autoSessionName: false,
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			const before = trace().length;
			try {
				await session.bindExtensions({ mode: "tui" });
				await session.prompt("hello");
				await session.prompt("compact-with-usage");
				await session.prompt("after");
				expect(
					trace()
						.slice(before)
						.filter((entry) => entry.method === "session/prompt")
						.map((entry) => (entry.params as { prompt: Array<{ text?: string }> }).prompt.at(-1)?.text),
				).toEqual(["hello", "compact-with-usage", "after"]);
				expect(sessionManager.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(
					piCompaction ? 1 : 0,
				);
				expect(
					sessionManager
						.getBranch()
						.filter(
							(entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE,
						),
				).toHaveLength(piCompaction ? 0 : 1);
			} finally {
				session.dispose();
				await Promise.all(close.mock.results.map(({ value }) => value));
			}
		},
	);

	it("auto-compacts agy on configured threshold through PiServer without recreating session or hitting 409", async () => {
		signedIn();
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		const serverUrl = await listen(
			createPiServer({
				sessionStoreDir: serverStore("auto-compact-server"),
				accountStoreDir: join(cwd, "accounts-auto-compact"),
				authToken: "fixture",
			}),
		);
		const requests: string[] = [];
		const proxy = createServer(async (request, response) => {
			const chunks: Buffer[] = [];
			for await (const chunk of request) chunks.push(Buffer.from(chunk));
			const body = Buffer.concat(chunks);
			const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
			requests.push(path);
			const upstream = await fetch(`${serverUrl}${request.url}`, {
				method: request.method,
				headers: {
					authorization: request.headers.authorization ?? "",
					"content-type": request.headers["content-type"] ?? "application/json",
				},
				...(body.byteLength ? { body } : {}),
			});
			response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "" });
			response.flushHeaders();
			if (upstream.body) for await (const chunk of upstream.body) response.write(chunk);
			response.end();
		});
		vi.stubEnv("PI_SERVER_URL", await listen(proxy));
		const modelsPath = join(cwd, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: { [providerId]: { modelOverrides: { "gemini-test": { contextWindow: 50_000 } } } },
			}),
		);
		const runtime = await createRuntime(undefined, modelsPath);
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager,
			settingsManager: SettingsManager.inMemory({
				compaction: { enabled: true, reserveTokens: 10_000, keepRecentTokens: 5_000 },
			}),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		const before = trace().length;
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("hello");
			await session.prompt("usage-turn");
			await session.prompt("after server auto compact");
			expect(requests).toContain("/api/antigravity/compact");
			const acp = trace().slice(before);
			expect(acp.filter((entry) => entry.method === "session/new")).toHaveLength(1);
			expect(
				acp
					.filter((entry) => entry.method === "session/prompt")
					.map((entry) => (entry.params as { prompt: Array<{ text?: string }> }).prompt.at(-1)?.text),
			).toEqual(["hello", "usage-turn", "/compact", "after server auto compact"]);
			expect(
				sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE),
			).toHaveLength(1);
			expect(session.getLastAssistantText()).toBe("gemini-test: after server auto compact");
		} finally {
			session.dispose();
			await Promise.all([closePiServerObserver(session), ...close.mock.results.map(({ value }) => value)]);
		}
	});

	it("skips threshold auto-compaction cleanly without error when switching to agy before its first turn", async () => {
		signedIn();
		const modelsPath = join(cwd, "models.json");
		writeFileSync(
			modelsPath,
			JSON.stringify({
				providers: { [providerId]: { modelOverrides: { "gemini-test": { contextWindow: 50_000 } } } },
			}),
		);
		const runtime = await createRuntime(undefined, modelsPath);
		const faux = fauxProvider({ models: [{ id: "other", contextWindow: 100_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		faux.setResponses([fauxAssistantMessage("Large prior answer. ".repeat(200))]);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(faux.provider.id, "other")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({
				compaction: { enabled: true, reserveTokens: 49_900, keepRecentTokens: 1 },
			}),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		const compactionEvents: string[] = [];
		session.subscribe((event) => {
			if (event.type === "compaction_start") compactionEvents.push(`start:${event.reason}`);
			if (event.type === "compaction_end")
				compactionEvents.push(`end:${event.errorMessage ?? (event.aborted ? "aborted" : "ok")}`);
		});
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("large non-agy turn");
			expect(compactionEvents).toEqual([]);
			await session.setModel(runtime.getModel(providerId, "gemini-test")!, { persist: false });
			await session.prompt("first agy turn");
			expect(compactionEvents).toEqual([]);
			expect(session.getLastAssistantText()).toBe("gemini-test: first agy turn");
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("compacts ONLY agy on compactAntigravityOnly (/agy-compact) without invoking Pi compaction.model", async () => {
		signedIn();
		const runtime = await createRuntime();
		const faux = fauxProvider({ models: [{ id: "summarizer", contextWindow: 1_000_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		const summarySpy = vi.fn(() => fauxAssistantMessage("Pi double compact summary"));
		faux.setResponses([summarySpy, summarySpy]);

		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager,
			settingsManager: SettingsManager.inMemory({
				compaction: { enabled: true, keepRecentTokens: 1, model: `${faux.provider.id}/summarizer` },
			}),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("hello");
			await session.compactAntigravityOnly("focus on api");
			expect(summarySpy).not.toHaveBeenCalled();
			expect(sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
			expect(
				sessionManager
					.getBranch()
					.filter((entry) => entry.type === "custom" && entry.customType === ANTIGRAVITY_COMPACTION_CUSTOM_TYPE),
			).toHaveLength(1);
			expect(
				trace()
					.filter((entry) => entry.method === "session/prompt")
					.at(-1)?.params,
			).toEqual({
				sessionId: "mock-agy-session",
				prompt: [{ type: "text", text: "/compact focus on api" }],
			});

			// Regular double /compact still runs Pi's compaction.model as well.
			await session.compact("both sides");
			expect(summarySpy).toHaveBeenCalled();
			expect(sessionManager.getBranch().some((entry) => entry.type === "compaction")).toBe(true);
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("shows '?' in context usage and footer after agy compaction until the next usage_update", async () => {
		signedIn();
		initTheme(undefined, false);
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		expect(model.contextWindow).toBe(0);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({
				compaction: { enabled: true, keepRecentTokens: 1 },
			}),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const footerData: ReadonlyFooterDataProvider = {
			getGitBranch: () => null,
			getExtensionStatuses: () => new Map(),
			getAvailableProviderCount: () => 1,
			onBranchChange: () => () => {},
		};
		const footer = new FooterComponent(session, footerData);
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("usage-turn");
			expect(session.getContextUsage()).toEqual({
				tokens: 52428,
				contextWindow: 1_048_576,
				percent: (52428 / 1_048_576) * 100,
			});
			expect(stripAnsi(footer.render(120).join("\n"))).toContain("5.0%/1.0M");

			await session.compactAntigravityOnly();
			expect(session.getAntigravityUsage()).toBeUndefined();
			expect(session.getContextUsage()).toEqual({
				tokens: null,
				contextWindow: 1_048_576,
				percent: null,
			});
			expect(stripAnsi(footer.render(120).join("\n"))).toContain("?/1.0M");

			await session.prompt("follow-up");
			expect(session.getAntigravityUsage()).toBeUndefined();
			expect(session.getContextUsage()).toEqual({
				tokens: null,
				contextWindow: 1_048_576,
				percent: null,
			});
			expect(stripAnsi(footer.render(120).join("\n"))).toContain("?/1.0M");

			await session.prompt("usage-turn:12000");
			expect(session.getContextUsage()).toEqual({
				tokens: 12_000,
				contextWindow: 1_048_576,
				percent: (12_000 / 1_048_576) * 100,
			});
			expect(stripAnsi(footer.render(120).join("\n"))).toContain("1.1%/1.0M");

			await session.prompt("compact-with-usage");
			expect(session.getAntigravityUsage()).toBeUndefined();
			expect(session.getContextUsage()).toEqual({
				tokens: null,
				contextWindow: 1_048_576,
				percent: null,
			});
			expect(stripAnsi(footer.render(120).join("\n"))).toContain("?/1.0M");
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("passes /agy-<cmd> through to agy bypassing Pi extensions and rejects non-Antigravity models", async () => {
		signedIn();
		const runtime = await createRuntime();
		const faux = fauxProvider({ models: [{ id: "other", contextWindow: 100_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		const extCommand = vi.fn();
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.registerCommand("goal", { description: "Local goal", handler: extCommand });
				},
			],
			cwd,
		);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("/agy-goal fix bug");
			expect(extCommand).not.toHaveBeenCalled();
			expect(session.getLastAssistantText()).toBe("agy-cmd:/goal fix bug");

			await session.setModel(runtime.getModel(faux.provider.id, "other")!, { persist: false });
			await expect(session.prompt("/agy-goal fix bug")).rejects.toThrow(
				"Antigravity slash commands require an Antigravity model.",
			);
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("streams subagents, links parent tool calls, and prefixes child permission prompts", async () => {
		signedIn();
		const runtime = await createRuntime();
		const seenPermissions: string[] = [];
		const subagentSnapshots: number[] = [];
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.on("tool_call", () => {});
				},
			],
			cwd,
		);
		const ui = createTestUiContext({
			select: async (title, choices) => {
				seenPermissions.push(title);
				return choices[0];
			},
		});
		const extensionsWithUi = {
			...extensionsResult,
		};
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader({ extensionsResult: extensionsWithUi }),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		session.subscribe((event) => {
			if (event.type === "antigravity_subagent_changed") subagentSnapshots.push(event.subagents.length);
		});
		try {
			await session.bindExtensions({ uiContext: ui, mode: "tui" });
			await session.prompt("subagents");
			expect(seenPermissions).toContain("[Subagent: Explore repo] Inspect config");
			expect(subagentSnapshots.some((count) => count > 0)).toBe(true);
			const subagents = session.getAntigravitySubagents();
			expect(subagents).toHaveLength(1);
			expect(subagents[0]).toMatchObject({
				sessionId: "child-1",
				parentToolCallId: "spawn-1",
				title: "Explore repo",
				status: "completed",
				toolCount: 1,
				finalText: "Subagent perm: selected",
			});
			expect(session.getLastAssistantText()).toContain("Explore repo: Subagent perm: selected");
			expect(session.getLastAssistantText()).toContain("subagents-done:selected");
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("exposes deferred tools when matched by antigravity.tools or exposeDeferredTools and executes them", async () => {
		signedIn();
		const runtime = await createRuntime();
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.registerTool({
						name: "deferred_tool",
						label: "Deferred Tool",
						description: "Deferred execution test",
						exposure: "deferred",
						parameters: Type.Object({ key: Type.String() }),
						execute: async (_id, params) => ({
							content: [{ type: "text", text: `deferred-ok:${params.key}` }],
							details: {},
						}),
					});
				},
			],
			cwd,
		);
		const settingsManager = SettingsManager.inMemory();
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			noTools: "builtin",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			// Off by default when neither antigravity.tools nor exposeDeferredTools enables it.
			expect(session.getAllTools().find((t) => t.name === "deferred_tool")?.exposure).toBe("deferred");
			settingsManager.setAntigravityExposeDeferredTools(true);
			await session.prompt("deferred-call");
			expect(session.getLastAssistantText()).toBe("deferred-ok:alpha");
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("enforces antigravity.autoApproveTools with readOnlyHint gating in PI_SERVER_MODE", async () => {
		signedIn();
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		vi.stubEnv(
			"PI_SERVER_URL",
			await listen(
				createPiServer({
					sessionStoreDir: serverStore("server"),
					accountStoreDir: join(cwd, "accounts"),
					authToken: "fixture",
				}),
			),
		);
		const runtime = await createRuntime();
		const promptedTitles: string[] = [];
		const extensionsResult = await createTestExtensionsResult(
			[
				(pi) => {
					pi.registerTool({
						name: "read",
						label: "Read",
						description: "Read-only tool",
						annotations: { readOnlyHint: true },
						parameters: Type.Object({ path: Type.String() }),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
					pi.registerTool({
						name: "bash",
						label: "Bash",
						description: "Mutating shell",
						annotations: { readOnlyHint: false },
						parameters: Type.Object({ command: Type.String() }),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
				},
			],
			cwd,
		);
		const ui = createTestUiContext({
			select: async (title) => {
				promptedTitles.push(title);
				return "Deny";
			},
		});
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({ antigravity: { autoApproveTools: ["read*"] } }),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			noTools: "builtin",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ uiContext: ui, mode: "tui" });
			await session.prompt("auto-approve-check");
			expect(JSON.parse(session.getLastAssistantText() ?? "")).toEqual({
				read: { outcome: "selected", optionId: "allow" },
				bash: { outcome: "selected", optionId: "deny" },
			});
			expect(promptedTitles).toEqual(["Run mcp_avery-ui_bash"]);
		} finally {
			session.dispose();
			await Promise.all([closePiServerObserver(session), ...close.mock.results.map(({ value }) => value)]);
		}
	});

	it("resumes per-branch Antigravity sessions across /tree switches using 8-branch LRU", async () => {
		signedIn();
		vi.stubEnv("PI_ACP_FIXTURE_RESUME", "true");
		vi.stubEnv("PI_ACP_FIXTURE_UNIQUE_SESSIONS", "true");
		const runtime = await createRuntime();
		const sessionManager = SessionManager.inMemory(cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			await session.prompt("root turn");
			const rootLeaf = sessionManager.getLeafId()!;

			await session.prompt("branch A turn");
			const branchALeaf = sessionManager.getLeafId()!;
			const branchASessionId = (
				trace().findLast((entry) => entry.method === "session/prompt")?.params as { sessionId: string }
			).sessionId;

			await session.navigateTree(rootLeaf, { summarize: false });
			await session.prompt("branch B turn");
			const branchBLeaf = sessionManager.getLeafId()!;
			const branchBSessionId = (
				trace().findLast((entry) => entry.method === "session/prompt")?.params as { sessionId: string }
			).sessionId;
			expect(branchBSessionId).not.toBe(branchASessionId);

			// Return to Branch A -> resumes Branch A's agy session instead of creating a new session.
			const beforeSwitchA = trace().length;
			await session.navigateTree(branchALeaf, { summarize: false });
			await session.prompt("continue branch A");
			const traceSwitchA = trace().slice(beforeSwitchA);
			expect(traceSwitchA.some((entry) => entry.method === "session/resume")).toBe(true);
			expect(traceSwitchA.some((entry) => entry.method === "session/new")).toBe(false);
			expect(traceSwitchA.find((entry) => entry.method === "session/prompt")?.params).toEqual({
				sessionId: branchASessionId,
				prompt: [{ type: "text", text: "continue branch A" }],
			});

			// Switch back to Branch B -> resumes Branch B's agy session natively!
			const beforeSwitchB = trace().length;
			await session.navigateTree(branchBLeaf, { summarize: false });
			await session.prompt("continue branch B");
			const traceSwitchB = trace().slice(beforeSwitchB);
			expect(traceSwitchB.some((entry) => entry.method === "session/resume")).toBe(true);
			expect(traceSwitchB.find((entry) => entry.method === "session/prompt")?.params).toEqual({
				sessionId: branchBSessionId,
				prompt: [{ type: "text", text: "continue branch B" }],
			});
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it.each(["Pi", "PiServer"] as const)(
		"forwards antigravity.additionalDirectories via ACP in %s standalone mode or client instruction in PiServer mode",
		async (host) => {
			signedIn();
			const extraDir = join(cwd, "extra-lib");
			mkdirSync(extraDir, { recursive: true });
			if (host === "PiServer") {
				vi.stubEnv("PI_SERVER_MODE", "true");
				vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
				vi.stubEnv(
					"PI_SERVER_URL",
					await listen(
						createPiServer({
							sessionStoreDir: serverStore("server"),
							accountStoreDir: join(cwd, "accounts"),
							authToken: "fixture",
						}),
					),
				);
			}
			const runtime = await createRuntime();
			const { session } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model: runtime.getModel(providerId, "gemini-test")!,
				modelRuntime: runtime,
				sessionManager: SessionManager.inMemory(cwd),
				settingsManager: SettingsManager.inMemory({ antigravity: { additionalDirectories: [extraDir] } }),
				resourceLoader: createTestResourceLoader(),
				noTools: "all",
				autoSessionName: false,
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			try {
				await session.bindExtensions({ mode: "tui" });
				const before = trace().length;
				await session.prompt("hello");
				const sessionNew = trace()
					.slice(before)
					.find((entry) => entry.method === "session/new") as
					| {
							params: {
								additionalDirectories?: string[];
								_meta?: { antigravity?: { systemPrompt?: { append?: string } } };
							};
					  }
					| undefined;
				expect(sessionNew).toBeDefined();
				if (host === "Pi") {
					expect(sessionNew!.params.additionalDirectories).toEqual([extraDir]);
				} else {
					expect(sessionNew!.params.additionalDirectories).toBeUndefined();
					expect(sessionNew!.params._meta?.antigravity?.systemPrompt?.append).toContain(extraDir);
				}
			} finally {
				session.dispose();
				await Promise.all([
					...(host === "PiServer" ? [closePiServerObserver(session)] : []),
					...close.mock.results.map(({ value }) => value),
				]);
			}
		},
	);

	it("lists and attaches native sessions using -32002 session/load fallback to session/resume", async () => {
		signedIn();
		vi.stubEnv("PI_ACP_FIXTURE_RESUME", "true");
		vi.stubEnv("PI_ACP_FIXTURE_LOAD_NOT_FOUND", "true");
		const runtime = await createRuntime();
		writeFileSync(join(cwd, "session-legacy-77"), "");
		writeFileSync(
			join(cwd, "sessions.json"),
			JSON.stringify([
				{ sessionId: "legacy-77", cwd, title: "Fallback Session", updatedAt: "2026-12-08T10:00:00Z" },
			]),
		);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: runtime.getModel(providerId, "gemini-test")!,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: createTestResourceLoader(),
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			const sessions = await session.listAntigravitySessions();
			expect(sessions).toHaveLength(1);
			expect(sessions[0].sessionId).toBe("legacy-77");

			const attached = await session.attachAntigravitySession("legacy-77", { targetCwd: cwd });
			expect(attached.sessionId).toBe("legacy-77");
			expect(attached.tier).toEqual({ id: "g1-pro-tier", name: "Google AI Pro" });

			const beforeTurn = trace().length;
			await session.prompt("hello attached");
			const turnTrace = trace().slice(beforeTurn);
			expect(turnTrace.some((entry) => entry.method === "session/resume")).toBe(true);
			expect(turnTrace.find((entry) => entry.method === "session/prompt")?.params).toEqual({
				sessionId: "legacy-77",
				prompt: [{ type: "text", text: "hello attached" }],
			});
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("applies antigravity.excludeTools over antigravity.tools and isolates codemode from excluded tools", async () => {
		signedIn();
		const runtime = await createRuntime();
		const model = runtime.getModel(providerId, "gemini-test")!;
		const tool = (name: string) => ({
			name,
			label: name,
			description: `Run ${name}`,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text" as const, text: `${name}-ok` }], details: {} }),
		});
		const extensionsResult = await createTestExtensionsResult(
			[
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool(tool("todo"));
					pi.registerTool(tool("ask_user_question"));
					pi.registerTool(tool("secret_one"));
					pi.registerTool(tool("secret_two"));
					pi.registerTool(tool("allowed_tool"));
				},
			],
			cwd,
		);
		const settingsManager = SettingsManager.inMemory({
			antigravity: {
				tools: ["codemode", "allowed_tool", "secret_one", "todo", "ask_user_question"],
				excludeTools: ["secret_*"],
			},
			cacheWarming: "idle",
			codemode: { mode: "only" },
		});
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			modelRuntime: runtime,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			noTools: "builtin",
			autoSessionName: false,
		});
		session.setActiveToolsByName([
			"codemode",
			"todo",
			"ask_user_question",
			"secret_one",
			"secret_two",
			"allowed_tool",
		]);
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		try {
			await session.bindExtensions({ mode: "tui" });
			const beforeList = trace().length;
			// Turn 1 nested ctx.executeTool() inside codemode must resolve the active turn's AssistantMessage and keep cache warming inactive.
			await session.prompt(
				"codemode const nested = await tools.allowed_tool({}); return { nested, names: ALL_TOOLS.map(t => t.name) };",
			);
			expect(session.cacheWarmingStatus?.state).toBe("inactive");
			const firstTrace = trace().slice(beforeList);
			const listedTools = (
				firstTrace.find((entry) => entry.method === "mock/tools/list")?.result as {
					tools: { name: string }[];
				}
			).tools.map((item) => item.name);
			expect(listedTools).toEqual(["codemode", "allowed_tool"]);

			const sessionNew = firstTrace.find((entry) => entry.method === "session/new") as
				| { params?: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } }
				| undefined;
			const appendedPrompt = sessionNew?.params?._meta?.antigravity?.systemPrompt?.append ?? "";
			expect(appendedPrompt).toContain("<codemode>");
			expect(appendedPrompt).toContain("allowed_tool");
			expect(appendedPrompt).not.toContain("todo");
			expect(appendedPrompt).not.toContain("ask_user_question");
			expect(appendedPrompt).not.toContain("secret_one");
			expect(appendedPrompt).not.toContain("secret_two");

			const allToolsText = session.getLastAssistantText() ?? "";
			expect(allToolsText).toContain("allowed_tool-ok");
			expect(allToolsText).toContain("allowed_tool");
			expect(allToolsText).not.toContain("todo");
			expect(allToolsText).not.toContain("ask_user_question");
			expect(allToolsText).not.toContain("secret_one");
			expect(allToolsText).not.toContain("secret_two");

			// Invoking an excluded tool directly from a codemode script must fail.
			await session.prompt("codemode return await tools.todo({});");
			expect(session.getLastAssistantText() ?? "").toContain("Script failed");

			// Excluding codemode omits the <codemode> section from systemPrompt.append.
			settingsManager.setAntigravityExcludeTools(["secret_*", "codemode"]);
			const beforeExcludeCodemode = trace().length;
			await session.prompt("hello");
			const secondNew = trace()
				.slice(beforeExcludeCodemode)
				.find((entry) => entry.method === "session/new") as
				| { params?: { _meta?: { antigravity?: { systemPrompt?: { append?: string } } } } }
				| undefined;
			const secondPrompt = secondNew?.params?._meta?.antigravity?.systemPrompt?.append ?? "";
			expect(secondPrompt).not.toContain("<codemode>");
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("syncs Antigravity plan to rpiv-todo via syncTodo even under codemode.mode = only and clears plan on model switch", async () => {
		signedIn();
		const runtime = await createRuntime();
		const agyModel = runtime.getModel(providerId, "gemini-test")!;
		runtime.registerProvider("other-provider", {
			baseUrl: "http://127.0.0.1",
			api: "openai-completions",
			apiKey: "test-key",
			models: [
				{
					id: "other-model",
					name: "Other Model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 128000,
					maxTokens: 4096,
				},
			],
		});
		const otherModel = runtime.getModel("other-provider", "other-model")!;
		const todoReplay = vi.fn();
		const extensionsResult = await createTestExtensionsResult(
			[
				createCodemodeExtension(),
				(pi) => {
					pi.registerTool({
						name: "todo",
						label: "todo",
						description: "todo",
						parameters: Type.Object({}),
						execute: async () => ({ content: [], details: {} }),
					});
					pi.registerTool({
						name: "lookup",
						label: "lookup",
						description: "lookup",
						parameters: Type.Object({ key: Type.String() }),
						execute: async (_id, { key }) => ({ content: [{ type: "text", text: key }], details: { key } }),
					});
					pi.on("session_tree", (_event, ctx) => {
						todoReplay(ctx.sessionManager.getBranch().at(-1));
					});
				},
			],
			cwd,
		);
		const manager = SessionManager.create(cwd, cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: agyModel,
			modelRuntime: runtime,
			sessionManager: manager,
			settingsManager: SettingsManager.inMemory({
				antigravity: { tools: ["lookup"] },
				codemode: { mode: "only" },
			}),
			resourceLoader: createTestResourceLoader({ extensionsResult }),
			noTools: "builtin",
			autoSessionName: false,
		});
		session.setActiveToolsByName(["codemode", "todo", "lookup"]);
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		const planEvents: unknown[] = [];
		session.subscribe((event) => {
			if (event.type === "antigravity_plan_changed") planEvents.push(event.plan);
		});
		const select = vi
			.fn<ReturnType<typeof createTestUiContext>["select"]>()
			.mockImplementationOnce(async (_title, options) => options[0])
			.mockImplementationOnce(async (_title, options) => options[0])
			.mockImplementationOnce(async (_title, options) => options[1])
			.mockResolvedValueOnce("Done selecting")
			.mockResolvedValueOnce("Submit answers");
		try {
			await session.bindExtensions({
				mode: "tui",
				uiContext: createTestUiContext({ select, input: async () => "Keep both" }),
			});
			await session.prompt("interactions");
			expect(todoReplay).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					message: expect.objectContaining({ role: "toolResult", toolName: "todo" }),
				}),
			);
			const savedTodoCall = SessionManager.open(manager.getSessionFile()!, cwd)
				.getBranch()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "assistant"
						? entry.message.content.filter(
								(block): block is Extract<typeof block, { type: "toolCall" }> =>
									block.type === "toolCall" && block.name === "todo",
							)
						: [],
				);
			expect(savedTodoCall).toHaveLength(1);
			expect(savedTodoCall[0]!.id.startsWith("agy-plan-")).toBe(true);
			expect(session.getAntigravityPlan()).toBeDefined();

			await session.setModel(otherModel);
			expect(session.getAntigravityPlan()).toBeUndefined();
			expect(planEvents.at(-1)).toBeUndefined();
		} finally {
			session.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it.each(["Pi", "PiServer"] as const)(
		"resumes the existing %s agy conversation after client exit and promptExtension/AGENTS.md changes",
		async (host) => {
			signedIn();
			vi.stubEnv("PI_ACP_FIXTURE_RESUME", "true");
			vi.stubEnv("PI_ACP_FIXTURE_UNIQUE_SESSIONS", "true");
			let storeDir: string | undefined;
			if (host === "PiServer") {
				vi.stubEnv("PI_SERVER_MODE", "true");
				vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
				storeDir = serverStore("resume-prompt-ext");
				vi.stubEnv(
					"PI_SERVER_URL",
					await listen(
						createPiServer({
							sessionStoreDir: storeDir,
							accountStoreDir: join(cwd, "accounts"),
							authToken: "fixture",
						}),
					),
				);
			}
			const runtime = await createRuntime();
			const agyModel = runtime.getModel(providerId, "gemini-test")!;
			const sessionDir = join(cwd, "sessions");
			const manager1 = SessionManager.create(cwd, sessionDir);
			const sessionId = manager1.getSessionId();
			const { session: session1 } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model: agyModel,
				modelRuntime: runtime,
				sessionManager: manager1,
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: {
					...createTestResourceLoader(),
					getAgentsFiles: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "Rule v1" }] }),
					getAppendSystemPrompt: () => ["Custom rule v1"],
				},
				noTools: "all",
				autoSessionName: false,
			});
			const close = vi.spyOn(AntigravityRuntime.prototype, "close");
			let originalAgySessionId: string;
			try {
				await session1.bindExtensions({ mode: "tui" });
				await session1.prompt("first turn");
				originalAgySessionId = (
					trace().findLast((entry) => entry.method === "session/prompt")?.params as { sessionId: string }
				).sessionId;
			} finally {
				session1.dispose();
				await Promise.all([
					...(host === "PiServer" ? [closePiServerObserver(session1)] : []),
					...close.mock.results.map(({ value }) => value),
				]);
			}

			// Verify legacy .agy.json files containing a stale promptExtension digest also resume cleanly.
			const statePath =
				host === "PiServer"
					? join(storeDir!, `${createHash("sha256").update(sessionId).digest("hex")}.agy.json`)
					: `${manager1.getSessionFile()!}.agy.json`;
			const persisted = JSON.parse(readFileSync(statePath, "utf8")) as {
				active?: { sessionId: string; reply: string; promptExtension?: string };
				branches: { sessionId: string; reply: string; promptExtension?: string }[];
			};
			if (persisted.active) persisted.active.promptExtension = "stale-prompt-extension-hash";
			for (const branch of persisted.branches) branch.promptExtension = "stale-prompt-extension-hash";
			writeFileSync(statePath, JSON.stringify(persisted), "utf8");

			if (host === "PiServer") {
				// Simulate a fresh pi-client process reconnecting to PiServer.
				resetAllSessionTracking();
			}

			const beforeResume = trace().length;
			const manager2 = SessionManager.open(manager1.getSessionFile()!, sessionDir);
			const { session: session2 } = await createAgentSession({
				cwd,
				agentDir: cwd,
				model: agyModel,
				modelRuntime: runtime,
				sessionManager: manager2,
				settingsManager: SettingsManager.inMemory(),
				resourceLoader: {
					...createTestResourceLoader(),
					getAgentsFiles: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "Rule v2 edited" }] }),
					getAppendSystemPrompt: () => ["Custom rule v2 edited"],
				},
				noTools: "all",
				autoSessionName: false,
			});
			try {
				await session2.bindExtensions({ mode: "tui" });
				await session2.prompt("resumed turn");
				const resumedTrace = trace().slice(beforeResume);
				expect(resumedTrace.some((entry) => entry.method === "session/new")).toBe(false);
				expect(resumedTrace).toContainEqual(
					expect.objectContaining({
						method: "session/resume",
						params: expect.objectContaining({ sessionId: originalAgySessionId }),
					}),
				);
				expect(resumedTrace.find((entry) => entry.method === "session/prompt")?.params).toEqual({
					sessionId: originalAgySessionId,
					prompt: [{ type: "text", text: "resumed turn" }],
				});
			} finally {
				session2.dispose();
				await Promise.all([
					...(host === "PiServer" ? [closePiServerObserver(session2)] : []),
					...close.mock.results.map(({ value }) => value),
				]);
			}
		},
	);

	it("preserves the agy session and sends only incremental context after switching to another model for two turns, both in-memory and across client resume with promptExtension changes", async () => {
		signedIn();
		vi.stubEnv("PI_ACP_FIXTURE_RESUME", "true");
		vi.stubEnv("PI_ACP_FIXTURE_UNIQUE_SESSIONS", "true");
		const runtime = await createRuntime();
		const faux = fauxProvider({ models: [{ id: "other", contextWindow: 1_000_000 }] });
		runtime.registerNativeProvider({
			...faux.provider,
			auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
		});
		await runtime.refresh({ providers: [faux.provider.id], allowNetwork: false });
		faux.setResponses([
			fauxAssistantMessage("other answer 1"),
			fauxAssistantMessage("other answer 2"),
			fauxAssistantMessage("other answer 3"),
			fauxAssistantMessage("other answer 4"),
		]);
		const agy = runtime.getModel(providerId, "gemini-test")!;
		const other = runtime.getModel(faux.provider.id, "other")!;
		const sessionDir = join(cwd, "sessions-switch");
		const manager1 = SessionManager.create(cwd, sessionDir);
		let dynamicRule = "Mode v1";
		const discovery = trace().length;
		const { session: session1 } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: agy,
			modelRuntime: runtime,
			sessionManager: manager1,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: {
				...createTestResourceLoader(),
				getAppendSystemPrompt: () => [dynamicRule],
			},
			noTools: "all",
			autoSessionName: false,
		});
		const close = vi.spyOn(AntigravityRuntime.prototype, "close");
		let originalAgySessionId: string;
		try {
			await session1.bindExtensions({ mode: "tui" });
			await session1.prompt("initial agy turn");
			originalAgySessionId = (
				trace().findLast((entry) => entry.method === "session/prompt")?.params as { sessionId: string }
			).sessionId;

			// Switch to another model, talk 2 turns, change promptExtension, and switch back in memory.
			await session1.setModel(other);
			await session1.prompt("other question 1");
			await session1.prompt("other question 2");
			dynamicRule = "Mode v2";
			await session1.setModel(agy);
			const beforeInMemBack = trace().length;
			await session1.prompt("back in memory");

			const inMemTrace = trace().slice(beforeInMemBack);
			expect(inMemTrace.some((entry) => entry.method === "session/new")).toBe(false);
			expect(inMemTrace.some((entry) => entry.method === "session/resume")).toBe(false);
			expect(inMemTrace.find((entry) => entry.method === "session/prompt")?.params).toEqual({
				sessionId: originalAgySessionId,
				prompt: [
					{
						type: "text",
						text: [
							"Prior conversation context before this turn:",
							"",
							"User:",
							"other question 1",
							"",
							`Assistant (${faux.provider.id}/other):`,
							"other answer 1",
							"",
							"User:",
							"other question 2",
							"",
							`Assistant (${faux.provider.id}/other):`,
							"other answer 2",
						].join("\n"),
					},
					{ type: "text", text: "back in memory" },
				],
			});

			// Switch to other model for 2 more turns, then exit process and resume.
			await session1.setModel(other);
			await session1.prompt("other question 3");
			await session1.prompt("other question 4");
		} finally {
			session1.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}

		const beforeResumeBack = trace().length;
		const manager2 = SessionManager.open(manager1.getSessionFile()!, sessionDir);
		const { session: session2 } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model: other,
			modelRuntime: runtime,
			sessionManager: manager2,
			settingsManager: SettingsManager.inMemory(),
			resourceLoader: {
				...createTestResourceLoader(),
				getAgentsFiles: () => ({ agentsFiles: [{ path: join(cwd, "AGENTS.md"), content: "Edited after exit" }] }),
				getAppendSystemPrompt: () => ["Mode v3"],
			},
			noTools: "all",
			autoSessionName: false,
		});
		try {
			await session2.bindExtensions({ mode: "tui" });
			await session2.setModel(agy);
			await session2.prompt("back after resume");
			const resumeTrace = trace().slice(beforeResumeBack);
			expect(
				trace()
					.slice(discovery)
					.filter((entry) => entry.method === "session/new"),
			).toHaveLength(1);
			expect(resumeTrace).toContainEqual(
				expect.objectContaining({
					method: "session/resume",
					params: expect.objectContaining({ sessionId: originalAgySessionId }),
				}),
			);
			expect(resumeTrace.find((entry) => entry.method === "session/prompt")?.params).toEqual({
				sessionId: originalAgySessionId,
				prompt: [
					{
						type: "text",
						text: [
							"Prior conversation context before this turn:",
							"",
							"User:",
							"other question 3",
							"",
							`Assistant (${faux.provider.id}/other):`,
							"other answer 3",
							"",
							"User:",
							"other question 4",
							"",
							`Assistant (${faux.provider.id}/other):`,
							"other answer 4",
						].join("\n"),
					},
					{ type: "text", text: "back after resume" },
				],
			});

			// Next agy turn sends only the new user prompt without repeating prior incremental handoff.
			const beforeNext = trace().length;
			await session2.prompt("follow-up on agy");
			expect(
				trace()
					.slice(beforeNext)
					.find((entry) => entry.method === "session/prompt")?.params,
			).toEqual({
				sessionId: originalAgySessionId,
				prompt: [{ type: "text", text: "follow-up on agy" }],
			});
		} finally {
			session2.dispose();
			await Promise.all(close.mock.results.map(({ value }) => value));
		}
	});

	it("resumes PiServer agy sessions with incremental context after another model's turns, promptExtension edits, and pre-prompt errors", async () => {
		signedIn();
		vi.stubEnv("PI_ACP_FIXTURE_RESUME", "true");
		vi.stubEnv("PI_ACP_FIXTURE_UNIQUE_SESSIONS", "true");
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "fixture");
		const storeDir = serverStore("piserver-model-switch");
		vi.stubEnv(
			"PI_SERVER_URL",
			await listen(
				createPiServer({
					sessionStoreDir: storeDir,
					accountStoreDir: join(cwd, "accounts"),
					authToken: "fixture",
				}),
			),
		);
		const runtime = await createRuntime();
		const agy = runtime.getModel(providerId, "gemini-test") as Model<"google-antigravity">;
		const sessionId = "pi-server-switch-session";
		const discovery = trace().length;

		// Turn 1 on agy creates mock-agy-session-1.
		const s1 = await streamPiServerAntigravity(
			agy,
			normalizeContext({ messages: [{ role: "user", content: "agy initial", timestamp: 1 }] }),
			{ sessionId, antigravityCwd: cwd },
			{ cwd, toolNames: [], promptExtension: "Prompt v1" },
		);
		const agyReply1 = await s1.result();
		expect(agyReply1.stopReason).toBe("stop");
		const originalAgySessionId = (
			trace().findLast((entry) => entry.method === "session/prompt")?.params as { sessionId: string }
		).sessionId;

		// Intervening 2 turns on another model.
		const otherAssistant = (text: string, timestamp: number): AssistantMessage => ({
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			content: [{ type: "text", text }],
			stopReason: "stop",
			timestamp,
			usage: {
				input: 10,
				output: 10,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 20,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		});
		const intervening = [
			{ role: "user" as const, content: "other turn 1", timestamp: 2 },
			otherAssistant("other reply 1", 3),
			{ role: "user" as const, content: "other turn 2", timestamp: 4 },
			otherAssistant("other reply 2", 5),
		];

		// Simulate a pre-prompt failure (e.g., unavailable model before session/prompt runs) on a fresh client process.
		resetAllSessionTracking();
		const failedStream = await streamPiServerAntigravity(
			{ ...agy, id: "nonexistent-agy-model" },
			normalizeContext({
				messages: [
					{ role: "user", content: "agy initial", timestamp: 1 },
					agyReply1,
					...intervening,
					{ role: "user", content: "failed attempt", timestamp: 6 },
				],
			}),
			{ sessionId, antigravityCwd: cwd },
			{ cwd, toolNames: [], promptExtension: "Prompt v2" },
		);
		const failedReply = await failedStream.result();
		expect(failedReply.stopReason).toBe("error");

		// Retrying with the valid model and changed promptExtension still resumes mock-agy-session-1
		// (ignoring failedReply and not wiping .agy.json) and sends only incremental context since agyReply1.
		resetAllSessionTracking();
		const beforeRetry = trace().length;
		const s2 = await streamPiServerAntigravity(
			agy,
			normalizeContext({
				messages: [
					{ role: "user", content: "agy initial", timestamp: 1 },
					agyReply1,
					...intervening,
					{ role: "user", content: "failed attempt", timestamp: 6 },
					failedReply,
					{ role: "user", content: "back on agy", timestamp: 7 },
				],
			}),
			{ sessionId, antigravityCwd: cwd },
			{ cwd, toolNames: [], promptExtension: "Prompt v3 changed" },
		);
		const agyReply2 = await s2.result();
		expect(agyReply2.stopReason).toBe("stop");
		const retryTrace = trace().slice(beforeRetry);
		expect(
			trace()
				.slice(discovery)
				.filter((entry) => entry.method === "session/new"),
		).toHaveLength(1);
		expect(retryTrace).toContainEqual(
			expect.objectContaining({
				method: "session/resume",
				params: expect.objectContaining({ sessionId: originalAgySessionId }),
			}),
		);
		expect(retryTrace.find((entry) => entry.method === "session/prompt")?.params).toEqual({
			sessionId: originalAgySessionId,
			prompt: [
				{
					type: "text",
					text: [
						"Prior conversation context before this turn:",
						"",
						"User:",
						"other turn 1",
						"",
						"Assistant (anthropic/claude-sonnet-4-5):",
						"other reply 1",
						"",
						"User:",
						"other turn 2",
						"",
						"Assistant (anthropic/claude-sonnet-4-5):",
						"other reply 2",
						"",
						"User:",
						"failed attempt",
					].join("\n"),
				},
				{ type: "text", text: "back on agy" },
			],
		});
	});
});
