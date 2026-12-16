import { describe, expect, it, vi } from "vitest";
import {
	type AntigravitySubagentEvent,
	type AntigravitySubagentSnapshot,
	AntigravitySubagentTracker,
	applyAntigravitySubagentEvent,
	buildAntigravitySubagentTree,
} from "../src/core/antigravity-subagents.ts";

describe("AntigravitySubagentTracker", () => {
	it("coalesces rapid text deltas, tracks child tools and thoughts, and settles on finish()", async () => {
		vi.useFakeTimers();
		try {
			const events: AntigravitySubagentEvent[] = [];
			const map = new Map<string, AntigravitySubagentSnapshot>();
			const tracker = new AntigravitySubagentTracker(
				"root-session",
				(event) => {
					events.push(event);
					applyAntigravitySubagentEvent(map, event);
				},
				50,
			);

			tracker.linkToolCall("call-1", "child-1", "Search codebase");
			tracker.applyUpdate("root-session", {
				sessionUpdate: "subagent_update",
				subagentSessionId: "child-1",
				title: "Code Searcher",
				status: "running",
			});

			// Rapid deltas within 50ms coalesce into a single append event.
			tracker.applyUpdate("child-1", {
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "Think " },
			});
			tracker.applyUpdate("child-1", {
				sessionUpdate: "agent_thought_chunk",
				content: { type: "text", text: "hard" },
			});
			expect(events.filter((event) => event.kind === "append")).toHaveLength(0);

			vi.advanceTimersByTime(55);
			const thoughtAppends = events.filter((event) => event.kind === "append");
			expect(thoughtAppends).toHaveLength(1);
			expect(thoughtAppends[0]).toMatchObject({ entryKind: "thought", delta: "Think hard" });

			// Starting a tool call flushes pending text deltas before recording the tool.
			tracker.applyUpdate("child-1", {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Running grep" },
			});
			tracker.applyUpdate("child-1", {
				sessionUpdate: "tool_call",
				toolCallId: "t1",
				title: "grep src/",
				status: "in_progress",
			});
			expect(map.get("child-1")).toMatchObject({
				parentToolCallId: "call-1",
				title: "Code Searcher",
				activeTool: "grep src/",
				toolCount: 1,
			});

			tracker.applyUpdate("child-1", {
				sessionUpdate: "tool_call_update",
				toolCallId: "t1",
				status: "completed",
				rawOutput: "3 matches",
			});
			expect(map.get("child-1")?.activeTool).toBeUndefined();

			// Spawn a second subagent that stays running until parent finish() cancels it.
			tracker.applyUpdate("root-session", {
				sessionUpdate: "subagent_update",
				subagentSessionId: "child-2",
				title: "Orphan Worker",
				status: "running",
			});
			tracker.finish("cancelled");
			expect(map.get("child-1")?.status).toBe("cancelled");
			expect(map.get("child-2")?.status).toBe("cancelled");
		} finally {
			vi.useRealTimers();
		}
	});

	it("bounds retained entries to 200 items and 64KB text per subagent", () => {
		const map = new Map<string, AntigravitySubagentSnapshot>();
		applyAntigravitySubagentEvent(map, {
			kind: "upsert",
			sessionId: "sub-bounded",
			parentSessionId: "root",
			title: "Heavy worker",
			status: "running",
			timestamp: 1,
		});

		for (let i = 0; i < 240; i++) {
			applyAntigravitySubagentEvent(map, {
				kind: "tool",
				sessionId: "sub-bounded",
				id: `tool-${i}`,
				title: `Tool ${i}`,
				status: "completed",
				summary: "x".repeat(500),
				timestamp: 2 + i,
			});
		}

		const snapshot = map.get("sub-bounded")!;
		expect(snapshot.toolCount).toBe(240);
		expect(snapshot.entries.length).toBeLessThanOrEqual(200);
		const totalSize = snapshot.entries.reduce(
			(sum, entry) =>
				sum + (entry.kind === "tool" ? entry.title.length + (entry.summary?.length ?? 0) : entry.text.length),
			0,
		);
		expect(totalSize).toBeLessThanOrEqual(64 * 1024);
	});

	it("builds cycle-safe multi-level subagent trees from flat snapshots", () => {
		const map = new Map<string, AntigravitySubagentSnapshot>();
		const tracker = new AntigravitySubagentTracker("root", (ev) => applyAntigravitySubagentEvent(map, ev), 0);
		tracker.applyUpdate("root", {
			sessionUpdate: "subagent_update",
			subagentSessionId: "c1",
			title: "Child 1",
			status: "running",
		});
		tracker.applyUpdate("c1", {
			sessionUpdate: "subagent_update",
			subagentSessionId: "g1",
			title: "Grandchild 1",
			status: "running",
		});
		const tree = buildAntigravitySubagentTree([...map.values()]);
		expect(tree).toHaveLength(1);
		expect(tree[0]!.depth).toBe(0);
		expect(tree[0]!.children).toHaveLength(1);
		expect(tree[0]!.children[0]!.depth).toBe(1);
		expect(tree[0]!.children[0]!.snapshot.sessionId).toBe("g1");
	});
});
