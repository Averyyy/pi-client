import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import type * as AgentCore from "@earendil-works/pi-agent-core";
import { compactLegacy as compactAgentCore, type SessionTreeEntry } from "@earendil-works/pi-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Context,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type StreamOptions,
	type TranscriptContext,
} from "@earendil-works/pi-ai";
import { registerApiProvider, registerFauxProvider, resetApiProviders } from "@earendil-works/pi-ai/compat";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compactLegacy as realCompactLegacy } from "../../agent/src/harness/compaction/compaction.ts";
import { stream as streamAnthropic } from "../../ai/src/api/anthropic-messages.ts";
import { PublicModelCatalog } from "../src/public-model-catalog.ts";
import { createPiServer, type ServerConfig, startServer } from "../src/server.ts";
import { flushPersistedSessions, savePersistedSession } from "../src/session-persistence.ts";
import {
	appendSessionEntries,
	clearAllSessions,
	getSession,
	replaceSessionTree,
	setStaticContext,
	switchSessionLeaf,
} from "../src/session-store.ts";

vi.mock("@earendil-works/pi-agent-core", async (importOriginal) => {
	const actual = await importOriginal<typeof AgentCore>();
	return {
		...actual,
		compactLegacy: vi.fn(async () => ({
			ok: true,
			value: {
				summary: "summary",
				firstKeptEntryId: "u2",
				tokensBefore: 10,
				retainedTail: [],
			},
		})),
	};
});

interface ServerResponse {
	status?: string;
	sessionId?: string;
	staticContextHash?: string;
	treeHash?: string;
	messageCount?: number;
	entryCount?: number;
	leafId?: string | null;
	revision?: number;
	code?: string;
	sessions?: {
		sessionId: string;
		treeHash?: string;
		messageCount: number;
		entryCount: number;
		leafId: string | null;
		revision: number;
		createdAt: number;
		updatedAt: number;
	}[];
	error?: string;
	deleted?: string;
	dropped?: boolean;
	staticContext?: { systemPrompt?: string };
	messages?: Message[];
	entries?: unknown[];
	baseMessageCount?: number;
	compactionEntry?: unknown;
	treePatch?: {
		baseTreeHash?: string;
		entriesFrom: number;
		baseRevision?: number;
		entries: unknown[];
		leafId: string | null;
		revision: number;
	};
}

interface RunResponse {
	status?: "running" | "completed" | "failed" | "aborted";
	message?: Message;
	error?: string;
	errorMessage?: string;
}

function createCleanupGateStream(
	message: AssistantMessage,
	releaseGate: Promise<void>,
	onDoneYield: () => void,
): AssistantMessageEventStream {
	const stream = createAssistantMessageEventStream();
	stream[Symbol.asyncIterator] = async function* (): AsyncGenerator<AssistantMessageEvent> {
		onDoneYield();
		yield { type: "done", reason: "stop", message };
		await releaseGate;
	};
	return stream;
}

