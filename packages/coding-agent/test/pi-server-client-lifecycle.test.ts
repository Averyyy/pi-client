import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cancelPiServerOperations, resetAllSessionTracking, streamPiServer } from "../src/core/pi-server-client.ts";
import { decodePiServerBody } from "../src/core/pi-server-request.ts";
import { createHarness } from "./suite/harness.ts";

function decodeRequestBody(init?: RequestInit): {
	sessionId?: string;
	runId?: string;
	ephemeral?: boolean;
	staticContext?: unknown;
} {
	if (!init?.body) return {};
	const raw =
		init.body instanceof Uint8Array
			? Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength)
			: Buffer.from(String(init.body), "utf-8");
	return JSON.parse(decodePiServerBody(raw)) as {
		sessionId?: string;
		runId?: string;
		ephemeral?: boolean;
		staticContext?: unknown;
	};
}

const model: Model<"openai-completions"> = {
	id: "test-model",
	name: "Test Model",
	api: "openai-completions",
	provider: "test-provider",
	baseUrl: "http://127.0.0.1:9",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
};
const message: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "ok" }],
	api: model.api,
	provider: model.provider,
	model: model.id,
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 1,
};
const context: Context = { systemPrompt: "test", messages: [] };

describe("pi-server client resource lifecycle", () => {
	beforeEach(() => resetAllSessionTracking());
	afterEach(() => {
		vi.unstubAllGlobals();
		resetAllSessionTracking();
	});

	it("releases static context tracking when the owning session is disposed", async () => {
		const harness = await createHarness();
		const captured: Array<{ path: string; staticContext?: unknown }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				const body = decodeRequestBody(init);
				captured.push({ path: new URL(url).pathname, staticContext: body.staticContext });
				return new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\n`, {
					headers: { "Content-Type": "text/event-stream" },
				});
			}),
		);
		try {
			const sessionId = harness.session.sessionId;
			for await (const _e of await streamPiServer(model, context, { sessionId })) {
				// drain
			}
			for await (const _e of await streamPiServer(model, context, { sessionId })) {
				// drain
			}
			expect(captured).toHaveLength(2);
			expect(captured[0].staticContext).toEqual({ systemPrompt: "test", tools: undefined });
			expect(captured[1].staticContext).toBeUndefined();

			harness.session.dispose();
			for await (const _e of await streamPiServer(model, context, { sessionId })) {
				// drain
			}
			expect(captured).toHaveLength(3);
			expect(captured[2].staticContext).toEqual({ systemPrompt: "test", tools: undefined });
		} finally {
			harness.cleanup();
		}
	});

	it.each(["success", "http-error", "recovered", "recovery-error", "aborted", "cancel-error"] as const)(
		"keeps no session for an ephemeral request after %s while preserving unconfirmed cancellation",
		async (outcome) => {
			const controller = new AbortController();
			let sessionId = "";
			let ephemeral: boolean | undefined;
			let firstStaticContext: unknown;
			let nextStaticContext: unknown;
			let streamCount = 0;
			let abortCount = 0;
			vi.stubGlobal(
				"fetch",
				vi.fn(async (url: string, init?: RequestInit) => {
					const path = new URL(url).pathname;
					const body = decodeRequestBody(init);
					if (path.endsWith("/abort")) {
						abortCount++;
						if (outcome === "cancel-error" && abortCount === 1)
							return Response.json({ error: "cancellation unavailable" }, { status: 503 });
						return Response.json({ ...body, status: "aborted" });
					}
					if (path.includes("/runs/")) {
						if (outcome === "recovery-error") throw new Error("recovery unavailable");
						return Response.json({ status: "completed", message });
					}
					if (path === "/api/stream") {
						streamCount++;
						if (streamCount === 1) {
							sessionId = body.sessionId!;
							ephemeral = body.ephemeral;
							firstStaticContext = body.staticContext;
							if (outcome === "http-error") return Response.json({ error: "rejected" }, { status: 400 });
							if (outcome === "aborted" || outcome === "cancel-error") controller.abort();
							if (outcome !== "success")
								return new Response("", { headers: { "Content-Type": "text/event-stream" } });
						} else {
							nextStaticContext = body.staticContext;
						}
						return new Response(`data: ${JSON.stringify({ type: "done", reason: "stop", message })}\n\n`, {
							headers: { "Content-Type": "text/event-stream" },
						});
					}
					throw new Error(`Unexpected request ${path}`);
				}),
			);
			const stream = await streamPiServer(model, context, { signal: controller.signal });
			for await (const _event of stream) {
				// Wait for terminal delivery and request cleanup.
			}
			expect((await stream.result()).stopReason).toBe(
				outcome === "success" || outcome === "recovered"
					? "stop"
					: outcome === "aborted" || outcome === "cancel-error"
						? "aborted"
						: "error",
			);
			if (outcome === "cancel-error") {
				cleanupSessionResources(sessionId);
				expect(abortCount).toBe(1);
				await cancelPiServerOperations(sessionId);
				expect(abortCount).toBe(2);
			}
			expect(ephemeral).toBe(true);
			expect(firstStaticContext).toBeUndefined();
			const next = await streamPiServer(model, context, { sessionId });
			for await (const _event of next) {
				// Drain a session request under the previous ephemeral identity.
			}
			expect(nextStaticContext).toEqual({ systemPrompt: "test", tools: undefined });
		},
	);
});
