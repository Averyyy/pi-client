import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { Container, type TUI } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { AntigravityPlanWidget } from "../src/modes/interactive/components/antigravity-plan.ts";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type HandleEvent = (this: object, event: AgentSessionEvent) => Promise<void>;
type RenderSessionItems = (this: object, items: readonly AgentMessage[]) => void;

const handleEvent = (InteractiveMode.prototype as unknown as { handleEvent: HandleEvent }).handleEvent;
const renderSessionItems = (InteractiveMode.prototype as unknown as { renderSessionItems: RenderSessionItems })
	.renderSessionItems;
const renderWidgets = (InteractiveMode.prototype as unknown as { renderWidgets: (this: object) => void }).renderWidgets;
const renderWidgetContainer = (
	InteractiveMode.prototype as unknown as { renderWidgetContainer: (...args: unknown[]) => void }
).renderWidgetContainer;
const addMessageToChat = (
	InteractiveMode.prototype as unknown as {
		addMessageToChat: (this: object, message: AgentMessage, options?: object) => void;
	}
).addMessageToChat;

function fakeInteractiveMode() {
	return {
		pendingTools: new Map<string, ToolExecutionComponent>(),
		toolRendererKeys: new Map<string, string>(),
		antigravitySubagentCards: new Map<string, ToolExecutionComponent>(),
		chatContainer: new Container(),
		footer: { invalidate: vi.fn() },
		programStatus: { handleEvent: vi.fn() },
		ui: { requestRender: vi.fn() } as unknown as TUI,
		settingsManager: {
			getShowImages: () => false,
			getImageWidthCells: () => 60,
			getNotices: () => ({ cacheMisses: false, cacheWarming: false, compactionCosts: false, reasoningDrops: false }),
		},
		sessionManager: { getCwd: () => process.cwd(), getEntries: () => [] },
		session: {
			retryAttempt: 0,
			modelRuntime: undefined,
			getAntigravityNativeTool: () => undefined,
			getAntigravitySubagents: () => [],
		},
		toolOutputExpanded: false,
		isInitialized: true,
		hideThinkingBlock: false,
		hiddenThinkingLabel: "Thinking",
		outputPad: 1,
		getMarkdownThemeWithSettings: () => getMarkdownTheme(),
		getMarkdownTransformers: () => [],
		getRegisteredToolDefinition: () => undefined,
		resolveToolRenderer: () => ({ key: "default", definition: undefined }),
		maybeShowInstallChangeWarning: vi.fn(),
		maybeSuggestBugReport: vi.fn(),
		maybeShowThinkingDropNotice: vi.fn(),
		maybeShowCacheMissNotice: vi.fn(),
		addMessageToChat,
	};
}

function reply(
	content: AssistantMessage["content"],
	overrides: Partial<Pick<AssistantMessage, "stopReason" | "errorMessage" | "provider">> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "test-api",
		provider: overrides.provider ?? "test-provider",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: overrides.stopReason ?? "stop",
		...(overrides.errorMessage ? { errorMessage: overrides.errorMessage } : {}),
		timestamp: 1,
	};
}

function toolResult(toolCallId: string, toolName: string, text: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 2,
	};
}

function renderedChat(container: Container): string {
	return stripAnsi(container.render(120).join("\n"));
}

function expectInOrder(text: string, needles: readonly string[]): void {
	let cursor = -1;
	for (const needle of needles) {
		const index = text.indexOf(needle, cursor + 1);
		expect(index, `Expected "${needle}" after offset ${cursor} in:\n${text}`).toBeGreaterThan(cursor);
		cursor = index;
	}
}

