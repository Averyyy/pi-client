import type { JsonObject } from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import {
	type AntigravityNormalizedCall,
	type AntigravityToolCategory,
	mergeToolCallFrame,
	parseToolCallFrame,
} from "../src/core/antigravity-acp-protocol.ts";
import {
	ANTIGRAVITY_NATIVE_TOOLS_CUSTOM_TYPE,
	type AntigravityPlanSnapshot,
	isAntigravityNativeToolsEntryData,
} from "../src/core/antigravity-native-tools.ts";
import {
	type AntigravitySubagentSnapshot,
	AntigravitySubagentTracker,
	applyAntigravitySubagentEvent,
} from "../src/core/antigravity-subagents.ts";
import { withBuiltInRenderers } from "../src/core/tools/renderers/index.ts";
import { AntigravityPlanWidget } from "../src/modes/interactive/components/antigravity-plan.ts";
import {
	AntigravitySubagentInspector,
	AntigravitySubagentWidget,
} from "../src/modes/interactive/components/antigravity-subagents.ts";
import {
	ANTIGRAVITY_TOOL_RENDERERS,
	getAntigravityToolRenderers,
} from "../src/modes/interactive/components/antigravity-tool-registry.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

initTheme("dark");

const fakeUi = { requestRender: () => {} } as unknown as TUI;

function renderClean(component: { render(width: number): readonly string[] }, width: number): string {
	return stripAnsi(component.render(width).join("\n"));
}

function makeCall(
	category: AntigravityToolCategory,
	overrides: Partial<AntigravityNormalizedCall> & { rawInput?: JsonObject; rawOutput?: JsonObject | string },
): AntigravityNormalizedCall {
	return {
		toolCallId: overrides.toolCallId ?? `call-${category}`,
		innerToolCallId: overrides.innerToolCallId ?? `call-${category}`,
		category,
		toolName: overrides.toolName ?? category,
		rawName: overrides.rawName,
		kind: overrides.kind ?? "other",
		title: overrides.title,
		status: overrides.status ?? "completed",
		rawInput: overrides.rawInput,
		rawOutput: overrides.rawOutput,
		content: overrides.content ?? [],
		locations: overrides.locations ?? [],
		meta: overrides.meta,
		extra: overrides.extra,
		startedAt: overrides.startedAt ?? 1000,
		updatedAt: overrides.updatedAt ?? 2500,
		finishedAt: overrides.finishedAt ?? 2500,
		durationMs: overrides.durationMs ?? 1500,
		translatedToPi: false,
		subagentSessionId: overrides.subagentSessionId,
	};
}

