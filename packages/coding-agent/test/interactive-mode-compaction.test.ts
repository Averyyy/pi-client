import type { Usage } from "@earendil-works/pi-ai";
import { Container } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import { ANTIGRAVITY_COMPACTION_CUSTOM_TYPE } from "../src/core/antigravity-acp.ts";
import { createCompactionSummaryMessage } from "../src/core/messages.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";
import { CompactionSummaryMessageComponent } from "../src/modes/interactive/components/compaction-summary-message.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

describe("InteractiveMode compaction events", () => {
	test("uses the compaction cost notice setting for compaction and branch summary costs", () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.065, total: 0.125 },
		};
		const addCompactionCostNotice = Reflect.get(InteractiveMode.prototype, "addCompactionCostNotice") as (
			this: { chatContainer: Container; settingsManager: { getNotices(): { compactionCosts: boolean } } },
			notice: {
				type: "compaction_cost";
				kind: "compaction" | "branch_summary";
				usage: Usage;
			},
		) => void;

		initTheme("dark");
		const enabled = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ compactionCosts: true }) },
		};
		addCompactionCostNotice.call(enabled, { type: "compaction_cost", kind: "compaction", usage });
		addCompactionCostNotice.call(enabled, {
			type: "compaction_cost",
			kind: "branch_summary",
			usage,
		});
		const output = stripAnsi(enabled.chatContainer.render(120).join("\n"));
		expect(output).toContain("Compaction: 100 tokens billed (~$0.13)");
		expect(output).toContain("Branch summary: 100 tokens billed (~$0.13)");

		const disabled = {
			chatContainer: new Container(),
			settingsManager: { getNotices: () => ({ compactionCosts: false }) },
		};
		addCompactionCostNotice.call(disabled, { type: "compaction_cost", kind: "compaction", usage });
		expect(disabled.chatContainer.children).toHaveLength(0);
	});

	test("renders each compaction cost after its summary", () => {
		const currentUsage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.04, total: 0.1 },
		};
		const previousUsage: Usage = {
			input: 1,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: 10,
			cost: { input: 0.001, output: 0.002, cacheRead: 0.003, cacheWrite: 0.004, total: 0.01 },
		};
		const entries: SessionEntry[] = [
			{
				type: "compaction",
				id: "current",
				parentId: "previous",
				timestamp: "2025-01-02T00:00:00Z",
				summary: "current summary",
				firstKeptEntryId: "kept",
				tokensBefore: 200,
				usage: currentUsage,
			},
			{
				type: "compaction",
				id: "previous",
				parentId: null,
				timestamp: "2025-01-01T00:00:00Z",
				summary: "previous summary",
				firstKeptEntryId: "kept",
				tokensBefore: 100,
				usage: previousUsage,
			},
		];
		const fakeThis = {
			sessionManager: { getBranch: () => entries },
			renderSessionItems: vi.fn(),
		};
		const renderSessionEntries = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
			this: typeof fakeThis,
			entries: SessionEntry[],
		) => void;

		renderSessionEntries.call(fakeThis, entries);

		expect(fakeThis.renderSessionItems).toHaveBeenCalledWith(
			[
				expect.objectContaining({ role: "compactionSummary", summary: "current summary" }),
				{ type: "compaction_cost", kind: "compaction", usage: currentUsage },
				expect.objectContaining({ role: "compactionSummary", summary: "previous summary" }),
				{ type: "compaction_cost", kind: "compaction", usage: previousUsage },
			],
			expect.any(Map),
			{ nativeToolNotesByMessage: expect.any(Map) },
		);
		const [items, messageMeta] = fakeThis.renderSessionItems.mock.calls[0] as [
			unknown[],
			Map<unknown, { id: string; timestamp: string }>,
		];
		expect(messageMeta.get(items[0])).toEqual({ id: "current", timestamp: "2025-01-02T00:00:00Z" });
		expect(messageMeta.get(items[2])).toEqual({ id: "previous", timestamp: "2025-01-01T00:00:00Z" });
	});

	test("keeps the conversation above the latest compaction visible and folds entries before the previous compaction", async () => {
		const usage: Usage = {
			input: 10,
			output: 20,
			cacheRead: 30,
			cacheWrite: 40,
			totalTokens: 100,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.03, cacheWrite: 0.065, total: 0.125 },
		};
		const earlierMessage: SessionEntry = {
			type: "message",
			id: "earlier",
			parentId: null,
			timestamp: "2025-01-01T00:00:00Z",
			message: { role: "user", content: [{ type: "text", text: "earlier turn" }], timestamp: 1 },
		};
		const previousCompaction: SessionEntry = {
			type: "compaction",
			id: "previous",
			parentId: "earlier",
			timestamp: "2025-01-01T00:01:00Z",
			summary: "previous summary",
			firstKeptEntryId: "previous",
			tokensBefore: 100,
			usage,
		};
		const keptAboveLatest: SessionEntry = {
			type: "message",
			id: "kept",
			parentId: "previous",
			timestamp: "2025-01-01T00:02:00Z",
			message: { role: "user", content: [{ type: "text", text: "visible above latest" }], timestamp: 2 },
		};
		const latestCompaction: SessionEntry = {
			type: "compaction",
			id: "latest",
			parentId: "kept",
			timestamp: "2025-01-02T00:00:00Z",
			summary: "summary",
			firstKeptEntryId: "kept",
			tokensBefore: 123,
			usage,
		};
		const branch = [earlierMessage, previousCompaction, keptAboveLatest, latestCompaction];
		const fakeThis = {
			isInitialized: true,
			session: { isAborting: false, isWorking: true, isCompacting: false, isRetrying: false },
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			autoCompactionEscapeHandler: undefined as (() => void) | undefined,
			autoCompactionLoader: undefined,
			defaultEditor: {},
			statusContainer: { clear: vi.fn() },
			chatContainer: new Container(),
			outputPad: 1,
			toolOutputExpanded: false,
			pendingTools: new Map(),
			settingsManager: {
				getShowTerminalProgress: () => false,
				getNotices: () => ({ cacheWarming: false, cacheMisses: false, compactionCosts: true }),
			},
			sessionManager: {
				getBranch: vi.fn().mockReturnValue(branch),
				buildContextEntries: vi.fn().mockReturnValue([latestCompaction, keptAboveLatest]),
				getEntries: vi.fn().mockReturnValue(branch),
				getCwd: () => "/tmp",
			},
			getTranscriptEntriesForRender: Reflect.get(InteractiveMode.prototype, "getTranscriptEntriesForRender"),
			renderTranscriptEntries: Reflect.get(InteractiveMode.prototype, "renderTranscriptEntries"),
			renderSessionEntries: Reflect.get(InteractiveMode.prototype, "renderSessionEntries"),
			renderSessionItems: vi.fn(),
			isRenderableTranscriptEntry: Reflect.get(InteractiveMode.prototype, "isRenderableTranscriptEntry"),
			clearChatContainer: Reflect.get(InteractiveMode.prototype, "clearChatContainer"),
			toolRendererKeys: new Map(),
			antigravitySubagentCards: new Map(),
			rebuildChatFromMessages: Reflect.get(InteractiveMode.prototype, "rebuildChatFromMessages"),
			loadedTranscriptEntryIds: new Set<string>(),
			transcriptWindowInitialized: false,
			transcriptLatestCompactionId: undefined as string | undefined,
			transcriptLazyEntries: [] as SessionEntry[],
			showError: vi.fn(),
			showStatus: vi.fn(),
			clearStatusIndicator: vi.fn(),
			restoreWorkingStatusIndicator: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};

		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: {
				type: "compaction_end";
				reason: "manual" | "threshold" | "overflow";
				result: { tokensBefore: number; summary: string; usage?: Usage } | undefined;
				aborted: boolean;
				willRetry: boolean;
				errorMessage?: string;
			},
		) => Promise<void>;

		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "manual",
			result: {
				tokensBefore: 123,
				summary: "summary",
				usage,
			},
			aborted: false,
			willRetry: false,
		});

		expect(fakeThis.transcriptLazyEntries).toEqual([earlierMessage]);
		expect(fakeThis.renderSessionItems).toHaveBeenCalledWith(
			[
				expect.objectContaining({ role: "compactionSummary", summary: "previous summary" }),
				{ type: "compaction_cost", kind: "compaction", usage },
				expect.objectContaining({ role: "user", timestamp: 2 }),
				expect.objectContaining({ role: "compactionSummary", tokensBefore: 123, summary: "summary" }),
				{ type: "compaction_cost", kind: "compaction", usage },
			],
			expect.any(Map),
			{ nativeToolNotesByMessage: expect.any(Map) },
		);
		expect(fakeThis.flushCompactionQueue).toHaveBeenCalledWith({ willRetry: false });
		expect(fakeThis.restoreWorkingStatusIndicator).toHaveBeenCalledTimes(1);
	});

	test("restores the working indicator after compaction while the agent is still streaming", () => {
		const restoreWorkingStatusIndicator = Reflect.get(
			InteractiveMode.prototype,
			"restoreWorkingStatusIndicator",
		) as (this: {
			session: { isWorking: boolean };
			workingVisible: boolean;
			activeStatusIndicator: { kind: string } | undefined;
			showWorkingStatusIndicator: ReturnType<typeof vi.fn>;
			settingsManager: { getShowTerminalProgress(): boolean };
			ui: { terminal: { setProgress: ReturnType<typeof vi.fn> } };
		}) => void;

		const createFakeThis = (
			overrides: { isWorking?: boolean; workingVisible?: boolean; activeStatusIndicator?: { kind: string } } = {},
		) => ({
			session: { isWorking: overrides.isWorking ?? true },
			workingVisible: overrides.workingVisible ?? true,
			activeStatusIndicator: overrides.activeStatusIndicator,
			showWorkingStatusIndicator: vi.fn(),
			settingsManager: { getShowTerminalProgress: () => true },
			ui: { terminal: { setProgress: vi.fn() } },
		});

		const streaming = createFakeThis();
		restoreWorkingStatusIndicator.call(streaming);
		expect(streaming.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(streaming.ui.terminal.setProgress).toHaveBeenCalledWith(true);

		const alreadyWorking = createFakeThis({ activeStatusIndicator: { kind: "working" } });
		restoreWorkingStatusIndicator.call(alreadyWorking);
		expect(alreadyWorking.showWorkingStatusIndicator).not.toHaveBeenCalled();
		expect(alreadyWorking.ui.terminal.setProgress).toHaveBeenCalledWith(true);

		const hidden = createFakeThis({ workingVisible: false });
		restoreWorkingStatusIndicator.call(hidden);
		expect(hidden.showWorkingStatusIndicator).not.toHaveBeenCalled();
		expect(hidden.ui.terminal.setProgress).toHaveBeenCalledWith(true);

		const idle = createFakeThis({ isWorking: false });
		restoreWorkingStatusIndicator.call(idle);
		expect(idle.showWorkingStatusIndicator).not.toHaveBeenCalled();
		expect(idle.ui.terminal.setProgress).not.toHaveBeenCalled();
	});

	test("clears the working indicator when session work finishes", async () => {
		const fakeThis = {
			isInitialized: true,
			session: { isAborting: false, isWorking: false, isCompacting: false, isRetrying: false },
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn(), setBlocked: vi.fn() },
			streamingComponent: undefined,
			streamingMessage: undefined,
			pendingTools: { clear: vi.fn() },
			chatContainer: { removeChild: vi.fn() },
			clearStatusIndicator: vi.fn(),
			checkShutdownRequested: vi.fn().mockResolvedValue(undefined),
			flushPendingBashComponents: vi.fn(),
			settingsManager: { getShowTerminalProgress: () => true },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "agent_end" | "agent_settled" } | { type: "working_state_changed"; working: boolean },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "agent_end" });
		expect(fakeThis.clearStatusIndicator).not.toHaveBeenCalled();
		expect(fakeThis.ui.terminal.setProgress).not.toHaveBeenCalled();

		await handleEvent.call(fakeThis, { type: "agent_settled" });
		expect(fakeThis.clearStatusIndicator).not.toHaveBeenCalled();
		await handleEvent.call(fakeThis, { type: "working_state_changed", working: false });
		expect(fakeThis.clearStatusIndicator).toHaveBeenCalledWith(undefined, true);
		expect(fakeThis.ui.terminal.setProgress).toHaveBeenCalledWith(false);
		expect(fakeThis.checkShutdownRequested).toHaveBeenCalledTimes(2);
	});

	test("restores the working indicator after a retry indicator while still streaming", async () => {
		const fakeThis = {
			isInitialized: true,
			session: { isAborting: false, isWorking: true, isCompacting: false, isRetrying: false },
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn(), setBlocked: vi.fn() },
			retryEscapeHandler: undefined as (() => void) | undefined,
			defaultEditor: { onEscape: vi.fn() },
			clearStatusIndicator: vi.fn(),
			showError: vi.fn(),
			restoreWorkingStatusIndicator: vi.fn(),
			ui: { requestRender: vi.fn() },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "auto_retry_end"; success: boolean; attempt: number },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "auto_retry_end", success: true, attempt: 1 });

		expect(fakeThis.clearStatusIndicator).toHaveBeenCalledWith("retry");
		expect(fakeThis.restoreWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("marks the top of the chat when a compaction entry is appended at a turn boundary", async () => {
		const kept: SessionEntry = {
			type: "message",
			id: "kept",
			parentId: null,
			timestamp: "2025-01-01T00:00:00Z",
			message: { role: "user", content: "kept", timestamp: 0 },
		};
		const compaction: SessionEntry = {
			type: "compaction",
			id: "compaction",
			parentId: "kept",
			timestamp: "2025-01-02T00:00:00Z",
			summary: "summary",
			firstKeptEntryId: "kept",
			tokensBefore: 456,
		};
		const postCompaction: SessionEntry = {
			type: "message",
			id: "post",
			parentId: "compaction",
			timestamp: "2025-01-02T00:00:01Z",
			message: { role: "user", content: "after", timestamp: 1 },
		};
		const fakeThis = {
			isInitialized: true,
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			entriesRenderedByBoundaryCompaction: new Set<string>(),
			sessionManager: {
				getBranch: vi.fn().mockReturnValue([kept, compaction, postCompaction]),
			},
			rebuildChatFromMessages: vi.fn(),
			ui: { requestRender: vi.fn() },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "entry_appended"; entry: SessionEntry },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "entry_appended", entry: compaction });

		expect(fakeThis.rebuildChatFromMessages).toHaveBeenCalledTimes(1);
		expect(fakeThis.entriesRenderedByBoundaryCompaction.has("post")).toBe(true);
		expect(fakeThis.footer.invalidate).toHaveBeenCalledTimes(2);
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(1);
	});

	test("updates the working state when the same agent run resumes after compaction", async () => {
		const fakeThis = {
			isInitialized: true,
			session: { isAborting: false, isWorking: true, isCompacting: false, isRetrying: false },
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			activeStatusIndicator: undefined,
			workingVisible: true,
			showWorkingStatusIndicator: vi.fn(),
			clearStatusIndicator: vi.fn(),
			settingsManager: { getShowTerminalProgress: () => true },
			ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: { type: "turn_start" },
		) => Promise<void>;

		await handleEvent.call(fakeThis, { type: "turn_start" });

		expect(fakeThis.ui.terminal.setProgress).toHaveBeenCalledWith(true);
		expect(fakeThis.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.clearStatusIndicator).not.toHaveBeenCalled();
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(1);

		fakeThis.workingVisible = false;
		await handleEvent.call(fakeThis, { type: "turn_start" });

		expect(fakeThis.showWorkingStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.clearStatusIndicator).toHaveBeenCalledTimes(1);
		expect(fakeThis.ui.requestRender).toHaveBeenCalledTimes(2);
	});

	// Regression test for #9340.
	test("routes interactive response aborts through AgentSession", () => {
		const abort = vi.fn(async () => {});
		const ui = {
			clearAllQueues: () => ({ steering: [], followUp: [] }),
			updatePendingMessagesDisplay: vi.fn(),
			session: { abort },
		};
		const restoreQueuedMessagesToEditor = Reflect.get(InteractiveMode.prototype, "restoreQueuedMessagesToEditor") as (
			this: typeof ui,
			options?: { abort?: boolean },
		) => number;

		restoreQueuedMessagesToEditor.call(ui, { abort: true });

		expect(abort).toHaveBeenCalledOnce();
	});

	test("preserves steering behavior when flushing into an active agent run", async () => {
		const fakeThis = {
			compactionQueuedMessages: [{ text: "change direction", mode: "steer" as const }],
			session: {
				clearQueue: vi.fn(),
				prompt: vi.fn().mockResolvedValue(undefined),
				steer: vi.fn().mockResolvedValue(undefined),
				followUp: vi.fn().mockResolvedValue(undefined),
			},
			isExtensionCommand: vi.fn().mockReturnValue(false),
			updatePendingMessagesDisplay: vi.fn(),
			showError: vi.fn(),
		};

		const flushCompactionQueue = Reflect.get(InteractiveMode.prototype, "flushCompactionQueue") as (
			this: typeof fakeThis,
			options?: { willRetry?: boolean },
		) => Promise<void>;

		await flushCompactionQueue.call(fakeThis, { willRetry: false });

		expect(fakeThis.session.prompt).toHaveBeenCalledWith("change direction", { streamingBehavior: "steer" });
		expect(fakeThis.compactionQueuedMessages).toEqual([]);
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("rebuilds chat with an Antigravity compaction card when manual Antigravity compaction completes without a Pi result", async () => {
		initTheme("dark");
		const oldMessage: SessionEntry = {
			type: "message",
			id: "old",
			parentId: null,
			timestamp: "2025-01-01T00:00:00Z",
			message: { role: "user", content: [{ type: "text", text: "first turn" }], timestamp: 1 },
		};
		const agyCompact: SessionEntry = {
			type: "custom",
			id: "agy-c1",
			parentId: "old",
			timestamp: "2025-01-01T00:01:00Z",
			customType: ANTIGRAVITY_COMPACTION_CUSTOM_TYPE,
			data: { reason: "manual", tokensBefore: 1234 },
		};
		const branch = [oldMessage, agyCompact];
		const fakeThis = {
			isInitialized: true,
			session: { isAborting: false, isWorking: false, isCompacting: false, isRetrying: false },
			footer: { invalidate: vi.fn() },
			programStatus: { handleEvent: vi.fn() },
			autoCompactionEscapeHandler: undefined as (() => void) | undefined,
			defaultEditor: {},
			chatContainer: new Container(),
			pendingTools: new Map(),
			outputPad: 1,
			toolOutputExpanded: false,
			settingsManager: { getNotices: () => ({ cacheWarming: false, cacheMisses: false, compactionCosts: true }) },
			sessionManager: {
				getBranch: vi.fn().mockReturnValue(branch),
				buildContextEntries: vi.fn().mockReturnValue(branch),
				getEntries: vi.fn().mockReturnValue(branch),
				getCwd: () => "/tmp",
			},
			getTranscriptEntriesForRender: Reflect.get(InteractiveMode.prototype, "getTranscriptEntriesForRender"),
			renderTranscriptEntries: Reflect.get(InteractiveMode.prototype, "renderTranscriptEntries"),
			renderSessionEntries: Reflect.get(InteractiveMode.prototype, "renderSessionEntries"),
			renderSessionItems: Reflect.get(InteractiveMode.prototype, "renderSessionItems"),
			addMessageToChat: Reflect.get(InteractiveMode.prototype, "addMessageToChat"),
			addCustomEntryToChat: Reflect.get(InteractiveMode.prototype, "addCustomEntryToChat"),
			addAntigravityCompactionToChat: Reflect.get(InteractiveMode.prototype, "addAntigravityCompactionToChat"),
			isRenderableTranscriptEntry: Reflect.get(InteractiveMode.prototype, "isRenderableTranscriptEntry"),
			clearChatContainer: Reflect.get(InteractiveMode.prototype, "clearChatContainer"),
			toolRendererKeys: new Map(),
			antigravitySubagentCards: new Map(),
			rebuildChatFromMessages: Reflect.get(InteractiveMode.prototype, "rebuildChatFromMessages"),
			getMarkdownThemeWithSettings: () => undefined,
			getMarkdownTransformers: () => [],
			getUserMessageText: Reflect.get(InteractiveMode.prototype, "getUserMessageText"),
			loadedTranscriptEntryIds: new Set<string>(),
			transcriptWindowInitialized: false,
			transcriptLatestCompactionId: undefined as string | undefined,
			transcriptLazyEntries: [] as SessionEntry[],
			clearStatusIndicator: vi.fn(),
			showError: vi.fn(),
			showStatus: vi.fn(),
			flushCompactionQueue: vi.fn().mockResolvedValue(undefined),
			ui: { requestRender: vi.fn() },
		};
		const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
			this: typeof fakeThis,
			event: {
				type: "compaction_end";
				reason: "manual" | "threshold" | "overflow";
				result: undefined;
				aborted: boolean;
				willRetry: boolean;
				errorMessage?: string;
			},
		) => Promise<void>;

		await handleEvent.call(fakeThis, {
			type: "compaction_end",
			reason: "manual",
			result: undefined,
			aborted: false,
			willRetry: false,
		});

		const rendered = stripAnsi(fakeThis.chatContainer.render(120).join("\n"));
		expect(rendered).toContain("first turn");
		expect(rendered).toContain("[compaction]");
		expect(rendered).toContain("Compacted from 1,234 tokens (Antigravity)");
		expect(rendered).not.toContain("to expand");
		expect(fakeThis.showError).not.toHaveBeenCalled();
	});

	test("renders honest expandable summary vs non-expandable Antigravity card in CompactionSummaryMessageComponent", () => {
		initTheme("dark");
		const agyCard = new CompactionSummaryMessageComponent(
			createCompactionSummaryMessage("", 1234, "2025-01-01T00:00:00Z"),
			undefined,
			1,
			[],
			"c-agy",
			"2025-01-01T00:00:00Z",
			{ sourceLabel: "Antigravity" },
		);
		const agyText = stripAnsi(agyCard.render(120).join("\n"));
		expect(agyText).toContain("[compaction]");
		expect(agyText).toContain("Compacted from 1,234 tokens (Antigravity)");
		expect(agyText).not.toContain("to expand");
		agyCard.setExpanded(true);
		expect(stripAnsi(agyCard.render(120).join("\n"))).not.toContain("undefined");

		const piCard = new CompactionSummaryMessageComponent(
			createCompactionSummaryMessage("Preserved context summary", 2500, "2025-01-01T00:01:00Z"),
		);
		const collapsed = stripAnsi(piCard.render(120).join("\n"));
		expect(collapsed).toContain("[compaction]");
		expect(collapsed).toContain("Compacted from 2,500 tokens");
		expect(collapsed).toContain("to expand");
		piCard.setExpanded(true);
		expect(stripAnsi(piCard.render(120).join("\n"))).toContain("Preserved context summary");
	});

	test("keeps 1 compaction above visible, folds entries before 2nd-most-recent compaction, and lazy-loads on scroll up", () => {
		const singleBranch: SessionEntry[] = [
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2025-01-01T00:00:00Z",
				message: { role: "user", content: [{ type: "text", text: "one" }], timestamp: 1 },
			},
			{
				type: "custom",
				id: "c1",
				parentId: "u1",
				timestamp: "2025-01-01T00:01:00Z",
				customType: ANTIGRAVITY_COMPACTION_CUSTOM_TYPE,
				data: { reason: "manual", tokensBefore: 500 },
			},
		];
		const makeState = (branch: SessionEntry[], contextEntries: SessionEntry[]) => {
			const scrollTo = vi.fn();
			const state = {
				sessionManager: {
					getBranch: vi.fn().mockReturnValue(branch),
					buildContextEntries: vi.fn().mockReturnValue(contextEntries),
				},
				session: { isStreaming: false },
				loadedTranscriptEntryIds: new Set<string>(),
				transcriptWindowInitialized: false,
				transcriptLatestCompactionId: undefined as string | undefined,
				transcriptLazyEntries: [] as SessionEntry[],
				loadingEarlierTranscript: false,
				transcriptScrollView: { scrollTo },
				isRenderableTranscriptEntry: Reflect.get(InteractiveMode.prototype, "isRenderableTranscriptEntry"),
				getTranscriptEntriesForRender: Reflect.get(InteractiveMode.prototype, "getTranscriptEntriesForRender"),
				rebuildChatFromMessages: vi.fn(() => {
					Reflect.get(InteractiveMode.prototype, "getTranscriptEntriesForRender").call(state);
				}),
				showStatus: vi.fn(),
				ui: { requestRender: vi.fn() },
				scrollTo,
			};
			return state;
		};

		const singleState = makeState(singleBranch, singleBranch);
		const singleVisible = singleState.getTranscriptEntriesForRender.call(singleState, true);
		expect(singleVisible).toEqual(singleBranch);
		expect(singleState.transcriptLazyEntries).toEqual([]);

		// Build 22 old messages (ending with an assistant + toolResult pair across the 20-entry cut) before 2 compactions.
		const oldEntries: SessionEntry[] = Array.from({ length: 20 }, (_, index) => ({
			type: "message" as const,
			id: `old-${index}`,
			parentId: index === 0 ? null : `old-${index - 1}`,
			timestamp: "2025-01-01T00:00:00Z",
			message: {
				role: "user" as const,
				content: [{ type: "text" as const, text: `old ${index}` }],
				timestamp: index,
			},
		}));
		const callPair: SessionEntry[] = [
			{
				type: "message",
				id: "old-assistant",
				parentId: "old-1",
				timestamp: "2025-01-01T00:00:10Z",
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "tc-1", name: "read", arguments: {} }],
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
					stopReason: "toolUse",
					timestamp: 50,
				},
			},
			{
				type: "message",
				id: "old-tool-result",
				parentId: "old-assistant",
				timestamp: "2025-01-01T00:00:11Z",
				message: {
					role: "toolResult",
					toolCallId: "tc-1",
					toolName: "read",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 51,
				},
			},
		];
		const earlierHistory = [...oldEntries.slice(0, 2), ...callPair, ...oldEntries.slice(2)];
		const compact1: SessionEntry = {
			type: "custom",
			id: "c1",
			parentId: oldEntries[19]!.id,
			timestamp: "2025-01-01T00:01:00Z",
			customType: ANTIGRAVITY_COMPACTION_CUSTOM_TYPE,
			data: { reason: "manual", tokensBefore: 500 },
		};
		const middleTurn: SessionEntry = {
			type: "message",
			id: "mid",
			parentId: "c1",
			timestamp: "2025-01-01T00:02:00Z",
			message: { role: "user", content: [{ type: "text", text: "middle turn" }], timestamp: 60 },
		};
		const compact2: SessionEntry = {
			type: "compaction",
			id: "c2",
			parentId: "mid",
			timestamp: "2025-01-01T00:03:00Z",
			summary: "real summary after switch",
			firstKeptEntryId: "mid",
			tokensBefore: 900,
		};
		const fullBranch = [...earlierHistory, compact1, middleTurn, compact2];
		const state = makeState(fullBranch, [compact2, middleTurn]);

		const initial = state.getTranscriptEntriesForRender.call(state, true);
		expect(initial).toEqual([compact1, middleTurn, compact2]);
		expect(state.transcriptLazyEntries).toEqual(earlierHistory);

		const handleTranscriptScroll = Reflect.get(InteractiveMode.prototype, "handleTranscriptScroll") as (
			this: typeof state,
			scrollTop: number,
		) => void;
		// Scrolling down does not load; reaching top (scrollTop === 0) loads a batch preserving toolCall + toolResult together.
		handleTranscriptScroll.call({ ...state, loadEarlierTranscript: vi.fn() }, 3);
		handleTranscriptScroll.call(
			Object.assign(state, {
				loadEarlierTranscript: Reflect.get(InteractiveMode.prototype, "loadEarlierTranscript"),
			}),
			0,
		);

		expect(state.loadedTranscriptEntryIds.has("old-assistant")).toBe(true);
		expect(state.loadedTranscriptEntryIds.has("old-tool-result")).toBe(true);
		expect(state.loadedTranscriptEntryIds.has("old-0")).toBe(false);
		expect(state.scrollTo).toHaveBeenCalledWith(0, { disableFollow: true });
		expect(state.showStatus).toHaveBeenCalledWith("Loaded 20 earlier transcript entries (2 remaining)");

		handleTranscriptScroll.call(state, 0);
		expect(state.transcriptLazyEntries).toEqual([]);
		expect(state.showStatus).toHaveBeenCalledWith("Loaded the beginning of the transcript");
	});
});