describe("InteractiveMode tool rows for tools that run mid-reply", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("keeps one row and renders reply text below the tool call when a call finishes mid-reply", async () => {
		const mode = fakeInteractiveMode();
		const toolCall = { type: "toolCall" as const, id: "call-1", name: "read", arguments: { path: "a.txt" } };
		const ids = { toolCallId: toolCall.id, toolName: toolCall.name };
		const events: AgentSessionEvent[] = [
			{ type: "message_start", message: reply([]) },
			{ type: "tool_execution_start", ...ids, args: toolCall.arguments },
			{
				type: "tool_execution_end",
				...ids,
				result: { content: [{ type: "text", text: "done-output" }], details: {} },
				isError: false,
			},
			// Antigravity places the executed call in its reply after the call has finished, then keeps streaming.
			{ type: "message_update", message: reply([toolCall]), assistantMessageEvent: { type: "toolcall_end" } },
			{
				type: "message_update",
				message: reply([toolCall, { type: "text", text: "after-reply" }]),
				assistantMessageEvent: { type: "text_delta" },
			},
			{ type: "message_end", message: reply([toolCall, { type: "text", text: "after-reply" }]) },
		] as AgentSessionEvent[];
		for (const event of events) await handleEvent.call(mode, event);
		const rows = mode.chatContainer.children.filter((child) => child instanceof ToolExecutionComponent);
		expect(rows).toHaveLength(1);
		expect(mode.pendingTools.size).toBe(0);
		expectInOrder(renderedChat(mode.chatContainer), ["done-output", "after-reply"]);
	});

	it("renders interleaved thinking, tool calls, and body text in chronological order during streaming", async () => {
		const mode = fakeInteractiveMode();
		const call1 = { type: "toolCall" as const, id: "call-1", name: "bash", arguments: { command: "ls -la" } };
		const call2 = { type: "toolCall" as const, id: "call-2", name: "read", arguments: { path: "hello.txt" } };
		const call3 = { type: "toolCall" as const, id: "call-3", name: "read", arguments: { path: "SKILL.md" } };
		const thought1 = { type: "thinking" as const, thinking: "STEP_1_THINKING" };
		const prelude = { type: "text" as const, text: "STEP_1_PRELUDE" };
		const thought2 = { type: "thinking" as const, thinking: "STEP_2_THINKING" };
		const thought3 = { type: "thinking" as const, thinking: "STEP_3_THINKING" };
		const finalReply = { type: "text" as const, text: "FINAL_ANSWER_BODY" };

		const events: AgentSessionEvent[] = [
			{ type: "message_start", message: reply([]) },
			{ type: "message_update", message: reply([thought1]), assistantMessageEvent: { type: "thinking_delta" } },
			{ type: "message_update", message: reply([thought1, prelude]), assistantMessageEvent: { type: "text_delta" } },
			{ type: "tool_execution_start", toolCallId: call1.id, toolName: call1.name, args: call1.arguments },
			{
				type: "tool_execution_end",
				toolCallId: call1.id,
				toolName: call1.name,
				result: { content: [{ type: "text", text: "TOOL_1_RESULT" }], details: {} },
				isError: false,
			},
			{
				type: "message_update",
				message: reply([thought1, prelude, call1]),
				assistantMessageEvent: { type: "toolcall_end" },
			},
			{
				type: "message_update",
				message: reply([thought1, prelude, call1, thought2]),
				assistantMessageEvent: { type: "thinking_delta" },
			},
			{ type: "tool_execution_start", toolCallId: call2.id, toolName: call2.name, args: call2.arguments },
			{ type: "tool_execution_start", toolCallId: call3.id, toolName: call3.name, args: call3.arguments },
			{
				type: "tool_execution_end",
				toolCallId: call3.id,
				toolName: call3.name,
				result: { content: [{ type: "text", text: "TOOL_3_RESULT" }], details: {} },
				isError: false,
			},
			{
				type: "tool_execution_end",
				toolCallId: call2.id,
				toolName: call2.name,
				result: { content: [{ type: "text", text: "TOOL_2_RESULT" }], details: {} },
				isError: false,
			},
			{
				type: "message_update",
				message: reply([thought1, prelude, call1, thought2, call3, call2]),
				assistantMessageEvent: { type: "toolcall_end" },
			},
			{
				type: "message_update",
				message: reply([thought1, prelude, call1, thought2, call3, call2, thought3]),
				assistantMessageEvent: { type: "thinking_delta" },
			},
			{
				type: "message_update",
				message: reply([thought1, prelude, call1, thought2, call3, call2, thought3, finalReply]),
				assistantMessageEvent: { type: "text_delta" },
			},
			{
				type: "message_end",
				message: reply([thought1, prelude, call1, thought2, call3, call2, thought3, finalReply]),
			},
		] as AgentSessionEvent[];

		for (const event of events) await handleEvent.call(mode, event);

		expect(mode.chatContainer.children.map((child) => child.constructor.name)).toEqual([
			"AssistantMessageComponent",
			"ToolExecutionComponent",
			"AssistantMessageComponent",
			"ToolExecutionComponent",
			"ToolExecutionComponent",
			"AssistantMessageComponent",
		]);
		expectInOrder(renderedChat(mode.chatContainer), [
			"STEP_1_THINKING",
			"STEP_1_PRELUDE",
			"TOOL_1_RESULT",
			"STEP_2_THINKING",
			"TOOL_2_RESULT",
			"TOOL_3_RESULT",
			"STEP_3_THINKING",
			"FINAL_ANSWER_BODY",
		]);

		// Only the final trailing AssistantMessageComponent emits OSC 133 final-answer zone markers.
		const segments = mode.chatContainer.children.filter((child) => child instanceof AssistantMessageComponent);
		expect(segments).toHaveLength(3);
		expect(segments[0]!.render(80).join("\n")).not.toContain("\x1b]133;A\x07");
		expect(segments[1]!.render(80).join("\n")).not.toContain("\x1b]133;A\x07");
		expect(segments[2]!.render(80).join("\n")).toContain("\x1b]133;A\x07");
	});

	it("keeps chronological order when a mid-stream native tool is recorded as a text note", async () => {
		const mode = fakeInteractiveMode();
		const thought = { type: "thinking" as const, thinking: "BEFORE_NATIVE_TOOL" };
		const note = { type: "text" as const, text: "[Antigravity ran: Search workspace]" };
		const finalReply = { type: "text" as const, text: "AFTER_NATIVE_TOOL" };

		const events: AgentSessionEvent[] = [
			{ type: "message_start", message: reply([]) },
			{ type: "message_update", message: reply([thought]), assistantMessageEvent: { type: "thinking_delta" } },
			{ type: "tool_execution_start", toolCallId: "native-1", toolName: "agy_search", args: { title: "Search" } },
			{
				type: "tool_execution_end",
				toolCallId: "native-1",
				toolName: "agy_search",
				result: { content: [{ type: "text", text: "NATIVE_SEARCH_OUTPUT" }], details: {} },
				isError: false,
			},
			{
				type: "message_update",
				message: reply([thought, note, finalReply]),
				assistantMessageEvent: { type: "text_delta" },
			},
			{ type: "message_end", message: reply([thought, note, finalReply]) },
		] as AgentSessionEvent[];

		for (const event of events) await handleEvent.call(mode, event);

		expectInOrder(renderedChat(mode.chatContainer), [
			"BEFORE_NATIVE_TOOL",
			"NATIVE_SEARCH_OUTPUT",
			"[Antigravity ran: Search workspace]",
			"AFTER_NATIVE_TOOL",
		]);
	});

	it("reorders pre-tool thinking above the tool row if tool_execution_start arrives a tick before thinking", async () => {
		const mode = fakeInteractiveMode();
		const thought = { type: "thinking" as const, thinking: "EARLY_THOUGHT" };
		const call = { type: "toolCall" as const, id: "native-read", name: "read", arguments: { path: "a.txt" } };
		const finalReply = { type: "text" as const, text: "FINAL_TEXT" };

		const events: AgentSessionEvent[] = [
			{ type: "message_start", message: reply([]) },
			{ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments },
			{ type: "message_update", message: reply([thought]), assistantMessageEvent: { type: "thinking_delta" } },
			{
				type: "tool_execution_end",
				toolCallId: call.id,
				toolName: call.name,
				result: { content: [{ type: "text", text: "READ_OUT" }], details: {} },
				isError: false,
			},
			{
				type: "message_update",
				message: reply([thought, call]),
				assistantMessageEvent: { type: "toolcall_end" },
			},
			{
				type: "message_update",
				message: reply([thought, call, finalReply]),
				assistantMessageEvent: { type: "text_delta" },
			},
			{ type: "message_end", message: reply([thought, call, finalReply]) },
		] as AgentSessionEvent[];

		for (const event of events) await handleEvent.call(mode, event);

		expectInOrder(renderedChat(mode.chatContainer), ["EARLY_THOUGHT", "READ_OUT", "FINAL_TEXT"]);
	});

	it("preserves succeeded mid-stream tool results and renders trailing turn errors at the bottom", async () => {
		const mode = fakeInteractiveMode();
		const thought = { type: "thinking" as const, thinking: "BEFORE_ERROR" };
		const call = { type: "toolCall" as const, id: "call-ok", name: "bash", arguments: { command: "echo ok" } };

		const events: AgentSessionEvent[] = [
			{ type: "message_start", message: reply([]) },
			{ type: "message_update", message: reply([thought]), assistantMessageEvent: { type: "thinking_delta" } },
			{ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments },
			{
				type: "tool_execution_end",
				toolCallId: call.id,
				toolName: call.name,
				result: { content: [{ type: "text", text: "OK_TOOL_OUTPUT" }], details: {} },
				isError: false,
			},
			{ type: "message_update", message: reply([thought, call]), assistantMessageEvent: { type: "toolcall_end" } },
			{
				type: "message_end",
				message: reply([thought, call], {
					stopReason: "error",
					errorMessage: "Antigravity reached its turn request limit",
				}),
			},
		] as AgentSessionEvent[];

		for (const event of events) await handleEvent.call(mode, event);

		expectInOrder(renderedChat(mode.chatContainer), [
			"BEFORE_ERROR",
			"OK_TOOL_OUTPUT",
			"Error: Antigravity reached its turn request limit",
		]);
	});

	it("renders interleaved thinking, tool calls, and body text in chronological order on session reload", () => {
		const mode = fakeInteractiveMode();
		const call1 = { type: "toolCall" as const, id: "call-1", name: "bash", arguments: { command: "ls -la" } };
		const call2 = { type: "toolCall" as const, id: "call-2", name: "read", arguments: { path: "hello.txt" } };
		const assistant = reply([
			{ type: "thinking", thinking: "RELOAD_THOUGHT_1" },
			call1,
			{ type: "thinking", thinking: "RELOAD_THOUGHT_2" },
			call2,
			{ type: "thinking", thinking: "RELOAD_THOUGHT_3" },
			{ type: "text", text: "RELOAD_FINAL_ANSWER" },
		]);

		renderSessionItems.call(mode, [
			assistant,
			toolResult(call1.id, call1.name, "RELOAD_TOOL_1_OUTPUT"),
			toolResult(call2.id, call2.name, "RELOAD_TOOL_2_OUTPUT"),
		]);

		expect(mode.pendingTools.size).toBe(0);
		expect(mode.chatContainer.children.map((child) => child.constructor.name)).toEqual([
			"AssistantMessageComponent",
			"ToolExecutionComponent",
			"AssistantMessageComponent",
			"ToolExecutionComponent",
			"AssistantMessageComponent",
		]);
		expectInOrder(renderedChat(mode.chatContainer), [
			"RELOAD_THOUGHT_1",
			"RELOAD_TOOL_1_OUTPUT",
			"RELOAD_THOUGHT_2",
			"RELOAD_TOOL_2_OUTPUT",
			"RELOAD_THOUGHT_3",
			"RELOAD_FINAL_ANSWER",
		]);
	});

	it("preserves persisted tool results on reload when an assistant turn errored after tools finished", () => {
		const mode = fakeInteractiveMode();
		const call = { type: "toolCall" as const, id: "call-1", name: "bash", arguments: { command: "echo hi" } };
		const assistant = reply([{ type: "thinking", thinking: "BEFORE_FAIL" }, call], {
			stopReason: "error",
			errorMessage: "Turn failed later",
		});

		renderSessionItems.call(mode, [assistant, toolResult(call.id, call.name, "PERSISTED_TOOL_OUTPUT")]);

		expectInOrder(renderedChat(mode.chatContainer), [
			"BEFORE_FAIL",
			"PERSISTED_TOOL_OUTPUT",
			"Error: Turn failed later",
		]);
	});

	it("hides synthetic Antigravity plan-sync todo cards during live streaming and session reload while preserving non-agy todo calls", async () => {
		const liveMode = fakeInteractiveMode();
		const syntheticPrefixed = {
			type: "toolCall" as const,
			id: "agy-plan-123",
			name: "todo",
			arguments: { action: "list" },
		};
		const syntheticLegacy = {
			type: "toolCall" as const,
			id: "legacy-uuid",
			name: "todo",
			arguments: { action: "list" },
		};
		const agyMessage = reply([syntheticPrefixed, syntheticLegacy, { type: "text", text: "PLAN_SYNCED_TEXT" }], {
			provider: "google-antigravity",
		});

		await handleEvent.call(liveMode, {
			type: "message_start",
			message: reply([], { provider: "google-antigravity" }),
		});
		await handleEvent.call(liveMode, {
			type: "message_update",
			message: agyMessage,
			assistantMessageEvent: { type: "text_delta" },
		} as AgentSessionEvent);
		await handleEvent.call(liveMode, { type: "message_end", message: agyMessage });
		await handleEvent.call(liveMode, {
			type: "message_end",
			message: toolResult(syntheticPrefixed.id, "todo", "[completed] Step 1"),
		});
		expect(liveMode.chatContainer.children.filter((child) => child instanceof ToolExecutionComponent)).toHaveLength(
			0,
		);
		expect(liveMode.pendingTools.size).toBe(0);
		expect(renderedChat(liveMode.chatContainer)).toContain("PLAN_SYNCED_TEXT");

		const reloadMode = fakeInteractiveMode();
		renderSessionItems.call(reloadMode, [
			agyMessage,
			toolResult(syntheticPrefixed.id, "todo", "[completed] Step 1"),
			toolResult(syntheticLegacy.id, "todo", "[pending] Step 2"),
		]);
		expect(reloadMode.chatContainer.children.filter((child) => child instanceof ToolExecutionComponent)).toHaveLength(
			0,
		);
		expect(reloadMode.pendingTools.size).toBe(0);
		expect(renderedChat(reloadMode.chatContainer)).toContain("PLAN_SYNCED_TEXT");

		const nonAgyMode = fakeInteractiveMode();
		const realTodoCall = {
			type: "toolCall" as const,
			id: "todo-1",
			name: "todo",
			arguments: { action: "list" },
		};
		const nonAgyMessage = reply([realTodoCall], { provider: "openai" });
		renderSessionItems.call(nonAgyMode, [nonAgyMessage, toolResult(realTodoCall.id, "todo", "REAL_TODO_RESULT")]);
		expect(nonAgyMode.chatContainer.children.filter((child) => child instanceof ToolExecutionComponent)).toHaveLength(
			1,
		);
		expect(renderedChat(nonAgyMode.chatContainer)).toContain("REAL_TODO_RESULT");
	});

	it("settles live pending synthetic tool results like ask_user_question on message_end", async () => {
		const mode = fakeInteractiveMode();
		const askCall = {
			type: "toolCall" as const,
			id: "ask-1",
			name: "ask_user_question",
			arguments: { questions: [] },
		};
		const assistant = reply([askCall], { provider: "google-antigravity" });
		await handleEvent.call(mode, { type: "message_start", message: reply([], { provider: "google-antigravity" }) });
		await handleEvent.call(mode, { type: "message_end", message: assistant });
		expect(mode.pendingTools.has(askCall.id)).toBe(true);
		await handleEvent.call(mode, {
			type: "message_end",
			message: toolResult(askCall.id, "ask_user_question", "USER_ANSWERED"),
		});
		expect(mode.pendingTools.has(askCall.id)).toBe(false);
		expect(renderedChat(mode.chatContainer)).toContain("USER_ANSWERED");
	});

	it("suppresses rpiv-todos while AntigravityPlanWidget is active under google-antigravity and restores it after switching models", () => {
		const planWidget = new AntigravityPlanWidget();
		planWidget.update({
			source: "steps",
			updatedAt: 1000,
			steps: [{ title: "Native step", status: "in_progress" }],
		});
		const rpivTodosWidget = { render: () => ["RPIV_TODOS_WIDGET"], invalidate: () => {} };
		const otherWidget = { render: () => ["OTHER_WIDGET"], invalidate: () => {} };
		const mode = {
			...fakeInteractiveMode(),
			widgetContainerAbove: new Container(),
			widgetContainerBelow: new Container(),
			extensionWidgetsAbove: new Map([
				["rpiv-todos", rpivTodosWidget],
				["other", otherWidget],
			]),
			extensionWidgetsBelow: new Map(),
			antigravityPlanWidget: planWidget,
			renderWidgetContainer,
			session: {
				model: { provider: "google-antigravity", id: "gemini-test" },
				retryAttempt: 0,
				modelRuntime: undefined,
				getAntigravityNativeTool: () => undefined,
				getAntigravitySubagents: () => [],
			},
		};

		renderWidgets.call(mode);
		const agyText = renderedChat(mode.widgetContainerAbove);
		expect(agyText).toContain("Native step");
		expect(agyText).not.toContain("RPIV_TODOS_WIDGET");
		expect(agyText).toContain("OTHER_WIDGET");

		// Simulate switching away from google-antigravity and clearing AntigravityPlanWidget.
		mode.session.model = { provider: "openai", id: "gpt-test" };
		planWidget.update(undefined);
		renderWidgets.call(mode);
		const switchedText = renderedChat(mode.widgetContainerAbove);
		expect(switchedText).not.toContain("Native step");
		expect(switchedText).toContain("RPIV_TODOS_WIDGET");
		expect(switchedText).toContain("OTHER_WIDGET");
	});
});
