import type { JsonValue } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import {
	type AntigravityNormalizedCall,
	isJsonObject,
	mergeJsonValueLossless,
	parseAcpSessionUpdate,
} from "../src/core/antigravity-acp-protocol.ts";
import {
	AntigravityNativeTools,
	AntigravityPlanReducer,
	type AntigravityPlanSnapshot,
	type AntigravityToolDisplay,
	type AntigravityToolRecord,
} from "../src/core/antigravity-native-tools.ts";
import {
	type AntigravitySubagentSnapshot,
	AntigravitySubagentTracker,
	applyAntigravitySubagentEvent,
	buildAntigravitySubagentTree,
} from "../src/core/antigravity-subagents.ts";
import {
	AGY_DELAYED_AND_EDGE_FRAMES,
	AGY_LIVE_CORE_WORKFLOW_FRAMES,
	AGY_SUBAGENT_TREE_FRAMES,
	REPLAY_CHILD_UUID,
	REPLAY_GRANDCHILD_UUID,
	REPLAY_ROOT_SESSION_ID,
	REPLAY_WORKSPACE_ROOT,
} from "./fixtures/antigravity-acp-replay.ts";

/** Collect every non-empty leaf path/value pair inside a JsonValue for 100% lossless retention checks. */
function collectNonEmptyLeaves(value: JsonValue, prefix = ""): Array<[string, JsonValue]> {
	if (value === undefined || value === null || value === "") return [];
	if (Array.isArray(value)) {
		if (value.length === 0) return [];
		return value.flatMap((item, index) => collectNonEmptyLeaves(item, `${prefix}[${index}]`));
	}
	if (isJsonObject(value)) {
		const entries = Object.entries(value);
		if (entries.length === 0) return [];
		return entries.flatMap(([k, v]) =>
			v === undefined ? [] : collectNonEmptyLeaves(v, prefix ? `${prefix}.${k}` : k),
		);
	}
	return [[prefix, value]];
}

function getAtPath(root: JsonValue | undefined, path: string): JsonValue | undefined {
	if (root === undefined) return undefined;
	if (!path) return root;
	const tokens = path.replace(/\[(\d+)\]/g, ".$1").split(".");
	let cur: JsonValue | undefined = root;
	for (const token of tokens) {
		if (cur === undefined || cur === null) return undefined;
		if (Array.isArray(cur)) {
			const idx = Number(token);
			cur = Number.isInteger(idx) ? cur[idx] : undefined;
		} else if (isJsonObject(cur)) {
			cur = cur[token];
		} else {
			return undefined;
		}
	}
	return cur;
}

