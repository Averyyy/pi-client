import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	attachPiServerAntigravitySession,
	listPiServerAntigravitySessions,
	resetAllSessionTracking,
	streamPiServerAntigravity,
} from "../../coding-agent/src/core/pi-server-client.ts";
import { decodePiServerBody } from "../../coding-agent/src/core/pi-server-request.ts";
import { createPiServer } from "../src/server.ts";
import { clearAllSessions } from "../src/session-store.ts";

describe("pi-server Antigravity transport optimization & session endpoints", () => {
	let rootDir: string;
	let homeDir: string;
	let storeDir: string;
	let server: Server | undefined;
	let baseUrl: string;
	const model: Model<"google-antigravity"> = {
		id: "gemini-test",
		name: "Gemini Test",
		provider: "google-antigravity",
		api: "google-antigravity",
		baseUrl: "http://127.0.0.1",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 0,
		maxTokens: 0,
	};

	const startServer = async (sessionStoreDir: string) => {
		if (server) {
			server.closeAllConnections();
			await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
		}
		server = createPiServer({ sessionStoreDir, accountStoreDir: join(rootDir, "accounts"), authToken: "tok" });
		await new Promise<void>((resolveListen) => server!.listen(0, "127.0.0.1", resolveListen));
		const addr = server.address();
		if (!addr || typeof addr === "string") throw new Error("Missing address");
		baseUrl = `http://127.0.0.1:${addr.port}`;
		vi.stubEnv("PI_SERVER_URL", baseUrl);
	};

	beforeEach(async () => {
		clearAllSessions();
		resetAllSessionTracking();
		rootDir = mkdtempSync(join(tmpdir(), "pi-server-agy-transport-"));
		homeDir = join(rootDir, "home");
		storeDir = join(rootDir, "sessions");
		const workspace = join(homeDir, ".pi", "antigravity-workspace");
		mkdirSync(workspace, { recursive: true });
		copyFileSync(resolve(__dirname, "../../coding-agent/test/fixtures/antigravity-acp.cjs"), join(workspace, "acp"));
		copyFileSync(resolve(__dirname, "../../coding-agent/test/fixtures/antigravity-acp.cjs"), join(rootDir, "acp"));
		writeFileSync(join(rootDir, "signed-in"), "");
		vi.stubEnv("HOME", homeDir);
		vi.stubEnv("USERPROFILE", homeDir);
		vi.stubEnv("PI_ANTIGRAVITY_CLI", process.execPath);
		vi.stubEnv("PI_ACP_FIXTURE_DIR", rootDir);
		vi.stubEnv("PI_SERVER_MODE", "true");
		vi.stubEnv("PI_SERVER_AUTH_TOKEN", "tok");
		await startServer(storeDir);
	});

	afterEach(async () => {
		if (server) {
			server.closeAllConnections();
			await new Promise<void>((resolveClose) => server!.close(() => resolveClose()));
			server = undefined;
		}
		resetAllSessionTracking();
		clearAllSessions();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		rmSync(rootDir, { recursive: true, force: true });
	});

	it("caches static antigravity config by hash across turns and persists across restarts without double-409", async () => {
		const capturedBodies: { body: Record<string, unknown>; status: number }[] = [];
		const originalFetch = globalThis.fetch;
		vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
			const response = await originalFetch(input, init);
			if (String(input).endsWith("/api/stream") && init?.body) {
				const bytes =
					typeof init.body === "string"
						? Buffer.from(init.body, "utf8")
						: init.body instanceof Uint8Array
							? Buffer.from(init.body)
							: Buffer.from(await new Response(init.body).arrayBuffer());
				const body = JSON.parse(decodePiServerBody(bytes)) as Record<string, unknown>;
				capturedBodies.push({ body, status: response.status });
			}
			return response;
		});

		const sessionId = "transport-sess-1";
		const largeInstructions = {
			globalAgentsMd: "G".repeat(12_000),
			skills: [{ name: "skill-1", description: "desc", filePath: "/skills/SKILL.md", baseDir: "/skills" }],
		};
		const makeClient = () => ({
			cwd: "/client/repo",
			toolNames: ["read", "edit"],
			additionalDirectories: ["/extra/dir"],
			autoApproveTools: ["read"],
			syncTodo: true,
			instructions: largeInstructions,
			promptExtension: "Custom extension guidance",
		});

		// Turn 1 uploads full config + configHash.
		const s1 = await streamPiServerAntigravity(
			model,
			{ messages: [{ role: "user", content: "turn1", timestamp: 1 }] },
			{ sessionId, antigravityCwd: "/client/repo" },
			makeClient(),
		);
		const r1 = await s1.result();
		expect(r1.stopReason).toBe("stop");
		const firstReqAgy = capturedBodies[0].body.antigravity as Record<string, unknown>;
		expect(firstReqAgy.config).toBeDefined();
		expect((firstReqAgy.config as Record<string, unknown>).syncTodo).toBe(true);
		expect(typeof firstReqAgy.configHash).toBe("string");

		// Turn 2 sends ONLY { questions, configHash } (< 1KB antigravity payload).
		const s2 = await streamPiServerAntigravity(
			model,
			{
				messages: [
					{ role: "user", content: "turn1", timestamp: 1 },
					r1,
					{ role: "user", content: "turn2", timestamp: 2 },
				],
			},
			{ sessionId, antigravityCwd: "/client/repo" },
			makeClient(),
		);
		const r2 = await s2.result();
		expect(r2.stopReason).toBe("stop");
		const secondReqAgy = capturedBodies[1].body.antigravity as Record<string, unknown>;
		expect(secondReqAgy.config).toBeUndefined();
		expect(Buffer.byteLength(JSON.stringify(secondReqAgy), "utf8")).toBeLessThan(256);

		// Restart with SAME disk store -> config loads from .agy-config.json on first request (status 200, 0 retries).
		await startServer(storeDir);
		const s3 = await streamPiServerAntigravity(
			model,
			{
				messages: [
					{ role: "user", content: "turn1", timestamp: 1 },
					r1,
					{ role: "user", content: "turn2", timestamp: 2 },
					r2,
					{ role: "user", content: "turn3", timestamp: 3 },
				],
			},
			{ sessionId, antigravityCwd: "/client/repo" },
			makeClient(),
		);
		const r3 = await s3.result();
		expect(r3.stopReason).toBe("stop");
		expect(capturedBodies.map((entry) => entry.status)).toEqual([200, 200, 200]);

		// Restart with WIPED store -> at most ONE 409, immediately recovered with full config on retry (200).
		const wipedStore = join(rootDir, "wiped-sessions");
		await startServer(wipedStore);
		const s4 = await streamPiServerAntigravity(
			model,
			{
				messages: [
					{ role: "user", content: "turn1", timestamp: 1 },
					r1,
					{ role: "user", content: "turn2", timestamp: 2 },
					r2,
					{ role: "user", content: "turn3", timestamp: 3 },
					r3,
					{ role: "user", content: "turn4", timestamp: 4 },
				],
			},
			{ sessionId, antigravityCwd: "/client/repo" },
			makeClient(),
		);
		const r4 = await s4.result();
		expect(r4.stopReason).toBe("stop");
		expect(capturedBodies.map((entry) => entry.status)).toEqual([200, 200, 200, 409, 200]);
	});

	it("lists and attaches native Antigravity sessions via /api/antigravity/sessions/*", async () => {
		vi.stubEnv("PI_ACP_FIXTURE_RESUME", "true");
		vi.stubEnv("PI_ACP_FIXTURE_LOAD_NOT_FOUND", "true");
		writeFileSync(join(rootDir, "session-native-42"), "");
		writeFileSync(
			join(rootDir, "sessions.json"),
			JSON.stringify([
				{ sessionId: "native-42", cwd: "/client/project", title: "Saved Task", updatedAt: "2026-12-08T10:00:00Z" },
			]),
		);

		const listed = await listPiServerAntigravitySessions();
		expect(listed).toEqual([
			{ sessionId: "native-42", cwd: "/client/project", title: "Saved Task", updatedAt: "2026-12-08T10:00:00Z" },
		]);

		const attachResult = await attachPiServerAntigravitySession("pi-sess-attach", "native-42", {
			targetCwd: "/client/project",
		});
		expect(attachResult.sessionId).toBe("native-42");
		expect(attachResult.tier).toEqual({ id: "g1-pro-tier", name: "Google AI Pro" });

		// Next turn on that Pi session resumes native-42 cleanly without handoff upload.
		const s = await streamPiServerAntigravity(
			model,
			{ messages: [{ role: "user", content: "resumed turn", timestamp: 1 }] },
			{ sessionId: "pi-sess-attach", antigravityCwd: "/client/project" },
			{ cwd: "/client/project", toolNames: [] },
		);
		const reply = await s.result();
		expect(reply.content.some((block) => block.type === "text" && block.text === "gemini-test: resumed turn")).toBe(
			true,
		);
	});

	it("deletes persisted .agy.json and .agy-config.json files when deleting a session", async () => {
		const sessionId = "transport-delete-1";
		const stream = await streamPiServerAntigravity(
			model,
			{ messages: [{ role: "user", content: "hello before delete", timestamp: 1 }] },
			{ sessionId, antigravityCwd: "/client/repo" },
			{ cwd: "/client/repo", toolNames: ["read"], promptExtension: "delete test" },
		);
		const reply = await stream.result();
		expect(reply.stopReason).toBe("stop");

		const hash = createHash("sha256").update(sessionId).digest("hex");
		const agyRecordPath = join(storeDir, `${hash}.agy.json`);
		const agyConfigPath = join(storeDir, `${hash}.agy-config.json`);
		expect(existsSync(agyRecordPath)).toBe(true);
		expect(existsSync(agyConfigPath)).toBe(true);

		const delRes = await fetch(`${baseUrl}/api/session/${encodeURIComponent(sessionId)}`, {
			method: "DELETE",
			headers: { Authorization: "Bearer tok" },
		});
		expect(delRes.status).toBe(200);
		expect(existsSync(agyRecordPath)).toBe(false);
		expect(existsSync(agyConfigPath)).toBe(false);
	});
});