function registerCleanupGateProvider(message: AssistantMessage): {
	model: Model<"cleanup-gate">;
	waitForStart: () => Promise<void>;
	waitForDoneYield: () => Promise<void>;
	release: () => void;
	getAbortCount: () => number;
} {
	const api = "cleanup-gate" as const;
	const model: Model<typeof api> = {
		id: "cleanup-gate-model",
		name: "cleanup-gate-model",
		api,
		provider: "cleanup-gate-provider",
		baseUrl: "http://cleanup-gate.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
	let release: (() => void) | undefined;
	let start: (() => void) | undefined;
	let doneYield: (() => void) | undefined;
	let abortCount = 0;
	const started = new Promise<void>((resolve) => {
		start = resolve;
	});
	const doneYielded = new Promise<void>((resolve) => {
		doneYield = resolve;
	});
	const stream = (_model: Model<typeof api>, _context: Context, options?: StreamOptions | SimpleStreamOptions) => {
		options?.signal?.addEventListener(
			"abort",
			() => {
				abortCount += 1;
			},
			{ once: true },
		);
		start?.();
		const releaseGate = new Promise<void>((resolve) => {
			release = resolve;
		});
		return createCleanupGateStream(message, releaseGate, () => doneYield?.());
	};
	registerApiProvider({ api, stream, streamSimple: stream });
	return {
		model,
		waitForStart: () => started,
		waitForDoneYield: () => doneYielded,
		release: () => release?.(),
		getAbortCount: () => abortCount,
	};
}

function parseCompactSseResult(raw: string): ServerResponse {
	let parsed: ServerResponse | undefined;
	for (const line of raw.split("\n")) {
		if (line.startsWith("data: ")) {
			parsed = JSON.parse(line.slice(6)) as ServerResponse;
		}
	}
	if (!parsed) {
		throw new Error(`Expected SSE data frame in compact response: ${raw}`);
	}
	return parsed;
}

type CompactResult = Awaited<ReturnType<typeof compactAgentCore>>;

function createCompactGate(
	summary: string,
	firstKeptEntryId: string,
): {
	started: Promise<void>;
	implementation: () => Promise<CompactResult>;
	release: () => void;
} {
	let resolveStarted: (() => void) | undefined;
	let resolveResult: ((value: CompactResult) => void) | undefined;
	const started = new Promise<void>((resolve) => {
		resolveStarted = resolve;
	});
	const result = new Promise<CompactResult>((resolve) => {
		resolveResult = resolve;
	});
	return {
		started,
		implementation: () => {
			resolveStarted?.();
			return result;
		},
		release: () =>
			resolveResult?.({
				ok: true,
				value: { summary, firstKeptEntryId, tokensBefore: 10, retainedTail: [] },
			}),
	};
}

function userTreeEntry(id: string, parentId: string | null, content: string, timestamp: number) {
	return {
		type: "message" as const,
		id,
		parentId,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user" as const, content, timestamp },
	};
}

function compactModel(): Model<"openai-completions"> {
	return {
		id: "test",
		name: "test",
		api: "openai-completions",
		provider: "opencode-go",
		baseUrl: "https://example.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

function branchEntries() {
	return [
		userTreeEntry("a1", null, "BRANCH A root", 1000),
		userTreeEntry("a2", "a1", "BRANCH A leaf", 2000),
		userTreeEntry("b1", null, "BRANCH B root", 3000),
		userTreeEntry("b2", "b1", "BRANCH B leaf", 4000),
	];
}

async function listenOnHost(server: Server, host: string): Promise<number> {
	await new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => {
			server.off("listening", onListening);
			reject(error);
		};
		const onListening = () => {
			server.off("error", onError);
			resolve();
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(0, host);
	});
	const address = server.address();
	if (typeof address !== "object" || address === null) {
		throw new Error(`Expected ${host} listener to expose an address`);
	}
	return address.port;
}

async function waitForListening(server: Server): Promise<number> {
	if (!server.listening) {
		await new Promise<void>((resolve, reject) => {
			const onError = (error: Error) => {
				server.off("listening", onListening);
				reject(error);
			};
			const onListening = () => {
				server.off("error", onError);
				resolve();
			};
			server.once("error", onError);
			server.once("listening", onListening);
		});
	}
	const address = server.address();
	if (typeof address !== "object" || address === null) {
		throw new Error("Expected listener to expose an address");
	}
	return address.port;
}

async function closeTestServer(server: Server): Promise<void> {
	if (!server.listening) return;
	await new Promise<void>((resolve) => server.close(() => resolve()));
}

function isUnavailableIpv6Error(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const code = (error as NodeJS.ErrnoException).code;
	return code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT" || code === "ENETUNREACH";
}

describe("pi-server HTTP", () => {
	let server: Server;
	let baseUrl: string;
	let sessionStoreDir: string;
	let uploadDir: string;

	beforeEach(() => {
		clearAllSessions();
		sessionStoreDir = mkdtempSync(join(tmpdir(), "pi-server-http-sessions-"));
		uploadDir = join(sessionStoreDir, "uploads");
		server = createPiServer({ authToken: "test-token", sessionStoreDir, uploadDir } as Partial<ServerConfig>);
		server.listen(0);
		const addr = server.address();
		if (typeof addr === "object" && addr !== null) {
			baseUrl = `http://127.0.0.1:${addr.port}`;
		} else {
			throw new Error("Failed to get server address");
		}
	});

	afterEach(() => {
		return new Promise<void>((resolve) => {
			server.close(() => {
				rmSync(sessionStoreDir, { recursive: true, force: true });
				resetApiProviders();
				resolve();
			});
		});
	});

	async function restartServer(): Promise<void> {
		await new Promise<void>((resolve) => {
			server.close(() => resolve());
		});
		clearAllSessions();
		server = createPiServer({ authToken: "test-token", sessionStoreDir, uploadDir } as Partial<ServerConfig>);
		server.listen(0);
		const addr = server.address();
		if (typeof addr !== "object" || addr === null) {
			throw new Error("Failed to get restarted server address");
		}
		baseUrl = `http://127.0.0.1:${addr.port}`;
	}

	it("responds to health check", async () => {
		const res = await fetch(`${baseUrl}/health`);
		expect(res.status).toBe(200);
		const body = (await res.json()) as ServerResponse;
		expect(body.status).toBe("ok");
	});

	it("serves health, init, and history on IPv4 and hostname listeners", async () => {
		for (const host of ["127.0.0.1", "localhost"]) {
			const hostServer = createPiServer({
				authToken: "test-token",
				host,
				sessionStoreDir: join(sessionStoreDir, host),
				uploadDir,
			} as Partial<ServerConfig>);
			const port = await listenOnHost(hostServer, host);
			const hostBaseUrl = `http://${host}:${port}`;
			try {
				const health = await fetch(`${hostBaseUrl}/health`);
				expect(health.status).toBe(200);
				expect(await health.json()).toEqual({ status: "ok" });

				const sessionId = `host-${host}`;
				const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
				setStaticContext(sessionId, { systemPrompt: host });
				const obs = await fetch(`${hostBaseUrl}/api/observer`, {
					method: "POST",
					headers,
					body: JSON.stringify({
						sessionId,
						observerId: "host-test",
						sequence: 1,
						create: true,
						cwd: "/w",
						replace: [],
						status: "idle",
						live: { message: null, tools: [] },
					}),
				});
				expect(obs.status).toBe(200);

				const history = await fetch(`${hostBaseUrl}/api/session/${sessionId}/history`, {
					headers: { Authorization: "Bearer test-token" },
				});
				expect(history.status).toBe(200);
				expect(((await history.json()) as ServerResponse).sessionId).toBe(sessionId);

				const unknown = await fetch(`${hostBaseUrl}/not-found`, {
					headers: { Authorization: "Bearer test-token" },
				});
				expect(unknown.status).toBe(404);
				const healthAfterError = await fetch(`${hostBaseUrl}/health`);
				expect(healthAfterError.status).toBe(200);
			} finally {
				await closeTestServer(hostServer);
			}
		}
	});

	it("serves IPv6 loopback requests and logs a bracketed listening URL", async ({ skip }) => {
		const host = "::1";
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const ipv6Server = startServer({
			authToken: "test-token",
			host,
			port: 0,
			sessionStoreDir: join(sessionStoreDir, "ipv6"),
			uploadDir,
		} as Partial<ServerConfig>);
		let port: number;
		try {
			port = await waitForListening(ipv6Server);
		} catch (error) {
			logSpy.mockRestore();
			await closeTestServer(ipv6Server);
			if (isUnavailableIpv6Error(error)) {
				skip(`IPv6 loopback unavailable: ${(error as NodeJS.ErrnoException).code}`);
			}
			throw error;
		}
		try {
			expect(logSpy).toHaveBeenCalledWith(`pi-server listening on [${host}]:${port}`);
			const base = `http://[${host}]:${port}`;
			const health = await fetch(`${base}/health`);
			expect(health.status).toBe(200);

			const sessionId = "ipv6-session";
			const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
			setStaticContext(sessionId, { systemPrompt: "ipv6" });
			const obs = await fetch(`${base}/api/observer`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					sessionId,
					observerId: "ipv6-test",
					sequence: 1,
					create: true,
					cwd: "/w",
					replace: [],
					status: "idle",
					live: { message: null, tools: [] },
				}),
			});
			expect(obs.status).toBe(200);
			const history = await fetch(`${base}/api/session/${sessionId}/history`, {
				headers: { Authorization: "Bearer test-token" },
			});
			expect(history.status).toBe(200);
			const unknown = await fetch(`${base}/not-found`, {
				headers: { Authorization: "Bearer test-token" },
			});
			expect(unknown.status).toBe(404);
			expect((await fetch(`${base}/health`)).status).toBe(200);
		} finally {
			logSpy.mockRestore();
			await closeTestServer(ipv6Server);
		}
	});

	it("serves the public viewer shell or reports unavailable build assets", async () => {
		const res = await fetch(`${baseUrl}/`);
		expect(res.headers.get("cache-control")).toBe("no-store");
		if (existsSync(new URL("../dist/viewer/asset-version.json", import.meta.url))) {
			expect(res.status).toBe(200);
			expect(res.headers.get("content-type")).toContain("text/html");
			const html = await res.text();
			const paths = [...html.matchAll(/(?:src|href)="(\/viewer\/assets\/[^"/]+\/app\.(?:js|css))"/g)].map(
				(match) => match[1],
			);
			expect(paths).toHaveLength(2);
			expect(paths.some((path) => path.endsWith("app.js"))).toBe(true);
			expect(paths.some((path) => path.endsWith("app.css"))).toBe(true);
			for (const path of paths) {
				const asset = await fetch(`${baseUrl}${path}`);
				expect(asset.status).toBe(200);
				expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
				const tag = asset.headers.get("etag")!;
				expect(tag).toMatch(/^"[^"]+"$/);
				expect(await asset.text()).not.toBe("");
				const cached = await fetch(`${baseUrl}${path}`, { headers: { "If-None-Match": tag } });
				expect(cached.status).toBe(304);
				expect(await cached.text()).toBe("");
			}
			expect((await fetch(`${baseUrl}/viewer/assets/app.js`)).status).toBe(404);
		} else {
			expect(res.status).toBe(503);
			expect(await res.json()).toEqual({ error: "Viewer assets unavailable" });
		}
	});

	it("rejects requests without auth token when configured", async () => {
		const res = await fetch(`${baseUrl}/api/observer`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				sessionId: "test",
				observerId: "o",
				sequence: 1,
				cwd: "/w",
				status: "idle",
				live: { message: null, tools: [] },
			}),
		});
		expect(res.status).toBe(401);
	});

	it("accepts requests with correct auth token", async () => {
		const res = await fetch(`${baseUrl}/api/observer`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				sessionId: "test-auth",
				observerId: "o",
				sequence: 1,
				create: true,
				cwd: "/w",
				replace: [],
				status: "idle",
				live: { message: null, tools: [] },
			}),
		});
		expect(res.status).toBe(200);
	});

	it("lets an established provider stream finish when viewer authentication becomes locked", async () => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "provider result" }],
			api: "cleanup-gate",
			provider: "cleanup-gate-provider",
			model: "cleanup-gate-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1000,
		};
		const stream = createAssistantMessageEventStream();
		const provide = () => stream;
		registerApiProvider({ api: "cleanup-gate", stream: provide, streamSimple: provide });
		const model = { ...compactModel(), api: "cleanup-gate", provider: "cleanup-gate-provider" };
		const response = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
			body: JSON.stringify({
				sessionId: "provider-lock-isolation",
				runId: "provider-lock-isolation",
				model,
				staticContext: { systemPrompt: "Test" },
			}),
		});
		let ended = false;
		const result = response.text().then((text) => {
			ended = true;
			return text;
		});
		try {
			await Promise.all(
				Array.from({ length: 10 }, () =>
					fetch(`${baseUrl}/viewer/login`, {
						method: "POST",
						headers: { Origin: baseUrl, Authorization: "Bearer wrong" },
					}),
				),
			);
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(ended).toBe(false);
		} finally {
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
		}
		expect(await result).toContain("provider result");
	});

	it("returns 404 for removed legacy session and model routes", async () => {
		for (const route of [
			"/api/session/init",
			"/api/session/update",
			"/api/session/sync",
			"/api/session/append",
			"/api/session/tree/sync",
			"/api/session/tree/append",
			"/api/session/tree/switch",
		]) {
			const res = await fetch(`${baseUrl}${route}`, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
				body: "{}",
			});
			expect(res.status).toBe(404);
		}
		const modelsRes = await fetch(`${baseUrl}/api/models`, {
			headers: { Authorization: "Bearer test-token" },
		});
		expect(modelsRes.status).toBe(404);
	});

	it("reassembles binary gzip chunked requests and dispatches them to the target endpoint", async () => {
		const originalBody = {
			name: "chunked-upload",
			entries: [
				{ path: "", type: "directory" },
				{ path: "nested", type: "directory" },
				{ path: "nested/file.txt", type: "file", data: Buffer.from("hello").toString("base64") },
			],
		};
		const encoded = gzipSync(Buffer.from(JSON.stringify(originalBody), "utf-8"));
		const midpoint = Math.ceil(encoded.length / 2);
		const requestId = "request-1";
		const firstChunk = encoded.subarray(0, midpoint);
		const secondChunk = encoded.subarray(midpoint);
		const targetParam = encodeURIComponent("/api/receive");

		const first = await fetch(`${baseUrl}/api/request/chunk?id=${requestId}&t=${targetParam}&i=0&n=2`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Pi-Content-Encoding": "gzip",
				Authorization: "Bearer test-token",
			},
			body: firstChunk,
		});
		expect(first.status).toBe(202);
		expect(await first.text()).toBe("");

		const second = await fetch(`${baseUrl}/api/request/chunk?id=${requestId}&t=${targetParam}&i=1&n=2`, {
			method: "POST",
			headers: {
				"Content-Type": "application/octet-stream",
				"X-Pi-Content-Encoding": "gzip",
				Authorization: "Bearer test-token",
			},
			body: secondChunk,
		});
		expect(second.status).toBe(200);

		const responseBody = (await second.json()) as { path: string; files: number };
		expect(responseBody.path).toBe(join(uploadDir, "chunked-upload"));
		expect(responseBody.files).toBe(1);
		expect(readFileSync(join(uploadDir, "chunked-upload", "nested", "file.txt"), "utf-8")).toBe("hello");
	});

	it("returns a structured error code for tree divergence", async () => {
		const res = await fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
			body: JSON.stringify({
				sessionId: "tree-error",
				model: compactModel(),
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "child" },
				tree: {
					mode: "append",
					entries: [
						{
							type: "message",
							id: "child",
							parentId: "missing-parent",
							timestamp: "2026-01-01T00:00:00.000Z",
							message: { role: "user", content: "test", timestamp: 1000 },
						},
					],
					leafId: "child",
				},
			}),
		});
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({
			error: "parent entry missing-parent does not exist",
			code: "PARENT_ENTRY_NOT_FOUND",
			details: { parentId: "missing-parent" },
		});
	});

	it("returns a response for an unknown chunk target", async () => {
		const encoded = Buffer.from(JSON.stringify({ sessionId: "unknown-target" }), "utf8");
		const res = await fetch(
			`${baseUrl}/api/request/chunk?id=unknown-target-request&t=${encodeURIComponent("/api/session/removed")}&i=0&n=1`,
			{
				method: "POST",
				headers: { "Content-Type": "application/octet-stream", Authorization: "Bearer test-token" },
				body: encoded,
			},
		);
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "INVALID_REQUEST" });
	});

	it("rejects receive paths that could escape the upload directory", async () => {
		const res = await fetch(`${baseUrl}/api/receive`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
			body: JSON.stringify({
				name: "unsafe",
				entries: [
					{ path: "", type: "directory" },
					{ path: "../outside", type: "file", data: "" },
				],
			}),
		});
		expect(res.status).toBe(400);
		expect(existsSync(join(sessionStoreDir, "outside"))).toBe(false);
	});

	it("receives a single file", async () => {
		const res = await fetch(`${baseUrl}/api/receive`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
			body: JSON.stringify({
				name: "file.txt",
				entries: [{ path: "", type: "file", data: Buffer.from("hello").toString("base64") }],
			}),
		});
		expect(res.status).toBe(200);
		expect(readFileSync(join(uploadDir, "file.txt"), "utf-8")).toBe("hello");
	});

	it("rejects receiving into an existing destination without overwriting it", async () => {
		const payload = JSON.stringify({
			name: "existing.txt",
			entries: [{ path: "", type: "file", data: Buffer.from("original").toString("base64") }],
		});
		const first = await fetch(`${baseUrl}/api/receive`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
			body: payload,
		});
		expect(first.status).toBe(200);

		const duplicate = await fetch(`${baseUrl}/api/receive`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
			body: JSON.stringify({
				name: "existing.txt",
				entries: [{ path: "", type: "file", data: Buffer.from("overwritten").toString("base64") }],
			}),
		});
		expect(duplicate.status).toBe(409);
		expect(readFileSync(join(uploadDir, "existing.txt"), "utf-8")).toBe("original");
	});

	it("applies inlined staticContext and replaced tree during compaction", async () => {
		const entries: SessionTreeEntry[] = [
			userTreeEntry("u1", null, "new branch", 1000),
			{
				type: "message",
				id: "u2",
				parentId: "u1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "branch answer" }],
					api: "openai-completions",
					provider: "opencode-go",
					model: "glm-5.1",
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
				},
			},
		];

		const res = await fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				sessionId: "sync-history",
				staticContext: { systemPrompt: "Synced system prompt" },
				tree: { mode: "sync", entries, leafId: "u2" },
				model: compactModel(),
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "u2" },
			}),
		});

		expect(res.status).toBe(200);
		const body = parseCompactSseResult(await res.text());
		expect(body.entryCount).toBe(3);
		expect(getSession("sync-history")?.staticContext?.systemPrompt).toBe("Synced system prompt");
		expect(getSession("sync-history")?.entries.slice(0, 2)).toEqual(entries);
	});

	it("returns full session history without a request body", async () => {
		const messages: Message[] = [
			{ role: "user", content: "large local history", timestamp: 1000 },
			{
				role: "assistant",
				content: [{ type: "text", text: "stored on server" }],
				api: "openai-completions",
				provider: "opencode-go",
				model: "glm-5.1",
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
			},
		];
		const entries: SessionTreeEntry[] = [
			{ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: messages[0] },
			{ type: "message", id: "m2", parentId: "m1", timestamp: "2026-01-01T00:00:01.000Z", message: messages[1] },
		];
		setStaticContext("full-history", { systemPrompt: "History system prompt" });
		replaceSessionTree("full-history", entries, "m2");

		const res = await fetch(`${baseUrl}/api/session/full-history/history`, {
			headers: { Authorization: "Bearer test-token" },
		});

		expect(res.status).toBe(200);
		const body = (await res.json()) as ServerResponse;
		expect(body.sessionId).toBe("full-history");
		expect(body.messageCount).toBe(2);
		expect(body.staticContext?.systemPrompt).toBe("History system prompt");
		expect(body.messages).toEqual(messages);
	});

	it("returns session history after the requested message offset", async () => {
		const messages: Message[] = [
			{ role: "user", content: "one", timestamp: 1000 },
			{ role: "user", content: "two", timestamp: 2000 },
			{ role: "user", content: "three", timestamp: 3000 },
		];
		replaceSessionTree(
			"delta-history",
			[
				userTreeEntry("m1", null, "one", 1000),
				userTreeEntry("m2", "m1", "two", 2000),
				userTreeEntry("m3", "m2", "three", 3000),
			],
			"m3",
		);

		const res = await fetch(`${baseUrl}/api/session/delta-history/history?from=1`, {
			headers: { Authorization: "Bearer test-token" },
		});

		expect(res.status).toBe(200);
		const body = (await res.json()) as ServerResponse;
		expect(body.messageCount).toBe(3);
		expect(body.baseMessageCount).toBe(1);
		expect(body.messages).toEqual(messages.slice(1));
	});

	it("returns session history tree patch after the requested entry offset and revision", async () => {
		const entries: SessionTreeEntry[] = [
			userTreeEntry("u1", null, "one", 1000),
			userTreeEntry("u2", "u1", "two", 2000),
		];
		const synced = replaceSessionTree("entry-delta-history", entries, "u2");

		const res = await fetch(
			`${baseUrl}/api/session/entry-delta-history/history?entriesFrom=1&revision=${synced.revision}`,
			{ headers: { Authorization: "Bearer test-token" } },
		);

		expect(res.status).toBe(200);
		const body = (await res.json()) as ServerResponse;
		expect(body.entries).toBeUndefined();
		expect(body.treePatch?.entriesFrom).toBe(1);
		expect(body.treePatch?.baseRevision).toBe(1);
		expect(body.treePatch?.entries).toEqual([entries[1]]);
		expect(body.treePatch?.revision).toBe(body.revision);
	});

	it("forwards compaction timeout to the provider and stops a stalled SDK request", async () => {
		const model: Model<"anthropic-messages"> = {
			id: "test-claude",
			name: "Test Claude",
			api: "anthropic-messages",
			provider: "anthropic",
			baseUrl: "http://127.0.0.1:9",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 4096,
		};
		const timeouts: Array<number | undefined> = [];
		let markStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		let stopFetch: (() => void) | undefined;
		let sdkAborted = false;
		const provide = (
			requestModel: Model<"anthropic-messages">,
			context: TranscriptContext,
			options?: SimpleStreamOptions,
		) => {
			timeouts.push(options?.timeoutMs);
			return streamAnthropic(requestModel, context, {
				...options,
				fetch: (_request, init) => {
					markStarted?.();
					const signal = init?.signal;
					if (!signal) throw new Error("Anthropic SDK did not supply a request signal");
					return new Promise<Response>((_resolve, reject) => {
						const onAbort = () => {
							sdkAborted = true;
							reject(new DOMException("Aborted", "AbortError"));
						};
						signal.addEventListener("abort", onAbort, { once: true });
						stopFetch = () => {
							signal.removeEventListener("abort", onAbort);
							reject(new Error("Fixture shut down"));
						};
					});
				},
			});
		};
		registerApiProvider({ api: model.api, stream: provide, streamSimple: provide });
		vi.mocked(compactAgentCore).mockImplementationOnce(realCompactLegacy);
		const sessionId = "compact-provider-timeout";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		const entries = [userTreeEntry("u1", null, "old", 1000), userTreeEntry("u2", "u1", "keep", 2000)];
		replaceSessionTree(sessionId, entries, "u2");
		const responsePromise = fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				model,
				options: { apiKey: "fake-key", timeoutMs: 25 },
				settings: { enabled: true, reserveTokens: 1024, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "u2" },
			}),
		}).then(async (response) => parseCompactSseResult(await response.text()));
		try {
			await started;
			expect(timeouts).toEqual([25]);
			expect(await responsePromise).toMatchObject({ error: expect.stringContaining("timed out") });
			expect(sdkAborted).toBe(true);
			expect(getSession(sessionId)?.entries).toEqual(entries);
		} finally {
			stopFetch?.();
			await responsePromise;
		}
	});

	it("returns compact tree patch when the client base tree hash matches", async () => {
		const entries: SessionTreeEntry[] = [
			userTreeEntry("u1", null, "old", 1000),
			userTreeEntry("u2", "u1", "keep", 2000),
		];
		const synced = replaceSessionTree("compact-delta", entries, "u2");
		const initialTreeHash = synced.treeHash;

		const res = await fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				sessionId: "compact-delta",
				baseTreeHash: initialTreeHash,
				model: { id: "test", api: "openai-completions", provider: "opencode-go", baseUrl: "https://example.com" },
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "u2" },
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		const body = parseCompactSseResult(await res.text());
		expect(body.entries).toBeUndefined();
		expect(body.messages).toBeUndefined();
		expect(body.treePatch?.baseTreeHash).toBe(initialTreeHash);
		expect(body.treePatch?.entriesFrom).toBe(2);
		expect(body.treePatch?.entries).toHaveLength(1);
		expect(body.treePatch?.leafId).toBe(body.leafId);
		expect(body.entryCount).toBe(3);
	});

	it("emits a clear SSE conflict when compaction observes a changed leaf", async () => {
		const sessionId = "compact-stale-switch-sse";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		replaceSessionTree(sessionId, branchEntries(), "a2");

		const gate = createCompactGate("Summary of BRANCH A only", "a2");
		vi.mocked(compactAgentCore).mockImplementationOnce(gate.implementation);
		const compactResponse = await fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				model: compactModel(),
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "a2" },
			}),
		});
		expect(compactResponse.headers.get("content-type")).toContain("text/event-stream");
		await gate.started;
		const reader = compactResponse.body!.getReader();
		const firstChunk = await reader.read();
		expect(firstChunk.done).toBe(false);
		expect(new TextDecoder().decode(firstChunk.value)).toContain(": keep-alive");

		switchSessionLeaf(sessionId, "b2");
		gate.release();

		const chunks = [new TextDecoder().decode(firstChunk.value)];
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			chunks.push(new TextDecoder().decode(chunk.value));
		}
		const body = chunks.join("");
		expect(body).toContain("event: error");
		expect(body).toContain('"code":"SESSION_STATE_CONFLICT"');
		expect(getSession(sessionId)?.leafId).toBe("b2");
		expect(getSession(sessionId)?.entries).toHaveLength(4);
	});

	it("rejects compaction after a message append during summarization", async () => {
		const sessionId = "compact-stale-append";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		replaceSessionTree(sessionId, branchEntries(), "a2");

		const gate = createCompactGate("stale summary", "a2");
		vi.mocked(compactAgentCore).mockImplementationOnce(gate.implementation);
		const compactRequest = fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				model: compactModel(),
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "a2" },
			}),
		});
		await gate.started;

		appendSessionEntries(sessionId, [userTreeEntry("a3", "a2", "BRANCH A appended", 5000)], "a3");
		gate.release();

		const compactResponse = await compactRequest;
		const compactBody = parseCompactSseResult(await compactResponse.text());
		expect(compactBody.code).toBe("SESSION_STATE_CONFLICT");
		expect(getSession(sessionId)?.leafId).toBe("a3");
		expect(getSession(sessionId)?.entries).toHaveLength(5);
	});

	it("rejects an older compaction after another compaction commits", async () => {
		const sessionId = "compact-stale-compact";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		replaceSessionTree(sessionId, branchEntries(), "a2");

		const firstGate = createCompactGate("first summary", "a2");
		const secondGate = createCompactGate("second summary", "a2");
		vi.mocked(compactAgentCore)
			.mockImplementationOnce(firstGate.implementation)
			.mockImplementationOnce(secondGate.implementation);
		const firstRequest = fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				model: compactModel(),
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "a2" },
			}),
		});
		await firstGate.started;
		const secondRequest = fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				model: compactModel(),
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "a2" },
			}),
		});
		await secondGate.started;

		secondGate.release();
		const secondResponse = await secondRequest;
		expect(secondResponse.status).toBe(200);
		await secondResponse.text();
		firstGate.release();

		const firstResponse = await firstRequest;
		const firstBody = parseCompactSseResult(await firstResponse.text());
		expect(firstBody.code).toBe("SESSION_STATE_CONFLICT");
		expect(getSession(sessionId)?.entries.filter((entry) => entry.type === "compaction")).toHaveLength(1);
	});

	it("does not recreate a deleted session when compaction completes late", async () => {
		const sessionId = "compact-stale-delete";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		replaceSessionTree(sessionId, branchEntries(), "a2");

		const gate = createCompactGate("deleted summary", "a2");
		vi.mocked(compactAgentCore).mockImplementationOnce(gate.implementation);
		const compactRequest = fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				model: compactModel(),
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "a2" },
			}),
		});
		await gate.started;

		const deleteResponse = await fetch(`${baseUrl}/api/session/${sessionId}`, {
			method: "DELETE",
			headers: { Authorization: "Bearer test-token" },
		});
		expect(deleteResponse.status).toBe(200);
		expect(getSession(sessionId)).toBeUndefined();
		gate.release();

		const compactResponse = await compactRequest;
		const compactBody = parseCompactSseResult(await compactResponse.text());
		expect(compactBody.code).toBe("SESSION_STATE_CONFLICT");
		expect(getSession(sessionId)).toBeUndefined();
		const historyResponse = await fetch(`${baseUrl}/api/session/${sessionId}/history`, {
			headers: { Authorization: "Bearer test-token" },
		});
		expect(historyResponse.status).toBe(404);
	});

	it("streams compact heartbeat before upstream compaction finishes", async () => {
		const entries: SessionTreeEntry[] = [
			userTreeEntry("u1", null, "old", 1000),
			userTreeEntry("u2", "u1", "keep", 2000),
		];
		replaceSessionTree("compact-stream", entries, "u2");

		let resolveCompact: ((value: Awaited<ReturnType<typeof compactAgentCore>>) => void) | undefined;
		vi.mocked(compactAgentCore).mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					resolveCompact = resolve;
				}),
		);

		const res = await fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				sessionId: "compact-stream",
				model: { id: "test", api: "openai-completions", provider: "opencode-go", baseUrl: "https://example.com" },
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "u2" },
			}),
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toContain("text/event-stream");
		expect(res.body).toBeTruthy();

		const reader = res.body!.getReader();
		const decoder = new TextDecoder();
		const firstChunk = await Promise.race([
			reader.read(),
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("Timed out waiting for compact heartbeat")), 1000),
			),
		]);
		if (firstChunk.done) {
			throw new Error("Compact heartbeat stream ended before sending data");
		}
		const chunks = [decoder.decode(firstChunk.value)];
		expect(chunks[0]).toContain(": keep-alive");

		if (!resolveCompact) {
			throw new Error("Compact mock did not start");
		}
		resolveCompact({
			ok: true,
			value: {
				summary: "summary",
				firstKeptEntryId: "u2",
				tokensBefore: 10,
				retainedTail: [],
			},
		});

		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			chunks.push(decoder.decode(chunk.value));
		}

		const body = chunks.join("");
		expect(body).toContain("event: result");
		expect(body).toContain('"success":true');
		expect(body).toContain('"summary":"summary"');
	});

	it("does not persist a compaction cancelled before the summary completes", async () => {
		const entries: SessionTreeEntry[] = [
			userTreeEntry("u1", null, "old", 1000),
			userTreeEntry("u2", "u1", "keep", 2000),
		];
		const sessionId = "compact-cancelled";
		const runId = "compact-cancelled-run";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		replaceSessionTree(sessionId, entries, "u2");

		let compactSignal: AbortSignal | undefined;
		let resolveCompact: ((value: Awaited<ReturnType<typeof compactAgentCore>>) => void) | undefined;
		vi.mocked(compactAgentCore).mockImplementationOnce((...args) => {
			compactSignal = args[4];
			return new Promise((resolve) => {
				resolveCompact = resolve;
			});
		});

		const compactResponse = await fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				runId,
				model: { id: "test", api: "openai-completions", provider: "opencode-go", baseUrl: "https://example.com" },
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "u2" },
			}),
		});
		expect(compactResponse.status).toBe(200);
		const reader = compactResponse.body!.getReader();
		const firstChunk = await reader.read();
		expect(firstChunk.done).toBe(false);
		expect(new TextDecoder().decode(firstChunk.value)).toContain(": keep-alive");
		await vi.waitFor(() => expect(compactSignal).toBeDefined());

		let abortSettled = false;
		const abortPromise = fetch(`${baseUrl}/api/session/${sessionId}/runs/${runId}/abort`, {
			method: "POST",
			headers,
			body: JSON.stringify({ sessionId, runId }),
		}).then((response) => {
			abortSettled = true;
			return response;
		});
		await vi.waitFor(() => expect(compactSignal?.aborted).toBe(true));
		expect(abortSettled).toBe(false);
		resolveCompact?.({
			ok: true,
			value: { summary: "cancelled", firstKeptEntryId: "u2", tokensBefore: 10, retainedTail: [] },
		});
		const abort = await abortPromise;
		expect(abort.status).toBe(200);
		expect(await abort.json()).toMatchObject({ sessionId, runId, status: "aborted" });
		await reader.cancel();

		const history = await fetch(`${baseUrl}/api/session/${sessionId}/history`, {
			headers: { Authorization: "Bearer test-token" },
		});
		const historyBody = (await history.json()) as ServerResponse;
		expect(historyBody.entryCount).toBe(2);
	});

	it("lists active sessions with summary counts", async () => {
		replaceSessionTree("listed-a", [userTreeEntry("u1", null, "one", 1000)], "u1");
		setStaticContext("listed-b", { systemPrompt: "B" });

		const res = await fetch(`${baseUrl}/api/sessions`, {
			headers: { Authorization: "Bearer test-token" },
		});

		expect(res.status).toBe(200);
		const body = (await res.json()) as ServerResponse;
		expect(body.sessions?.map((session) => session.sessionId).sort()).toEqual(["listed-a", "listed-b"]);
		expect(body.sessions?.find((session) => session.sessionId === "listed-a")).toMatchObject({
			messageCount: 1,
			entryCount: 1,
			revision: 1,
		});
		expect(body.sessions?.every((session) => typeof session.updatedAt === "number")).toBe(true);
	});

	it("persists appended session history across server restarts", async () => {
		const first: Message = { role: "user", content: "before restart", timestamp: 1000 };
		const second: Message = { role: "user", content: "after append", timestamp: 2000 };
		const session = replaceSessionTree("append-restart", [userTreeEntry("u1", null, "before restart", 1000)], "u1");
		appendSessionEntries("append-restart", [userTreeEntry("u2", "u1", "after append", 2000)], "u2");
		savePersistedSession(sessionStoreDir, session);
		await flushPersistedSessions();

		await restartServer();

		const history = await fetch(`${baseUrl}/api/session/append-restart/history`, {
			headers: { Authorization: "Bearer test-token" },
		});
		expect(history.status).toBe(200);
		const historyBody = (await history.json()) as ServerResponse;
		expect(historyBody.messages).toEqual([first, second]);
	});

	it("switches active history by tree leaf without replacing the stored tree", async () => {
		const entries: SessionTreeEntry[] = [
			userTreeEntry("u1", null, "one", 1000),
			{
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp: "2026-01-01T00:00:01.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "first answer" }],
					api: "openai-completions",
					provider: "opencode-go",
					model: "glm-5.1",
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
				},
			},
			userTreeEntry("u2", "a1", "two", 3000),
		];
		replaceSessionTree("tree-http", entries, "u2");
		const switched = switchSessionLeaf("tree-http", "a1");
		expect(switched.leafId).toBe("a1");
		expect(switched.entries).toHaveLength(3);
		expect(switched.messages).toHaveLength(2);

		const history = await fetch(`${baseUrl}/api/session/tree-http/history`, {
			headers: { Authorization: "Bearer test-token" },
		});
		const historyBody = (await history.json()) as ServerResponse;
		expect(historyBody.entries).toEqual(entries);
		expect(historyBody.messages?.map((message) => message.content)).toEqual([
			"one",
			[{ type: "text", text: "first answer" }],
		]);
	});

	it("persists a synced session tree by session id across server restarts", async () => {
		const entries: SessionTreeEntry[] = [userTreeEntry("u1", null, "persist me", 1000)];
		setStaticContext("persisted-tree", { systemPrompt: "Persisted" });
		const synced = replaceSessionTree("persisted-tree", entries, "u1");
		savePersistedSession(sessionStoreDir, synced);
		await flushPersistedSessions();

		await restartServer();

		const history = await fetch(`${baseUrl}/api/session/persisted-tree/history`, {
			headers: { Authorization: "Bearer test-token" },
		});
		expect(history.status).toBe(200);
		const historyBody = (await history.json()) as ServerResponse;
		expect(historyBody.staticContext?.systemPrompt).toBe("Persisted");
		expect(historyBody.treeHash).toBe(synced.treeHash);
		expect(historyBody.entries).toEqual(entries);
		expect(historyBody.messages?.map((message) => message.content)).toEqual(["persist me"]);
	});

	it("returns 404 when full session history is missing", async () => {
		const res = await fetch(`${baseUrl}/api/session/missing-history/history`, {
			headers: { Authorization: "Bearer test-token" },
		});

		expect(res.status).toBe(404);
		const body = (await res.json()) as ServerResponse;
		expect(body.error).toContain("session not found");
		expect(getSession("missing-history")).toBeUndefined();
	});

	it("rejects stream without static context", async () => {
		const res = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				sessionId: "test-no-ctx",
				model: { id: "test", api: "openai-completions", provider: "opencode-go", baseUrl: "https://example.com" },
				delta: [],
			}),
		});
		expect(res.status).toBe(400);
		const body = (await res.json()) as ServerResponse;
		expect(body.error).toContain("static context");
	});

	it("rejects a context store mode other than record or read", async () => {
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		const res = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId: "context-store-mode",
				staticContext: { systemPrompt: "Mode test" },
				model: { id: "test", api: "openai-completions", provider: "opencode-go", baseUrl: "http://127.0.0.1:1" },
				context: { messages: [], store: "replace" },
			}),
		});
		expect(res.status).toBe(400);
		expect(((await res.json()) as ServerResponse).error).toBe('context.store must be "record" or "read"');
	});

	it("sends a stream heartbeat before upstream provider events", async () => {
		const res = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				sessionId: "stream-heartbeat",
				staticContext: { systemPrompt: "Heartbeat test" },
				model: { id: "test", api: "openai-completions", provider: "opencode-go", baseUrl: "http://127.0.0.1:1" },
			}),
		});

		expect(res.status).toBe(200);
		expect(res.body).toBeTruthy();

		const reader = res.body!.getReader();
		const firstChunk = await Promise.race([
			reader.read(),
			new Promise<never>((_, reject) =>
				setTimeout(() => reject(new Error("Timed out waiting for heartbeat")), 1000),
			),
		]);
		await reader.cancel();

		expect(firstChunk.done).toBe(false);
		expect(new TextDecoder().decode(firstChunk.value)).toContain(": keep-alive");
	});

	it("records and replays a cancel-before-start tombstone", async () => {
		const sessionId = "stream-cancel-before-start";
		const runId = "cancel-before-start";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		const abort = await fetch(`${baseUrl}/api/session/${sessionId}/runs/${runId}/abort`, {
			method: "POST",
			headers,
			body: JSON.stringify({ sessionId, runId }),
		});
		expect(abort.status).toBe(200);
		expect(await abort.json()).toMatchObject({ sessionId, runId, status: "aborted" });

		const duplicate = await fetch(`${baseUrl}/api/session/${sessionId}/runs/${runId}/abort`, {
			method: "POST",
			headers,
			body: JSON.stringify({ sessionId, runId }),
		});
		expect(duplicate.status).toBe(200);
		expect(await duplicate.json()).toMatchObject({ sessionId, runId, status: "aborted" });

		const run = await fetch(`${baseUrl}/api/session/${sessionId}/runs/${runId}`, {
			headers: { Authorization: "Bearer test-token" },
		});
		expect(run.status).toBe(200);
		expect(((await run.json()) as RunResponse).status).toBe("aborted");

		const faux = registerFauxProvider();
		faux.setResponses([
			{
				role: "assistant",
				content: [{ type: "text", text: "must not run" }],
				api: faux.models[0].api,
				provider: faux.models[0].provider,
				model: faux.models[0].id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
		]);
		const stream = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				runId,
				staticContext: { systemPrompt: "cancel" },
				model: faux.models[0],
			}),
		});
		expect(stream.status).toBe(409);
		expect(faux.state.callCount).toBe(0);
		faux.unregister();
	});

	it("rejects a compact run after cancel-before-start without starting or persisting it", async () => {
		const sessionId = "compact-cancel-before-start";
		const runId = "compact-cancel-before-start-run";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		const entries: SessionTreeEntry[] = [
			userTreeEntry("u1", null, "old", 1000),
			userTreeEntry("u2", "u1", "keep", 2000),
		];

		const abort = await fetch(`${baseUrl}/api/session/${sessionId}/runs/${runId}/abort`, {
			method: "POST",
			headers,
			body: JSON.stringify({ sessionId, runId }),
		});
		expect(abort.status).toBe(200);
		expect(await abort.json()).toMatchObject({ sessionId, runId, status: "aborted" });

		replaceSessionTree(sessionId, entries, "u2");
		vi.mocked(compactAgentCore).mockClear();

		const compact = await fetch(`${baseUrl}/api/session/compact`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				runId,
				model: { id: "test", api: "openai-completions", provider: "opencode-go", baseUrl: "https://example.com" },
				settings: { enabled: true, reserveTokens: 0, keepRecentTokens: 0 },
				preparation: { firstKeptEntryId: "u2" },
			}),
		});
		expect(compact.status).toBe(409);
		expect(await compact.json()).toMatchObject({ error: "Compaction run was aborted" });
		expect(compactAgentCore).not.toHaveBeenCalled();

		const history = await fetch(`${baseUrl}/api/session/${sessionId}/history`, {
			headers: { Authorization: "Bearer test-token" },
		});
		expect(((await history.json()) as ServerResponse).entryCount).toBe(2);
	});

	it("waits for provider iterator cleanup before acknowledging run cancellation", async () => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "delayed" }],
			api: "cleanup-gate",
			provider: "cleanup-gate-provider",
			model: "cleanup-gate-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const cleanup = registerCleanupGateProvider(message);
		const sessionId = "stream-cancel-running";
		const runId = "cancel-running";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		const stream = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				runId,
				staticContext: { systemPrompt: "cancel" },
				model: cleanup.model,
			}),
		});
		expect(stream.status).toBe(200);
		await cleanup.waitForStart();
		await cleanup.waitForDoneYield();

		let firstAbortSettled = false;
		let duplicateAbortSettled = false;
		const abortPromise = fetch(`${baseUrl}/api/session/${sessionId}/runs/${runId}/abort`, {
			method: "POST",
			headers,
			body: JSON.stringify({ sessionId, runId }),
		}).then((response) => {
			firstAbortSettled = true;
			return response;
		});
		const duplicateAbortPromise = fetch(`${baseUrl}/api/session/${sessionId}/runs/${runId}/abort`, {
			method: "POST",
			headers,
			body: JSON.stringify({ sessionId, runId }),
		}).then((response) => {
			duplicateAbortSettled = true;
			return response;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(firstAbortSettled).toBe(false);
		expect(duplicateAbortSettled).toBe(false);
		cleanup.release();
		const [abort, duplicateAbort] = await Promise.all([abortPromise, duplicateAbortPromise]);
		const abortBody = (await abort.json()) as RunResponse & { sessionId: string; runId: string };
		const duplicateAbortBody = (await duplicateAbort.json()) as RunResponse & { sessionId: string; runId: string };
		expect(abort.status).toBe(200);
		expect(abortBody).toMatchObject({ sessionId, runId, status: "completed" });
		expect(duplicateAbort.status).toBe(200);
		expect(duplicateAbortBody).toMatchObject({ sessionId, runId, status: "completed" });
		expect(cleanup.getAbortCount()).toBe(0);
		await stream.body?.cancel();
	});

	it("preserves the same authoritative final message in live streams and completed-run replay", async () => {
		const faux = registerFauxProvider();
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
			api: faux.models[0].api,
			provider: faux.models[0].provider,
			model: faux.models[0].id,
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
		let providerCalls = 0;
		const provide = () => {
			providerCalls++;
			const stream = createAssistantMessageEventStream();
			const partial: AssistantMessage = { ...message, content: [message.content[0]] };
			stream.push({ type: "start", partial });
			stream.push({ type: "thinking_start", contentIndex: 0, partial });
			stream.push({ type: "thinking_end", contentIndex: 0, content: "[Reasoning redacted]", partial });
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
			return stream;
		};
		registerApiProvider({ api: faux.api, stream: provide, streamSimple: provide });
		const sessionId = "authoritative-final-message";
		const runId = "authoritative-final-run";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		for (const delivery of ["live", "replay"]) {
			const response = await fetch(`${baseUrl}/api/stream`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					sessionId,
					runId,
					...(delivery === "live" ? { staticContext: { systemPrompt: "Final message test" } } : {}),
					model: faux.models[0],
				}),
			});
			expect(response.status).toBe(200);
			const events = (await response.text())
				.split("\n")
				.filter((line) => line.startsWith("data: "))
				.map((line) => JSON.parse(line.slice(6)) as { type: string; message?: AssistantMessage });
			expect(events.find((event) => event.type === "done")?.message).toEqual(message);
		}
		expect(providerCalls).toBe(1);
		const run = await fetch(`${baseUrl}/api/session/${sessionId}/runs/${runId}`, { headers });
		expect(await run.json()).toMatchObject({ status: "completed", message });
	});

	it("journals a completed stream run for recovery by run id", async () => {
		const faux = registerFauxProvider();
		const journaledMessage: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "journaled" }],
			api: faux.models[0].api,
			provider: faux.models[0].provider,
			model: faux.models[0].id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1000,
		};
		faux.setResponses([journaledMessage]);
		const runId = "run-journal-1";

		const res = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				sessionId: "stream-run-journal",
				runId,
				staticContext: { systemPrompt: "Journal test" },
				model: faux.models[0],
			}),
		});
		expect(res.status).toBe(200);
		await res.text();

		const runRes = await fetch(`${baseUrl}/api/session/stream-run-journal/runs/${runId}`, {
			headers: { Authorization: "Bearer test-token" },
		});

		expect(runRes.status).toBe(200);
		const runBody = (await runRes.json()) as RunResponse;
		expect(runBody.status).toBe("completed");
		expect(runBody.message?.role).toBe("assistant");
		expect(runBody.message?.content).toEqual([{ type: "text", text: "journaled" }]);
	});

	it("replays a completed run through a second stream request", async () => {
		const faux = registerFauxProvider();
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "replay me" }],
			api: faux.models[0].api,
			provider: faux.models[0].provider,
			model: faux.models[0].id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1000,
		};
		faux.setResponses([message]);
		const sessionId = "stream-replay";
		const runId = "run-replay";
		const first = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
			body: JSON.stringify({
				sessionId,
				runId,
				staticContext: { systemPrompt: "Replay" },
				model: faux.models[0],
			}),
		});
		expect(first.status).toBe(200);
		await first.text();
		const second = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
			body: JSON.stringify({ sessionId, runId, model: faux.models[0] }),
		});
		expect(second.status).toBe(200);
		const replay = await second.text();
		expect(replay).toContain('"type":"done"');
		expect(replay).toContain("replay me");
	});

	it("clears completed run journals when deleting a session", async () => {
		const faux = registerFauxProvider();
		const makeMessage = (text: string): AssistantMessage => ({
			role: "assistant",
			content: [{ type: "text", text }],
			api: faux.models[0].api,
			provider: faux.models[0].provider,
			model: faux.models[0].id,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 1000,
		});
		faux.setResponses([makeMessage("first"), makeMessage("second")]);
		const sessionId = "deleted-run-session";
		const runId = "reused-run";
		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		let response = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers,
			body: JSON.stringify({ sessionId, runId, staticContext: { systemPrompt: "test" }, model: faux.models[0] }),
		});
		await response.text();
		response = await fetch(`${baseUrl}/api/session/${sessionId}`, {
			method: "DELETE",
			headers: { Authorization: "Bearer test-token" },
		});
		expect(response.status).toBe(200);
		response = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers,
			body: JSON.stringify({ sessionId, runId, staticContext: { systemPrompt: "test" }, model: faux.models[0] }),
		});
		const secondStream = await response.text();
		expect(secondStream).toContain("second");
		expect(faux.state.callCount).toBe(2);
	});

	it("preserves deferred response handles in proxied done events", async () => {
		const faux = registerFauxProvider();
		faux.setResponses([
			{
				role: "assistant",
				content: [],
				api: faux.models[0].api,
				provider: faux.models[0].provider,
				model: faux.models[0].id,
				usage: {
					input: 1,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 1,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "deferred",
				deferred: {
					provider: faux.models[0].provider,
					modelId: faux.models[0].id,
					api: faux.models[0].api,
					id: "deferred-response-1",
				},
				timestamp: 1000,
			},
		]);

		const res = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: "Bearer test-token",
			},
			body: JSON.stringify({
				sessionId: "stream-deferred",
				staticContext: { systemPrompt: "Deferred test" },
				model: faux.models[0],
			}),
		});

		const eventStream = await res.text();
		expect(eventStream).toContain('"reason":"deferred"');
		expect(eventStream).toContain('"id":"deferred-response-1"');
	});

	it("returns 404 for unknown routes with auth", async () => {
		const res = await fetch(`${baseUrl}/unknown`, {
			headers: { Authorization: "Bearer test-token" },
		});
		expect(res.status).toBe(404);
	});

	it("deletes only the requested session, not all sessions", async () => {
		setStaticContext("session-a", { systemPrompt: "A" });
		setStaticContext("session-b", { systemPrompt: "B" });

		expect(getSession("session-a")).toBeDefined();
		expect(getSession("session-b")).toBeDefined();

		const res = await fetch(`${baseUrl}/api/session/session-a`, {
			method: "DELETE",
			headers: { Authorization: "Bearer test-token" },
		});
		expect(res.status).toBe(200);
		const body = (await res.json()) as ServerResponse;
		expect(body.deleted).toBe("session-a");

		expect(getSession("session-a")).toBeUndefined();
		expect(getSession("session-b")).toBeDefined();
	});

	it("serves batched public model catalogs from GET /api/model-catalog", async () => {
		const upstreamHits: string[] = [];
		const upstream = createServer((req, res) => {
			const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
			upstreamHits.push(pathname);
			if (pathname === "/api/models/providers/openai") {
				res.writeHead(200, { "Content-Type": "application/json", ETag: '"openai-etag"' });
				res.end(JSON.stringify([{ id: "gpt-4o", name: "GPT-4o" }]));
				return;
			}
			if (pathname === "/api/models/providers/anthropic") {
				res.writeHead(200, { "Content-Type": "application/json", ETag: '"anthropic-etag"' });
				res.end(JSON.stringify([{ id: "claude-sonnet-4-6", name: "Claude Sonnet" }]));
				return;
			}
			res.writeHead(404);
			res.end("Not found");
		});
		const upstreamPort = await listenOnHost(upstream, "127.0.0.1");
		const catalogDir = join(sessionStoreDir, "batched-catalog");
		const catalogServer = createPiServer(
			{
				authToken: "test-token",
				sessionStoreDir: join(sessionStoreDir, "batched"),
				uploadDir,
			} as Partial<ServerConfig>,
			undefined,
			undefined,
			new PublicModelCatalog(catalogDir, `http://127.0.0.1:${upstreamPort}`),
		);
		const port = await listenOnHost(catalogServer, "127.0.0.1");
		try {
			const res = await fetch(
				`http://127.0.0.1:${port}/api/model-catalog?pi-version=1.2.3&providers=openai,anthropic`,
				{ headers: { Authorization: "Bearer test-token" } },
			);
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				version: string;
				providers: Record<string, { status: number; body?: unknown[]; etag?: string }>;
			};
			expect(body.version).toBe("1.2.3");
			expect(body.providers.openai).toMatchObject({
				status: 200,
				etag: '"openai-etag"',
				body: [{ id: "gpt-4o", name: "GPT-4o" }],
			});
			expect(body.providers.anthropic).toMatchObject({
				status: 200,
				etag: '"anthropic-etag"',
				body: [{ id: "claude-sonnet-4-6", name: "Claude Sonnet" }],
			});
			expect(upstreamHits.sort()).toEqual(["/api/models/providers/anthropic", "/api/models/providers/openai"]);

			const badVersion = await fetch(
				`http://127.0.0.1:${port}/api/model-catalog?pi-version=invalid&providers=openai`,
				{ headers: { Authorization: "Bearer test-token" } },
			);
			expect(badVersion.status).toBe(400);
		} finally {
			await closeTestServer(catalogServer);
			await closeTestServer(upstream);
		}
	});

	it("pushes viewer_watching SSE event to active streams when a viewer subscribes", async () => {
		const sessionId = "viewer-watch-stream";
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text: "watched reply" }],
			api: "cleanup-gate",
			provider: "cleanup-gate-provider",
			model: "cleanup-gate-model",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const stream = createAssistantMessageEventStream();
		const provide = () => stream;
		registerApiProvider({ api: "cleanup-gate", stream: provide, streamSimple: provide });
		const model = { ...compactModel(), api: "cleanup-gate", provider: "cleanup-gate-provider" };

		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		const createObs = await fetch(`${baseUrl}/api/observer`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				observerId: "watch-test",
				sequence: 1,
				create: true,
				cwd: "/w",
				replace: [],
				status: "idle",
				live: { message: null, tools: [] },
			}),
		});
		expect(createObs.status).toBe(200);
		expect(await createObs.json()).toEqual({ accepted: true, watching: false });

		const streamRes = await fetch(`${baseUrl}/api/stream`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId,
				runId: "watch-run",
				staticContext: { systemPrompt: "Watch test" },
				model,
			}),
		});
		expect(streamRes.status).toBe(200);
		const streamReader = streamRes.body!.getReader();
		const decoder = new TextDecoder();
		let streamBuffer = "";

		const login = await fetch(`${baseUrl}/viewer/login`, {
			method: "POST",
			headers: { ...headers, Origin: baseUrl },
		});
		expect(login.status).toBe(200);
		const cookie = login.headers.get("set-cookie")!.split(";")[0];

		const viewerAbort = new AbortController();
		let viewerRes: Response | undefined;
		try {
			viewerRes = await fetch(`${baseUrl}/viewer/api/threads/${sessionId}/events`, {
				headers: { Cookie: cookie },
				signal: viewerAbort.signal,
			});
			expect(viewerRes.status).toBe(200);
			while (!streamBuffer.includes('"type":"viewer_watching"')) {
				const chunk = await Promise.race([
					streamReader.read(),
					new Promise<never>((_, reject) =>
						setTimeout(() => reject(new Error(`Timed out waiting for viewer_watching: ${streamBuffer}`)), 1000),
					),
				]);
				if (chunk.done) break;
				streamBuffer += decoder.decode(chunk.value, { stream: true });
			}
			expect(streamBuffer).toContain('data: {"type":"viewer_watching"}');
		} finally {
			viewerAbort.abort();
			await viewerRes?.body?.cancel().catch(() => {});
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
			await streamReader.cancel().catch(() => {});
		}
	});

	it("registers every built-in classifier and image API for custom provider dispatch", async () => {
		const classifierApis = new Set<string>();
		const imageApis = new Set<string>();
		for (const provider of builtinProviders()) {
			for (const api of provider.classifierApis ?? []) classifierApis.add(api);
			for (const api of provider.imageApis ?? []) imageApis.add(api);
		}
		expect(classifierApis.size).toBeGreaterThan(0);
		expect(imageApis.size).toBeGreaterThan(0);

		const headers = { "Content-Type": "application/json", Authorization: "Bearer test-token" };
		for (const api of classifierApis) {
			const res = await fetch(`${baseUrl}/api/classify`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					sessionId: `custom-classifier-${api}`,
					runId: `run-${api}`,
					ephemeral: true,
					model: {
						type: "classifier",
						id: "custom-model",
						name: "Custom",
						api,
						provider: "custom-unlisted-provider",
						baseUrl: "http://127.0.0.1:1",
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 4096,
					},
					context: { messages: [] },
					options: { apiKey: "test-key", maxRetries: 0, timeoutMs: 50 },
				}),
			});
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).not.toContain(`No classifier API registered on pi-server: ${api}`);
		}
		for (const api of imageApis) {
			const res = await fetch(`${baseUrl}/api/generate-images`, {
				method: "POST",
				headers,
				body: JSON.stringify({
					sessionId: `custom-image-${api}`,
					runId: `run-${api}`,
					ephemeral: true,
					model: {
						type: "image",
						id: "custom-image-model",
						name: "Custom Image",
						api,
						provider: "custom-unlisted-provider",
						baseUrl: "http://127.0.0.1:1",
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
					context: { prompt: "test" },
					options: { apiKey: "test-key", maxRetries: 0, timeoutMs: 50 },
				}),
			});
			expect(res.status).toBe(200);
			const text = await res.text();
			expect(text).not.toContain(`No image API registered on pi-server: ${api}`);
		}
	});
});
