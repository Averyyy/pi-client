import { describe, expect, it } from "vitest";
import { AntigravityNativeTools, AntigravityPlanReducer } from "../src/core/antigravity-native-tools.ts";

describe("AntigravityNativeTools", () => {
	it("records a read of one location as Pi's read, relative to the workspace", () => {
		let now = 100;
		const tools = new AntigravityNativeTools("/w", undefined, () => {
			now += 50;
			return now;
		});
		const start = tools.apply({
			sessionUpdate: "tool_call",
			toolCallId: "call-1",
			title: "Read notes",
			kind: "read",
			status: "pending",
			locations: [{ path: "/w/docs/notes.txt", line: 5 }],
		});
		expect(start.display).toMatchObject({
			type: "start",
			toolCall: {
				type: "toolCall",
				id: "call-1",
				name: "read",
				arguments: { path: "docs/notes.txt", offset: 5 },
			},
		});
		const toolCall = {
			type: "toolCall" as const,
			id: "call-1",
			name: "read",
			arguments: { path: "docs/notes.txt", offset: 5 },
		};
		const end = tools.apply({
			sessionUpdate: "tool_call_update",
			toolCallId: "call-1",
			status: "completed",
			content: [{ type: "content", content: { type: "text", text: "line five" } }],
		});
		expect(end).toMatchObject({
			display: {
				type: "end",
				toolCall,
				started: true,
				durationMs: 50,
				result: { content: [{ type: "text", text: "line five" }] },
				isError: false,
			},
			record: {
				type: "tool",
				outcome: {
					toolCall,
					result: { content: [{ type: "text", text: "line five" }] },
					isError: false,
				},
			},
		});
	});

	it("records one diff as Pi's edit, or as write for a new file, and keeps paths outside the workspace", () => {
		const tools = new AntigravityNativeTools("/w");
		tools.apply({ sessionUpdate: "tool_call", toolCallId: "edit", title: "Edit", kind: "edit", status: "pending" });
		expect(
			tools.apply({
				sessionUpdate: "tool_call_update",
				toolCallId: "edit",
				status: "in_progress",
				content: [{ type: "diff", path: "/w/a.ts", oldText: "a", newText: "b" }],
			}),
		).toMatchObject({
			display: {
				type: "update",
				toolCall: { name: "edit", arguments: { path: "a.ts", edits: [{ oldText: "a", newText: "b" }] } },
				content: [{ type: "text", text: "Changed a.ts" }],
			},
		});
		expect(
			tools.apply({
				sessionUpdate: "tool_call",
				toolCallId: "write",
				kind: "edit",
				status: "completed",
				content: [{ type: "diff", path: "/tmp/new.ts", newText: "x" }],
			}),
		).toMatchObject({
			display: { type: "end", started: false },
			record: {
				type: "tool",
				outcome: { toolCall: { name: "write", arguments: { path: "/tmp/new.ts", content: "x" } }, isError: false },
			},
		});
	});

	it("records a command Pi ran in its terminal as Pi's bash, with its output and exit code", () => {
		const tools = new AntigravityNativeTools("/w");
		tools.apply({ sessionUpdate: "tool_call", toolCallId: "run", title: "Run tests", kind: "execute" });
		tools.observe("terminal/create", { command: "npm", args: ["test", "a b"], cwd: "/w/pkg" }, { terminalId: "t1" });
		expect(
			tools.apply({
				sessionUpdate: "tool_call_update",
				toolCallId: "run",
				status: "in_progress",
				content: [{ type: "terminal", terminalId: "t1" }],
			}),
		).toMatchObject({
			display: { type: "update", toolCall: { name: "bash", arguments: { command: "cd pkg && npm test 'a b'" } } },
		});
		tools.observe("terminal/wait_for_exit", { terminalId: "t1" }, { exitCode: 1, signal: null });
		tools.observe("terminal/output", { terminalId: "t1" }, { output: "1 failed", truncated: false });
		expect(tools.apply({ sessionUpdate: "tool_call_update", toolCallId: "run", status: "failed" })).toMatchObject({
			record: {
				type: "tool",
				outcome: {
					toolCall: { name: "bash", arguments: { command: "cd pkg && npm test 'a b'" } },
					result: { content: [{ type: "text", text: "1 failed\n\nCommand exited with code 1" }] },
					isError: true,
				},
			},
		});
	});

	it("keeps canonical names and full rawInput for non-Pi calls instead of flattening to agy_other", () => {
		const tools = new AntigravityNativeTools("/w");
		expect(
			tools.apply({
				sessionUpdate: "tool_call",
				toolCallId: "s",
				name: "search_web",
				title: "Search for foo",
				kind: "search",
				rawInput: { query: "foo" },
			}),
		).toMatchObject({
			display: {
				type: "start",
				toolCall: { type: "toolCall", id: "s", name: "search_web", arguments: { query: "foo" } },
				normalized: { category: "search", toolName: "search_web", rawInput: { query: "foo" } },
			},
		});
		expect(
			tools.apply({
				sessionUpdate: "tool_call_update",
				toolCallId: "s",
				status: "completed",
				rawOutput: { hits: 3 },
			}),
		).toMatchObject({
			display: { type: "end", toolCall: { name: "search_web" } },
			record: { type: "note", text: '[Antigravity ran: Search for foo]\n{"hits":3}' },
		});
		// A command without Pi's terminal and without CommandLine stays unmapped `execute` without inventing bash.
		expect(
			tools.apply({
				sessionUpdate: "tool_call",
				toolCallId: "x",
				title: "Run build",
				kind: "execute",
				status: "failed",
			}),
		).toMatchObject({
			display: { toolCall: { name: "execute" } },
			record: { type: "note", text: "[Antigravity failed: Run build]" },
		});
	});

	it("gives every call agy left open a result when its turn ends", () => {
		const tools = new AntigravityNativeTools("/w");
		tools.apply({ sessionUpdate: "tool_call", toolCallId: "r", kind: "read", locations: [{ path: "/w/a" }] });
		tools.apply({ sessionUpdate: "tool_call", toolCallId: "f", title: "Fetch docs", kind: "fetch" });
		const reason = [{ type: "text", text: "Turn ended" }];
		const finished = tools.finish("Turn ended");
		expect(finished[0]).toMatchObject({
			display: {
				type: "end",
				toolCall: { type: "toolCall", id: "r", name: "read", arguments: { path: "a" } },
				started: true,
				result: { content: reason },
				isError: true,
			},
			record: {
				type: "tool",
				outcome: {
					toolCall: { type: "toolCall", id: "r", name: "read", arguments: { path: "a" } },
					result: { content: reason },
					isError: true,
				},
			},
		});
		expect(finished[1]).toMatchObject({
			record: { type: "note", text: "[Antigravity failed: Fetch docs]\nTurn ended" },
		});
		expect(tools.finish("Turn ended")).toEqual([]);
	});

	it("deduplicates identical plan steps and clears dirty state on consumeTodoEntries()", () => {
		const reducer = new AntigravityPlanReducer();
		expect(reducer.applyPlan(null, [{ content: "Step 1", priority: "high", status: "in_progress" }]).changed).toBe(
			true,
		);
		expect(reducer.applyPlan(null, [{ content: "Step 1", priority: "high", status: "in_progress" }]).changed).toBe(
			false,
		);
		expect(reducer.consumeTodoEntries()).toEqual([{ content: "Step 1", priority: "high", status: "in_progress" }]);
		expect(reducer.consumeTodoEntries()).toBeUndefined();
	});

	it("returns undefined from consumeTodoEntries() when only markdown plan content exists", () => {
		const reducer = new AntigravityPlanReducer();
		expect(reducer.applyPlanMarkdown("md-1", "## Notes\n\nInvestigate edge cases").changed).toBe(true);
		expect(reducer.current()?.markdown).toContain("Investigate edge cases");
		expect(reducer.consumeTodoEntries()).toBeUndefined();
	});
});