describe("Antigravity TUI rendering components", () => {
	it("renders AntigravityPlanWidget in-place across 80 and 120 columns without emojis", () => {
		const widget = new AntigravityPlanWidget();
		expect(widget.hasEntries()).toBe(false);
		expect(widget.render(80)).toEqual([]);

		const plan: AntigravityPlanSnapshot = {
			source: "steps",
			updatedAt: 1000,
			steps: [
				{ title: "Audit ACP schema", status: "completed" },
				{ title: "Build lossless reducer", status: "in_progress", priority: "high" },
				{ title: "Verify live hydrogen low run", status: "pending" },
			],
		};
		widget.update(plan);
		expect(widget.hasEntries()).toBe(true);

		for (const width of [80, 120]) {
			const text = renderClean(widget, width);
			expect(text).toContain("Plan");
			expect(text).toContain("1/3");
			expect(text).toContain("33%");
			expect(text).toContain("Audit ACP schema");
			expect(text).toContain("Build lossless reducer");
			expect(text).toContain("[high]");
			expect(text).toContain("Verify live hydrogen low run");
		}
	});

	it("renders schedule one-shot countdown ticking live and cron schedules cleanly", () => {
		vi.useFakeTimers();
		vi.setSystemTime(10_000);
		try {
			const oneShotCall = makeCall("schedule", {
				toolName: "schedule",
				rawName: "schedule",
				status: "in_progress",
				startedAt: 10_000,
				finishedAt: undefined,
				durationMs: undefined,
				rawInput: { DurationSeconds: 10, Prompt: "wake up", TimerCondition: "any" },
			});
			const component = new ToolExecutionComponent(
				"schedule",
				oneShotCall.toolCallId,
				oneShotCall.rawInput,
				{ outputPad: 1 },
				getAntigravityToolRenderers("schedule", { getCall: () => oneShotCall }),
				fakeUi,
				"/repo",
			);
			const initial = renderClean(component, 100);
			expect(initial).toContain("schedule");
			expect(initial).toContain("timer 10s");
			expect(initial).toContain("10s left");
			expect(initial).toContain("until: any");
			expect(initial).toContain("prompt: wake up");

			vi.advanceTimersByTime(3000);
			component.invalidate();
			const ticked = renderClean(component, 100);
			expect(ticked).toContain("7s left");

			oneShotCall.status = "completed";
			oneShotCall.durationMs = 10_000;
			component.updateResult({
				content: [{ type: "text", text: '{"fired":true}' }],
				details: { antigravity: oneShotCall },
				isError: false,
				durationMs: 10_000,
			});
			const done = renderClean(component, 100);
			expect(done).toContain("fired");
			expect(done).toContain("10.0s");
			component.dispose();

			const cronCall = makeCall("schedule", {
				toolName: "schedule",
				rawName: "schedule",
				rawInput: {
					CronExpression: "*/5 * * * *",
					Prompt: "poll health",
					IsDaemon: true,
					ExactTiming: true,
					MaxIterations: 4,
				},
			});
			const cronComp = new ToolExecutionComponent(
				"schedule",
				cronCall.toolCallId,
				cronCall.rawInput,
				{ outputPad: 1 },
				getAntigravityToolRenderers("schedule", { getCall: () => cronCall }),
				fakeUi,
				"/repo",
			);
			const cronText = renderClean(cronComp, 100);
			expect(cronText).toContain('cron "*/5 * * * *"');
			expect(cronText).toContain("[daemon] [exact] [max 4]");
			expect(cronText).toContain("prompt: poll health");
			cronComp.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("renders every category in ANTIGRAVITY_TOOL_RENDERERS and preserves all fields on unknown fallback", () => {
		const categories = Object.keys(ANTIGRAVITY_TOOL_RENDERERS) as AntigravityToolCategory[];
		expect(categories.length).toBe(14);

		const subagents: AntigravitySubagentSnapshot[] = [
			{
				sessionId: "sub-1",
				parentSessionId: "root",
				parentToolCallId: "call-subagent",
				title: "Alpha Reader",
				role: "Alpha Reader",
				typeName: "research",
				model: "flash_lite",
				status: "completed",
				startedAt: 1000,
				updatedAt: 3000,
				finishedAt: 3000,
				durationMs: 2000,
				toolCount: 1,
				entries: [
					{
						kind: "tool",
						id: "t-1",
						title: "Read alpha.ts",
						status: "completed",
						summary: "alpha=42",
						normalized: makeCall("read", { rawName: "read_file", rawInput: { Path: "alpha.ts" } }),
					},
				],
			},
			{
				sessionId: "sub-2",
				parentSessionId: "sub-1",
				title: "Grandchild Verifier",
				status: "running",
				startedAt: Date.now() - 1000,
				updatedAt: 2500,
				toolCount: 0,
				entries: [],
			},
		];

		for (const category of categories) {
			const call = makeCall(category, {
				toolCallId: `call-${category}`,
				toolName: category === "unknown" ? "deploy_preview" : category,
				rawName: category === "unknown" ? "deploy_preview" : undefined,
				title: category === "unknown" ? "Deploy Preview" : `${category} sample`,
				rawInput:
					category === "unknown"
						? { env: "prod", canary: true }
						: category === "subagent"
							? { Role: "Alpha Reader", TypeName: "research", Model: "flash_lite", Prompt: "Check alpha" }
							: { paramKey: `val-${category}` },
				rawOutput: { resultKey: `out-${category}` },
				meta: { traceId: "tr-1" },
				extra: { extraKey: "extraVal" },
				subagentSessionId: category === "subagent" ? "sub-1" : undefined,
			});

			const comp = new ToolExecutionComponent(
				call.toolName,
				call.toolCallId,
				call.rawInput,
				{ outputPad: 1 },
				getAntigravityToolRenderers(category, {
					getCall: () => call,
					getSubagents: () => subagents,
				}),
				fakeUi,
				"/repo",
			);
			comp.updateResult({
				content: [{ type: "text", text: `output-${category}` }],
				details: { antigravity: call },
				isError: false,
				durationMs: 1500,
			});

			const collapsed = renderClean(comp, 100);
			expect(collapsed).not.toContain("agy_other");
			expect(collapsed).toContain(`output-${category}`);

			comp.setExpanded(true);
			const expanded = renderClean(comp, 100);
			expect(expanded).toContain("tr-1");
			expect(expanded).toContain("extraVal");
			expect(expanded).toContain(`out-${category}`);
			if (category === "unknown") {
				expect(expanded).toContain("deploy_preview");
				expect(expanded).toContain("env: prod");
				expect(expanded).toContain("canary: true");
			}
			if (category === "subagent") {
				expect(expanded).toContain("Alpha Reader");
				expect(expanded).toContain("Grandchild Verifier");
				expect(expanded).toContain("Read alpha.ts");
			}
			comp.dispose();
		}
	});

	it("renders AntigravitySubagentWidget tree and AntigravitySubagentInspector folding + lossless tool I/O", () => {
		const map = new Map<string, AntigravitySubagentSnapshot>();
		const tracker = new AntigravitySubagentTracker("root", (ev) => applyAntigravitySubagentEvent(map, ev), 0);
		tracker.applyUpdate("root", {
			sessionUpdate: "subagent_update",
			subagentSessionId: "c1",
			title: "Parent Agent",
			model: "flash",
			status: "running",
		});
		tracker.applyUpdate("c1", {
			sessionUpdate: "tool_call",
			toolCallId: "t1",
			name: "search_web",
			kind: "search",
			title: "Search docs",
			status: "completed",
			rawInput: { query: "acp spec" },
			rawOutput: { hits: 5 },
		});
		tracker.applyUpdate("c1", {
			sessionUpdate: "subagent_update",
			subagentSessionId: "g1",
			title: "Nested Child",
			status: "completed",
		});

		const widget = new AntigravitySubagentWidget();
		widget.update([...map.values()]);
		const widgetText = renderClean(widget, 100);
		expect(widgetText).toContain("Parent Agent");
		expect(widgetText).toContain("└─");
		expect(widgetText).toContain("Nested Child");
		widget.dispose();

		const inspector = new AntigravitySubagentInspector([...map.values()], () => {});
		const listOpen = renderClean(inspector, 100);
		expect(listOpen).toContain("▾");
		expect(listOpen).toContain("Nested Child");

		// Collapse Parent Agent branch with Space
		inspector.handleInput(" ");
		const listCollapsed = renderClean(inspector, 100);
		expect(listCollapsed).toContain("▸");
		expect(listCollapsed).not.toContain("Nested Child");

		// Expand and open detail view (Enter)
		inspector.handleInput(" ");
		inspector.handleInput("\r");
		const detailText = renderClean(inspector, 100);
		expect(detailText).toContain("Search docs");
		expect(detailText).toContain("query: acp spec");
		expect(detailText).toContain("hits: 5");
	});

	it("upgrades ToolExecutionComponent identity and delayed args mid-flight", () => {
		const frame1 = parseToolCallFrame({
			sessionUpdate: "tool_call",
			toolCallId: "exec-1",
			title: "Run command",
			kind: "execute",
			status: "in_progress",
		})!;
		let currentCall = mergeToolCallFrame(undefined, frame1, 1000);
		const component = new ToolExecutionComponent(
			currentCall.toolName,
			currentCall.toolCallId,
			{},
			{ outputPad: 1 },
			getAntigravityToolRenderers(currentCall.category, { getCall: () => currentCall }),
			fakeUi,
			"/repo",
		);
		expect(renderClean(component, 80)).toContain("execute");

		const frame2 = parseToolCallFrame({
			sessionUpdate: "tool_call_update",
			toolCallId: "exec-1",
			name: "run_command",
			status: "in_progress",
			rawInput: { CommandLine: "echo upgraded" },
		})!;
		currentCall = mergeToolCallFrame(currentCall, frame2, 1500);
		component.updateToolIdentity("bash", withBuiltInRenderers("bash", undefined));
		component.updateArgs({ command: "echo upgraded" });
		const upgradedText = renderClean(component, 80);
		expect(upgradedText).toContain("$ echo upgraded");
		component.dispose();
	});

	it("validates lossless antigravity_native_tools custom entries at session boundary", () => {
		const call = mergeToolCallFrame(
			undefined,
			parseToolCallFrame({
				sessionUpdate: "tool_call",
				toolCallId: "sched-persist-1",
				name: "schedule",
				title: "Run schedule",
				status: "completed",
				rawInput: { CronExpression: "0 9 * * 1", Prompt: "Weekly status" },
				rawOutput: { taskId: "cron-7" },
			})!,
			1000,
		);
		const validEntryData = {
			messageId: "msg-1",
			calls: [{ contentIndex: 1, call }],
		};
		expect(ANTIGRAVITY_NATIVE_TOOLS_CUSTOM_TYPE).toBe("antigravity_native_tools");
		expect(isAntigravityNativeToolsEntryData(validEntryData)).toBe(true);
		expect(isAntigravityNativeToolsEntryData({ messageId: 123, calls: [] })).toBe(false);
		expect(isAntigravityNativeToolsEntryData({ messageId: "msg-1", calls: [{ contentIndex: "1", call }] })).toBe(
			false,
		);

		const comp = new ToolExecutionComponent(
			call.toolName,
			call.toolCallId,
			call.rawInput,
			{ outputPad: 1 },
			getAntigravityToolRenderers(call.category, { getCall: () => call }),
			fakeUi,
			"/repo",
		);
		comp.updateResult({
			content: [{ type: "text", text: "Scheduled" }],
			details: { antigravity: call },
			isError: false,
			durationMs: call.durationMs,
		});
		comp.setExpanded(true);
		const rendered = renderClean(comp, 90);
		expect(rendered).toContain("0 9 * * 1");
		expect(rendered).toContain("Weekly status");
		expect(rendered).toContain("cron-7");
		comp.dispose();
	});
});
