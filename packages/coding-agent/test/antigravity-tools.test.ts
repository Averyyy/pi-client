import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { type AntigravityToolsServer, openAntigravityTools } from "../src/core/antigravity-tools.ts";

describe("openAntigravityTools MCP server", () => {
	const servers: AntigravityToolsServer[] = [];

	afterEach(() => {
		for (const server of servers.splice(0)) server.close();
	});

	it("broadcasts notifications/tools/list_changed over both MCP 2026-07-28 subscriptions/listen and legacy GET SSE", async () => {
		const baseTools = [
			{
				name: "alpha",
				description: "Alpha tool",
				parameters: Type.Object({ x: Type.String() }),
			},
		];
		const server = await openAntigravityTools(baseTools, () => async () => ({
			toolCall: { type: "toolCall", id: "1", name: "alpha", arguments: {} },
			result: { content: [{ type: "text", text: "ok" }], details: {} },
			isError: false,
		}));
		servers.push(server);

		// MCP 2026-07-28 server/discover
		const discoverRes = await fetch(server.config.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }),
		});
		const discoverJson = (await discoverRes.json()) as {
			result: { supportedVersions: string[]; capabilities: { tools: { listChanged: boolean } } };
		};
		expect(discoverJson.result.capabilities.tools.listChanged).toBe(true);
		expect(discoverJson.result.supportedVersions).toContain("2026-07-28");

		// Open both subscription SSE and legacy GET SSE.
		const subAbort = new AbortController();
		const getAbort = new AbortController();
		const [subRes, getRes] = await Promise.all([
			fetch(server.config.url, {
				method: "POST",
				headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: "sub-99",
					method: "subscriptions/listen",
					params: { notifications: { toolsListChanged: true } },
				}),
				signal: subAbort.signal,
			}),
			fetch(server.config.url, {
				method: "GET",
				headers: { Accept: "text/event-stream" },
				signal: getAbort.signal,
			}),
		]);

		const subReader = subRes.body!.getReader();
		const getReader = getRes.body!.getReader();
		const decoder = new TextDecoder();

		const readUntil = async (
			reader: ReadableStreamDefaultReader<Uint8Array>,
			predicate: (text: string) => boolean,
		) => {
			let acc = "";
			while (!predicate(acc)) {
				const { done, value } = await reader.read();
				if (done) break;
				acc += decoder.decode(value, { stream: true });
			}
			return acc;
		};

		const initialAck = await readUntil(subReader, (text) =>
			text.includes("notifications/subscriptions/acknowledged"),
		);
		expect(initialAck).toContain("sub-99");
		await readUntil(getReader, (text) => text.includes(": ok"));

		// Identical tool list is a no-op and emits nothing.
		expect(server.updateTools([{ ...baseTools[0] }])).toBe(false);

		// Updated tool list with annotations emits notifications/tools/list_changed on both streams.
		const changed = server.updateTools([
			...baseTools,
			{
				name: "beta",
				description: "Beta tool",
				parameters: Type.Object({ y: Type.Number() }),
				annotations: { readOnlyHint: true },
			},
		]);
		expect(changed).toBe(true);
		expect(server.getToolAnnotations("beta")?.readOnlyHint).toBe(true);

		const [subEvent, getEvent] = await Promise.all([
			readUntil(subReader, (text) => text.includes("notifications/tools/list_changed")),
			readUntil(getReader, (text) => text.includes("notifications/tools/list_changed")),
		]);
		expect(subEvent).toContain("notifications/tools/list_changed");
		expect(subEvent).toContain("sub-99");
		expect(getEvent).toContain("notifications/tools/list_changed");

		// tools/list omits annotations when unset and includes them when set.
		const listRes = await fetch(server.config.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
		});
		const listJson = (await listRes.json()) as {
			result: { tools: { name: string; annotations?: object; _meta?: Record<string, unknown> }[] };
		};
		expect(listJson.result.tools[0]).not.toHaveProperty("annotations");
		expect(listJson.result.tools[0]).not.toHaveProperty("_meta");
		expect(listJson.result.tools[1]).not.toHaveProperty("_meta");
		expect(listJson.result.tools[1].annotations).toEqual({ readOnlyHint: true });

		subAbort.abort();
		getAbort.abort();
	});

	it("streams notifications/progress on SSE tools/call and aborts signal on notifications/cancelled", async () => {
		let aborted = false;
		const started = Promise.withResolvers<void>();
		const server = await openAntigravityTools(
			[
				{ name: "prog", description: "Progress tool", parameters: Type.Object({}) },
				{ name: "slow", description: "Slow tool", parameters: Type.Object({}) },
			],
			() => async (call, ctx) => {
				if (call.name === "prog") {
					ctx?.onProgress?.(1, 2, "halfway");
					return {
						toolCall: call,
						result: { content: [{ type: "text", text: "done" }], details: {} },
						isError: false,
					};
				}
				started.resolve();
				await new Promise<void>((resolve) => {
					ctx?.signal.addEventListener(
						"abort",
						() => {
							aborted = true;
							resolve();
						},
						{ once: true },
					);
				});
				return {
					toolCall: call,
					result: { content: [{ type: "text", text: "aborted" }], details: {} },
					isError: true,
				};
			},
		);
		servers.push(server);

		// Progress streaming on POST Accept: text/event-stream
		const progRes = await fetch(server.config.url, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: "call-prog",
				method: "tools/call",
				params: { name: "prog", arguments: {}, _meta: { progressToken: "pt-1" } },
			}),
		});
		expect(progRes.headers.get("content-type")).toContain("text/event-stream");
		const sseBody = await progRes.text();
		expect(sseBody).toContain("notifications/progress");
		expect(sseBody).toContain("pt-1");
		expect(sseBody).toContain("halfway");
		expect(sseBody).toContain("call-prog");

		// Cancellation via notifications/cancelled
		const slowPromise = fetch(server.config.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: "call-slow", method: "tools/call", params: { name: "slow" } }),
		});
		await started.promise;
		const cancelRes = await fetch(server.config.url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/cancelled",
				params: { requestId: "call-slow" },
			}),
		});
		expect(cancelRes.status).toBe(202);
		const slowJson = (await (await slowPromise).json()) as { result: { isError: boolean } };
		expect(aborted).toBe(true);
		expect(slowJson.result.isError).toBe(true);
	});
});