describe("Antigravity ACP replay harness (100% lossless protocol reduction)", () => {
	it("preserves 100% of rawInput/rawOutput leaf fields, routes all known tools to first-class categories, and folds update_steps in place", () => {
		let clock = 10_000;
		const now = () => {
			clock += 500;
			return clock;
		};
		const plan = new AntigravityPlanReducer();
		const nativeTools = new AntigravityNativeTools(REPLAY_WORKSPACE_ROOT, undefined, now);
		const displays: AntigravityToolDisplay[] = [];
		const records: AntigravityToolRecord[] = [];
		const planUpdates: Array<AntigravityPlanSnapshot | undefined> = [];
		const callsById = new Map<string, AntigravityNormalizedCall>();
		const expectedRawInputById = new Map<string, JsonValue>();
		const expectedRawOutputById = new Map<string, JsonValue>();

		const allFrames = [...AGY_LIVE_CORE_WORKFLOW_FRAMES, ...AGY_DELAYED_AND_EDGE_FRAMES];
		for (const env of allFrames) {
			const parsed = parseAcpSessionUpdate(env.update);
			expect(parsed).toBeDefined();
			if (!parsed || parsed.kind !== "tool_call") continue;

			const { frame } = parsed;
			if (frame.rawInput !== undefined) {
				expectedRawInputById.set(
					frame.toolCallId,
					mergeJsonValueLossless(expectedRawInputById.get(frame.toolCallId), frame.rawInput)!,
				);
			}
			if (frame.rawOutput !== undefined) {
				expectedRawOutputById.set(
					frame.toolCallId,
					mergeJsonValueLossless(expectedRawOutputById.get(frame.toolCallId), frame.rawOutput)!,
				);
			}

			if (frame.name === "update_steps" || nativeTools.hasPlanCall(frame.toolCallId)) {
				const merged = nativeTools.mergePlanSteps(frame);
				callsById.set(frame.toolCallId, merged);
				const res = plan.applyStepsCall(merged);
				if (res.changed) planUpdates.push(res.snapshot);
				continue;
			}

			const change = nativeTools.applyFrame(frame);
			displays.push(change.display);
			callsById.set(frame.toolCallId, change.display.normalized);
			if (change.record) records.push(change.record);
		}

		// 1. Zero agy_other anywhere in displays or normalized calls.
		expect(displays.some((d) => d.toolCall.name.startsWith("agy_"))).toBe(false);
		expect([...callsById.values()].some((c) => c.toolName.startsWith("agy_"))).toBe(false);

		// 2. Every known native tool routed to its dedicated first-class category (only deploy_preview is unknown).
		const categories = new Map([...callsById.values()].map((c) => [c.rawName ?? c.toolName, c.category]));
		expect(categories.get("update_steps")).toBe("plan_steps");
		expect(categories.get("read_file")).toBe("read");
		expect(categories.get("edit_file")).toBe("edit");
		expect(categories.get("write_file")).toBe("edit");
		expect(categories.get("run_command")).toBe("execute");
		expect(categories.get("schedule")).toBe("schedule");
		expect(categories.get("manage_task")).toBe("task_control");
		expect(categories.get("search_web")).toBe("search");
		expect(categories.get("deploy_preview")).toBe("unknown");

		const unknownCall = callsById.get("call_future_deploy")!;
		expect(unknownCall.toolName).toBe("deploy_preview");
		expect(unknownCall.meta).toEqual({ vendor: "antigravity", traceId: "tr-99" });
		expect(unknownCall.extra).toEqual({ protocolTag: "v2-preview" });

		// 3. 100% leaf field retention across EVERY tool call's rawInput and rawOutput.
		for (const [toolCallId, expectedInput] of expectedRawInputById) {
			const actual = callsById.get(toolCallId)?.rawInput;
			for (const [leafPath, leafVal] of collectNonEmptyLeaves(expectedInput)) {
				expect(getAtPath(actual, leafPath)).toEqual(leafVal);
			}
		}
		for (const [toolCallId, expectedOutput] of expectedRawOutputById) {
			const actual = callsById.get(toolCallId)?.rawOutput;
			for (const [leafPath, leafVal] of collectNonEmptyLeaves(expectedOutput)) {
				expect(getAtPath(actual, leafPath)).toEqual(leafVal);
			}
		}

		// 4. update_steps reduced in place: 3 unique state transitions (duplicate dropped), zero chat rows or notes!
		expect(planUpdates).toHaveLength(3);
		expect(planUpdates.at(-1)?.steps).toEqual([
			{ title: "Inspect file", status: "completed" },
			{ title: "Edit file", status: "completed" },
			{ title: "Schedule check", status: "completed" },
		]);
		expect(displays.some((d) => d.toolCall.name === "update_steps")).toBe(false);
		expect(records.some((r) => r.type === "note" && r.text.includes("update_steps"))).toBe(false);

		// 5. Idempotency: delayed rawInput + empty clobber + out-of-order stale frame after completion.
		const delayed = callsById.get("call_delayed_sched")!;
		expect(delayed.status).toBe("completed");
		expect(delayed.rawInput).toEqual({
			DurationSeconds: 30,
			Prompt: "check build",
			nested: { mode: "fast", retries: 2, region: "us-east" },
			extraNote: "arrived-late",
		});
		expect(delayed.rawOutput).toEqual({ scheduled: true, exit_code: 0 });
		expect(delayed.durationMs).toBeGreaterThan(0);

		// 6. Standard Pi built-in translation & Windows /C:/ path normalization.
		const readDisplay = displays.find((d) => d.toolCall.id === "call_15930399649714665408" && d.type === "end")!;
		expect(readDisplay.toolCall).toMatchObject({
			name: "read",
			arguments: { path: "sample.txt", offset: 1, limit: 10 },
		});
		const editDisplay = displays.find((d) => d.toolCall.id === "call_15663984416386306860" && d.type === "end")!;
		expect(editDisplay.toolCall).toMatchObject({ name: "edit", arguments: { path: "sample.txt" } });
		expect(editDisplay.type === "end" && editDisplay.result.details.diff).toContain("-2 line 2");
		expect(editDisplay.type === "end" && editDisplay.result.details.diff).toContain("+2 line two");
		const bashDisplay = displays.find((d) => d.toolCall.id === "call_15663984416386308370" && d.type === "end")!;
		expect(bashDisplay.toolCall).toMatchObject({ name: "bash", arguments: { command: "echo probe_ok" } });
	});

	it("reconstructs multi-level subagent trees, routes <childUuid>:<callId> root frames cleanly, and retains inner tool I/O", () => {
		const map = new Map<string, AntigravitySubagentSnapshot>();
		const tracker = new AntigravitySubagentTracker(
			REPLAY_ROOT_SESSION_ID,
			(event) => applyAntigravitySubagentEvent(map, event),
			0,
		);
		const rootTools = new AntigravityNativeTools(REPLAY_WORKSPACE_ROOT);
		const rootDisplays: AntigravityToolDisplay[] = [];

		for (const env of AGY_SUBAGENT_TREE_FRAMES) {
			if (env.sessionId !== REPLAY_ROOT_SESSION_ID) {
				tracker.applyUpdate(env.sessionId, env.update);
				continue;
			}
			const parsed = parseAcpSessionUpdate(env.update, tracker.getKnownSessionIds());
			expect(parsed).toBeDefined();
			if (!parsed) continue;
			if (parsed.kind === "subagent_update") {
				tracker.applyUpdate(REPLAY_ROOT_SESSION_ID, parsed.raw);
			} else if (parsed.kind === "tool_call") {
				if (parsed.frame.wireChildSessionId) {
					tracker.applyChildToolFrame(parsed.frame.wireChildSessionId, parsed.frame);
					continue;
				}
				const change = rootTools.applyFrame(parsed.frame);
				rootDisplays.push(change.display);
				if (change.display.normalized.category === "subagent") {
					tracker.registerInvokeToolCall(REPLAY_ROOT_SESSION_ID, change.display.normalized);
				}
			}
		}

		// Child tool call `<childUuid>:<innerCallId>` must NOT leak into root tool stream.
		expect(rootDisplays.some((d) => d.toolCall.id.includes(REPLAY_CHILD_UUID))).toBe(false);

		const tree = buildAntigravitySubagentTree([...map.values()]);
		expect(tree).toHaveLength(2);
		expect(tree[0]!.snapshot.sessionId).toBe(REPLAY_CHILD_UUID);
		expect(tree[0]!.snapshot.role).toBe("Alpha Reader");
		expect(tree[0]!.snapshot.model).toBe("flash_lite");
		expect(tree[0]!.snapshot.toolCalls?.call_16111326774710352376).toMatchObject({
			toolName: "run_command",
			category: "execute",
			rawInput: { CommandLine: "echo child_ok" },
			rawOutput: { output: "child_ok\r\n", exit_code: 0 },
		});
		// Grandchild is nested under Alpha Reader (depth 1).
		expect(tree[0]!.children).toHaveLength(1);
		expect(tree[0]!.children[0]!.depth).toBe(1);
		expect(tree[0]!.children[0]!.snapshot.sessionId).toBe(REPLAY_GRANDCHILD_UUID);
		expect(tree[0]!.children[0]!.snapshot.toolCalls?.["gc-read-1"]?.rawOutput).toEqual({
			content: "export const alpha = 42;",
		});

		expect(tree[1]!.snapshot.sessionId).toBe("child-beta");
		expect(tree[1]!.snapshot.status).toBe("completed");
	});
});
