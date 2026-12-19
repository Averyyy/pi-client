// Reduces agy's ACP tool calls and plans losslessly into Pi tool calls, in-place plans, and preserved records.
import type { AgentToolCallOutcome, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent, JsonObject, JsonValue, TextContent, ToolCall } from "@earendil-works/pi-ai";
import {
	type AcpToolCallContentBlock,
	type AcpToolCallFrame,
	type AntigravityNormalizedCall,
	isJsonObject,
	mergeToolCallFrame,
	parseToolCallFrame,
} from "./antigravity-acp-protocol.ts";
import type { AcpPlanEntry } from "./antigravity-interactions.ts";
import { acpCommandLine, normalizeAcpPath, quoteShellArgument, rootRelativePath } from "./antigravity-workspace.ts";
import { generateDiffString } from "./tools/edit-diff.ts";

/** Legacy wire-shape interface accepted by `AntigravityNativeTools.apply()`. */
export interface AcpToolCallUpdate {
	sessionUpdate: "tool_call" | "tool_call_update";
	toolCallId: string;
	name?: string | null;
	title?: string | null;
	kind?: string | null;
	status?: string | null;
	args?: JsonValue;
	rawInput?: JsonValue;
	rawOutput?: JsonValue;
	content?: AcpToolCallContent[] | null;
	locations?: AcpToolCallLocation[] | null;
	_meta?: JsonObject;
	[key: string]: unknown;
}

type AcpToolCallContent =
	| { type: "content"; content: { type: string; text?: string; data?: string; mimeType?: string } }
	| { type: "diff"; path: string; oldText?: string | null; newText: string }
	| { type: "terminal"; terminalId: string }
	| { type: "session"; sessionId?: string; title?: string };

interface AcpToolCallLocation {
	path: string;
	line?: number | null;
}

export type AntigravityPlanStepStatus = "pending" | "in_progress" | "completed" | "skipped" | "failed" | "cancelled";

export interface AntigravityPlanStep {
	title: string;
	status: AntigravityPlanStepStatus;
	priority?: "high" | "medium" | "low";
}

export interface AntigravityPlanSnapshot {
	source: "steps" | "acp_plan";
	planId?: string;
	steps: AntigravityPlanStep[];
	markdown?: string;
	updatedAt: number;
}

/** CustomEntry type persisting lossless native non-Pi tool metadata for session reload. */
export const ANTIGRAVITY_NATIVE_TOOLS_CUSTOM_TYPE = "antigravity_native_tools" as const;

export interface AntigravityNativeToolsEntryRecord {
	contentIndex: number;
	call: AntigravityNormalizedCall;
}

export interface AntigravityNativeToolsEntryData {
	messageId: string;
	calls: AntigravityNativeToolsEntryRecord[];
}

/** Validate persisted native tool call metadata at the session-storage trust boundary. */
export function isAntigravityNativeToolsEntryData(value: unknown): value is AntigravityNativeToolsEntryData {
	if (!isJsonObject(value) || typeof value.messageId !== "string" || !Array.isArray(value.calls)) return false;
	for (const record of value.calls) {
		if (!isJsonObject(record) || typeof record.contentIndex !== "number" || !isJsonObject(record.call)) {
			return false;
		}
		if (typeof record.call.toolCallId !== "string" || typeof record.call.toolName !== "string") {
			return false;
		}
	}
	return true;
}

/** Return any child subagent session IDs referenced by an ACP `tool_call` content list. */
export function extractSessionIds(
	content?: readonly (AcpToolCallContent | AcpToolCallContentBlock)[] | null,
): string[] {
	if (!content) return [];
	const ids: string[] = [];
	for (const item of content) {
		if (item.type === "session" && typeof item.sessionId === "string" && item.sessionId) {
			ids.push(item.sessionId);
		}
	}
	return ids;
}

/** One change to an agy tool call, as Pi displays it while the turn runs. */
export type AntigravityToolDisplay =
	| { type: "start"; toolCall: ToolCall; normalized: AntigravityNormalizedCall }
	| {
			type: "update";
			toolCall: ToolCall;
			content: (TextContent | ImageContent)[];
			normalized: AntigravityNormalizedCall;
	  }
	| {
			type: "end";
			toolCall: ToolCall;
			started: boolean;
			result: AgentToolResult<JsonObject>;
			isError: boolean;
			normalized: AntigravityNormalizedCall;
			durationMs?: number;
			noteContentIndex?: number;
	  };

/** How the session records a finished agy tool call: as the Pi tool call it maps to, or as a note in agy's reply. */
export type AntigravityToolRecord =
	| { type: "tool"; outcome: AgentToolCallOutcome }
	| { type: "note"; text: string; call: AntigravityNormalizedCall };

/** What one ACP update changes: its display, and its record once the call has finished. */
export interface AntigravityToolChange {
	display: AntigravityToolDisplay;
	record?: AntigravityToolRecord;
}

interface PiTerminal {
	command: string;
	output?: string;
	exitCode?: number | null;
}

const MAX_COMPLETED_CALLS = 500;

/**
 * Reduces `update_steps`, ACP `plan`, `plan_update`, and `plan_removed` frames in place into a
 * single live plan snapshot, suppressing redundant updates and preserving `todo` replay entries.
 */
export class AntigravityPlanReducer {
	private acpPlans = new Map<string | null, AcpPlanEntry[]>();
	private acpMarkdown = new Map<string, string>();
	private stepsPlan: AntigravityPlanStep[] = [];
	private snapshot: AntigravityPlanSnapshot | undefined;
	private changedSinceConsume = false;

	current(): AntigravityPlanSnapshot | undefined {
		return this.snapshot;
	}

	/** Merge a normalized `update_steps` call in place; skips empty or unchanged step arrays. */
	applyStepsCall(call: AntigravityNormalizedCall): {
		changed: boolean;
		snapshot: AntigravityPlanSnapshot | undefined;
	} {
		if (!isJsonObject(call.rawInput) || !Array.isArray(call.rawInput.steps)) {
			return { changed: false, snapshot: this.snapshot };
		}
		const parsed = parseRawSteps(call.rawInput.steps);
		if (parsed.length === 0) {
			return { changed: false, snapshot: this.snapshot };
		}
		if (this.snapshot?.source === "steps" && planStepsEqual(this.stepsPlan, parsed)) {
			return { changed: false, snapshot: this.snapshot };
		}
		this.stepsPlan = parsed;
		this.changedSinceConsume = true;
		this.snapshot = {
			source: "steps",
			steps: parsed,
			updatedAt: call.updatedAt,
		};
		return { changed: true, snapshot: this.snapshot };
	}

	/** Apply an ACP `plan` or `plan_update` (`type: "items"`) update. */
	applyPlan(
		planId: string | null,
		entries: readonly AcpPlanEntry[],
		now = Date.now(),
	): { changed: boolean; snapshot: AntigravityPlanSnapshot | undefined } {
		const prev = this.acpPlans.get(planId);
		if (prev && acpPlanEntriesEqual(prev, entries) && (!planId || !this.acpMarkdown.has(planId))) {
			return { changed: false, snapshot: this.snapshot };
		}
		this.acpPlans.set(planId, [...entries]);
		if (planId !== null) this.acpMarkdown.delete(planId);
		this.changedSinceConsume = true;
		this.rebuildAcpSnapshot(planId ?? undefined, now);
		return { changed: true, snapshot: this.snapshot };
	}

	/** Apply an ACP `plan_update` (`type: "markdown"`) update. */
	applyPlanMarkdown(
		planId: string,
		content: string,
		now = Date.now(),
	): { changed: boolean; snapshot: AntigravityPlanSnapshot | undefined } {
		if (this.acpMarkdown.get(planId) === content && !this.acpPlans.has(planId)) {
			return { changed: false, snapshot: this.snapshot };
		}
		this.acpPlans.delete(planId);
		this.acpMarkdown.set(planId, content);
		this.changedSinceConsume = true;
		this.rebuildAcpSnapshot(planId, now);
		return { changed: true, snapshot: this.snapshot };
	}

	/** Apply an ACP `plan_removed` update. */
	removePlan(planId: string, now = Date.now()): { changed: boolean; snapshot: AntigravityPlanSnapshot | undefined } {
		const deletedItems = this.acpPlans.delete(planId);
		const deletedMarkdown = this.acpMarkdown.delete(planId);
		if (!deletedItems && !deletedMarkdown) {
			return { changed: false, snapshot: this.snapshot };
		}
		this.changedSinceConsume = true;
		this.rebuildAcpSnapshot(undefined, now);
		return { changed: true, snapshot: this.snapshot };
	}

	/** Return accumulated `todo` entries if the plan changed during this turn, then reset the dirty flag. */
	consumeTodoEntries(): AcpPlanEntry[] | undefined {
		if (!this.changedSinceConsume) return undefined;
		this.changedSinceConsume = false;
		if (this.acpPlans.size > 0) {
			return [...this.acpPlans.values()].flat();
		}
		if (this.stepsPlan.length > 0) {
			return this.stepsPlan.map((step) => ({
				content: step.title,
				priority: step.priority ?? "medium",
				status: step.status === "skipped" || step.status === "failed" ? "cancelled" : step.status,
			}));
		}
		if (this.acpMarkdown.size > 0) return undefined;
		return [];
	}

	private rebuildAcpSnapshot(planId: string | undefined, now: number): void {
		const steps: AntigravityPlanStep[] = [];
		for (const list of this.acpPlans.values()) {
			for (const entry of list) {
				steps.push({ title: entry.content, status: entry.status, priority: entry.priority });
			}
		}
		const markdownParts = [...this.acpMarkdown.values()].filter((text) => text.trim().length > 0);
		if (steps.length === 0 && markdownParts.length === 0) {
			this.snapshot =
				this.stepsPlan.length > 0 ? { source: "steps", steps: this.stepsPlan, updatedAt: now } : undefined;
			return;
		}
		this.snapshot = {
			source: "acp_plan",
			...(planId ? { planId } : {}),
			steps,
			...(markdownParts.length > 0 ? { markdown: markdownParts.join("\n\n") } : {}),
			updatedAt: now,
		};
	}
}

/**
 * Tracks agy's ACP tool calls through incremental updates and workspace terminals with 100% lossless
 * `rawInput`/`rawOutput`/`_meta` preservation, idempotent late/out-of-order merging, and Pi built-in translation.
 */
export class AntigravityNativeTools {
	private readonly root: string;
	private readonly getSessionSummary: ((sessionId: string) => string | undefined) | undefined;
	private readonly now: () => number;
	private readonly calls = new Map<string, AntigravityNormalizedCall>();
	private readonly completedCalls = new Map<string, AntigravityNormalizedCall>();
	private readonly planCalls = new Map<string, AntigravityNormalizedCall>();
	private readonly terminals = new Map<string, PiTerminal>();
	private idleWaiters: Array<() => void> = [];

	/** `root` is the agy session's working directory; paths under it are recorded relative to the workspace. */
	constructor(
		root: string,
		getSessionSummary?: (sessionId: string) => string | undefined,
		now: () => number = () => Date.now(),
	) {
		this.root = root;
		this.getSessionSummary = getSessionSummary;
		this.now = now;
	}

	/** Whether any native tool call is still in flight. */
	hasOpenCalls(): boolean {
		return this.calls.size > 0;
	}

	/** Whether a specific native tool call is currently open. */
	hasOpenCall(toolCallId: string): boolean {
		return this.calls.has(toolCallId);
	}

	/** Whether a toolCallId belongs to a tracked `update_steps` call. */
	hasPlanCall(toolCallId: string): boolean {
		return this.planCalls.has(toolCallId);
	}

	/** Return the lossless normalized call state for an open or recently completed call. */
	getNormalizedCall(toolCallId: string): AntigravityNormalizedCall | undefined {
		return this.calls.get(toolCallId) ?? this.completedCalls.get(toolCallId);
	}

	/** Resolve once all currently open native tool calls have finished. */
	waitUntilIdle(): Promise<void> {
		if (this.calls.size === 0) return Promise.resolve();
		return new Promise((resolve) => {
			this.idleWaiters.push(resolve);
		});
	}

	/** Merge an `update_steps` frame losslessly without emitting a chat tool call row. */
	mergePlanSteps(frame: AcpToolCallFrame): AntigravityNormalizedCall {
		const merged = mergeToolCallFrame(this.planCalls.get(frame.toolCallId), frame, this.now());
		this.planCalls.set(frame.toolCallId, merged);
		if (this.planCalls.size > MAX_COMPLETED_CALLS) {
			const oldest = this.planCalls.keys().next().value;
			if (oldest !== undefined) this.planCalls.delete(oldest);
		}
		return merged;
	}

	/** Apply one raw ACP `tool_call` or `tool_call_update` payload (trust-boundary convenience wrapper). */
	apply(update: AcpToolCallUpdate): AntigravityToolChange {
		const frame = parseToolCallFrame(update);
		if (!frame) {
			throw new Error(`Invalid ACP tool call update: missing toolCallId`);
		}
		return this.applyFrame(frame);
	}

	/** Apply one pre-parsed `AcpToolCallFrame` idempotently. */
	applyFrame(frame: AcpToolCallFrame): AntigravityToolChange {
		const timestamp = this.now();
		const completed = this.completedCalls.get(frame.toolCallId);
		if (completed) {
			// Out-of-order or late update for an already-settled call: merge losslessly without re-emitting a record.
			const merged = mergeToolCallFrame(completed, frame, timestamp);
			const { toolCall, translated, editDiff } = this.translate(merged);
			const finalCall: AntigravityNormalizedCall = { ...merged, translatedToPi: translated };
			this.completedCalls.set(frame.toolCallId, finalCall);
			const content = this.result(finalCall);
			const isError = finalCall.status === "failed";
			const result = buildToolResult(finalCall, content, editDiff);
			return {
				display: {
					type: "end",
					toolCall,
					started: true,
					result,
					isError,
					normalized: finalCall,
					durationMs: finalCall.durationMs,
				},
			};
		}

		const known = this.calls.get(frame.toolCallId);
		const merged = mergeToolCallFrame(known, frame, timestamp);
		const { toolCall, translated, editDiff } = this.translate(merged);
		const normalized: AntigravityNormalizedCall = { ...merged, translatedToPi: translated };

		if (normalized.status === "completed" || normalized.status === "failed") {
			this.calls.delete(frame.toolCallId);
			this.recordCompleted(normalized);
			this.notifyIdleIfEmpty();
			return this.end(
				normalized,
				toolCall,
				known !== undefined,
				normalized.status === "failed",
				undefined,
				editDiff,
			);
		}

		this.calls.set(frame.toolCallId, normalized);
		return {
			display: known
				? { type: "update", toolCall, content: this.result(normalized), normalized }
				: { type: "start", toolCall, normalized },
		};
	}

	/** Record what Pi's workspace answered agy, so a command's tool call can be recorded as the `bash` call it ran. */
	observe(method: string, params: JsonObject, result: unknown): void {
		if (method === "terminal/create") {
			// The workspace has checked `command` before answering with the terminal it created.
			const { terminalId } = result as { terminalId: string };
			const command = acpCommandLine(params.command as string, params.args);
			const cwd = typeof params.cwd === "string" ? this.path(params.cwd) : ".";
			this.terminals.set(terminalId, {
				command: cwd === "." ? command : `cd ${quoteShellArgument(cwd)} && ${command}`,
			});
			return;
		}
		const terminal = this.terminals.get(params.terminalId as string);
		if (!terminal) return;
		if (method === "terminal/output") {
			const output = result as { output: string; exitStatus?: { exitCode: number | null } | null };
			terminal.output = output.output;
			if (output.exitStatus) terminal.exitCode = output.exitStatus.exitCode;
		} else if (method === "terminal/wait_for_exit") {
			terminal.exitCode = (result as { exitCode: number | null }).exitCode;
		}
	}

	/** End the calls agy left open when its turn ended, so every call in the transcript has a result. */
	finish(reason: string): Required<AntigravityToolChange>[] {
		const now = this.now();
		const changes: Required<AntigravityToolChange>[] = [];
		for (const call of this.calls.values()) {
			const finishedAt = call.finishedAt ?? now;
			const finalCall: AntigravityNormalizedCall = {
				...call,
				status: "failed",
				updatedAt: now,
				finishedAt,
				durationMs: Math.max(0, finishedAt - call.startedAt),
			};
			const { toolCall, translated, editDiff } = this.translate(finalCall);
			const normalized: AntigravityNormalizedCall = { ...finalCall, translatedToPi: translated };
			this.recordCompleted(normalized);
			changes.push(this.end(normalized, toolCall, true, true, [{ type: "text", text: reason }], editDiff));
		}
		this.calls.clear();
		this.terminals.clear();
		this.notifyIdleIfEmpty();
		return changes;
	}

	private recordCompleted(call: AntigravityNormalizedCall): void {
		this.completedCalls.set(call.toolCallId, call);
		if (this.completedCalls.size > MAX_COMPLETED_CALLS) {
			const oldest = this.completedCalls.keys().next().value;
			if (oldest !== undefined) this.completedCalls.delete(oldest);
		}
	}

	private notifyIdleIfEmpty(): void {
		if (this.calls.size > 0 || this.idleWaiters.length === 0) return;
		const waiters = this.idleWaiters;
		this.idleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	private end(
		normalized: AntigravityNormalizedCall,
		toolCall: ToolCall,
		started: boolean,
		isError: boolean,
		overrideContent?: (TextContent | ImageContent)[],
		editDiff?: { diff: string; firstChangedLine?: number },
	): Required<AntigravityToolChange> {
		const content = overrideContent ?? this.result(normalized);
		const result = buildToolResult(normalized, content, editDiff);
		return {
			display: {
				type: "end",
				toolCall,
				started,
				result,
				isError,
				normalized,
				durationMs: normalized.durationMs,
			},
			record: normalized.translatedToPi
				? { type: "tool", outcome: { toolCall, result, isError } }
				: { type: "note", text: note(normalized, content, isError), call: normalized },
		};
	}

	/**
	 * Map a normalized ACP call to Pi's built-in tool (`read`, `edit`, `write`, `bash`) when standard
	 * fields describe the exact operation; otherwise retain its real canonical name and full `rawInput`.
	 */
	private translate(call: AntigravityNormalizedCall): {
		toolCall: ToolCall;
		translated: boolean;
		editDiff?: { diff: string; firstChangedLine?: number };
	} {
		const pi = this.piCall(call);
		if (pi) {
			return {
				toolCall: { type: "toolCall", id: call.toolCallId, name: pi.name, arguments: pi.arguments },
				translated: true,
				...(pi.editDiff ? { editDiff: pi.editDiff } : {}),
			};
		}
		const args: JsonObject = isJsonObject(call.rawInput)
			? call.rawInput
			: call.rawInput !== undefined
				? { input: call.rawInput }
				: call.title
					? { title: call.title }
					: {};
		return {
			toolCall: {
				type: "toolCall",
				id: call.toolCallId,
				name: call.toolName,
				arguments: args,
			},
			translated: false,
		};
	}

	private piCall(call: AntigravityNormalizedCall):
		| {
				name: string;
				arguments: JsonObject;
				editDiff?: { diff: string; firstChangedLine?: number };
		  }
		| undefined {
		const rawInput = isJsonObject(call.rawInput) ? call.rawInput : undefined;
		switch (call.category) {
			case "read": {
				const rawPath =
					call.locations.length === 1
						? call.locations[0].path
						: call.locations.length === 0
							? firstString(rawInput?.Path, rawInput?.path, rawInput?.file_path)
							: undefined;
				if (!rawPath) return undefined;
				const line =
					call.locations.length === 1 && call.locations[0].line != null
						? call.locations[0].line
						: firstFiniteNumber(rawInput?.StartLine, rawInput?.offset);
				const endLine = firstFiniteNumber(rawInput?.EndLine);
				const rawLimit = firstFiniteNumber(rawInput?.limit);
				const limit =
					rawLimit !== undefined
						? rawLimit
						: line !== undefined && endLine !== undefined && endLine >= line
							? endLine - line + 1
							: undefined;
				return {
					name: "read",
					arguments: {
						path: this.path(rawPath),
						...(line != null ? { offset: line } : {}),
						...(limit != null ? { limit } : {}),
					},
				};
			}
			case "edit": {
				const diffs = call.content.filter(
					(item): item is Extract<AcpToolCallContentBlock, { type: "diff" }> => item.type === "diff",
				);
				if (diffs.length === 1) {
					const [{ path, oldText, newText }] = diffs;
					if (oldText) {
						const { diff, firstChangedLine } = generateDiffString(oldText, newText);
						return {
							name: "edit",
							arguments: { path: this.path(path), edits: [{ oldText, newText }] },
							editDiff: { diff, ...(firstChangedLine !== undefined ? { firstChangedLine } : {}) },
						};
					}
					return { name: "write", arguments: { path: this.path(path), content: newText } };
				}
				if (diffs.length > 1) return undefined;
				if (call.rawName === "edit_file" && rawInput) {
					const rawPath = firstString(rawInput.Path, rawInput.path, rawInput.file_path);
					if (!rawPath) return undefined;
					const edits = extractRawEdits(rawInput);
					if (edits.length > 0) {
						return { name: "edit", arguments: { path: this.path(rawPath), edits } };
					}
					return undefined;
				}
				if (call.rawName === "write_file" && rawInput) {
					const rawPath = firstString(rawInput.Path, rawInput.path, rawInput.file_path);
					const content =
						typeof rawInput.Content === "string"
							? rawInput.Content
							: typeof rawInput.content === "string"
								? rawInput.content
								: undefined;
					if (rawPath && content !== undefined) {
						return { name: "write", arguments: { path: this.path(rawPath), content } };
					}
				}
				return undefined;
			}
			case "execute": {
				const terminals = call.content.flatMap((item) => {
					const terminal = item.type === "terminal" ? this.terminals.get(item.terminalId) : undefined;
					return terminal ? [terminal] : [];
				});
				if (terminals.length === 1) {
					return { name: "bash", arguments: { command: terminals[0].command } };
				}
				const commandLine = firstString(rawInput?.CommandLine, rawInput?.command);
				if (commandLine) {
					const cwd = firstString(rawInput?.Cwd, rawInput?.cwd);
					const relCwd = cwd ? this.path(cwd) : undefined;
					const command =
						relCwd && relCwd !== "." ? `cd ${quoteShellArgument(relCwd)} && ${commandLine}` : commandLine;
					return { name: "bash", arguments: { command } };
				}
				return undefined;
			}
			default:
				return undefined;
		}
	}

	private result(call: AntigravityNormalizedCall): (TextContent | ImageContent)[] {
		const content = call.content.flatMap((item): (TextContent | ImageContent)[] => {
			switch (item.type) {
				case "diff":
					return [{ type: "text", text: `Changed ${this.path(item.path)}` }];
				case "terminal": {
					const terminal = this.terminals.get(item.terminalId);
					return terminal?.output === undefined ? [] : [{ type: "text", text: terminalText(terminal) }];
				}
				case "content": {
					const block = item.content;
					if (block.type === "text" && typeof block.text === "string") {
						return [{ type: "text", text: block.text }];
					}
					if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
						return [{ type: "image", data: block.data, mimeType: block.mimeType }];
					}
					return [{ type: "text", text: JSON.stringify(block) }];
				}
				case "session": {
					if (!item.sessionId || !this.getSessionSummary) return [];
					const summary = this.getSessionSummary(item.sessionId);
					return summary ? [{ type: "text", text: summary }] : [];
				}
				case "unknown":
					return [{ type: "text", text: JSON.stringify(item.raw) }];
				default:
					return [];
			}
		});
		if (call.category === "execute" && isJsonObject(call.rawOutput)) {
			const exitCode = typeof call.rawOutput.exit_code === "number" ? call.rawOutput.exit_code : undefined;
			const rawText = typeof call.rawOutput.output === "string" ? call.rawOutput.output : undefined;
			if (content.length > 0) {
				if (exitCode && exitCode !== 0) {
					const existing = content.map((b) => (b.type === "text" ? b.text : "")).join("\n");
					if (!existing.includes(`exited with code ${exitCode}`)) {
						return [...content, { type: "text", text: `Command exited with code ${exitCode}` }];
					}
				}
				return content;
			}
			if (rawText !== undefined) {
				const text = exitCode && exitCode !== 0 ? `${rawText}\n\nCommand exited with code ${exitCode}` : rawText;
				return [{ type: "text", text }];
			}
		}
		if (content.length > 0) return content;
		if (call.rawOutput !== undefined) {
			return [
				{
					type: "text",
					text: typeof call.rawOutput === "string" ? call.rawOutput : JSON.stringify(call.rawOutput),
				},
			];
		}
		return [{ type: "text", text: call.title ?? call.toolName }];
	}

	private path(rawPath: string): string {
		const normalized = normalizeAcpPath(rawPath);
		const relative = rootRelativePath(normalized, this.root);
		return relative === undefined ? normalized : relative || ".";
	}
}

function buildToolResult(
	normalized: AntigravityNormalizedCall,
	content: (TextContent | ImageContent)[],
	editDiff?: { diff: string; firstChangedLine?: number },
): AgentToolResult<JsonObject> {
	const details: JsonObject = {
		antigravity: normalized as unknown as JsonValue,
		...(normalized.rawOutput !== undefined ? { rawOutput: normalized.rawOutput } : {}),
		...(editDiff ? { diff: editDiff.diff } : {}),
		...(editDiff?.firstChangedLine !== undefined ? { firstChangedLine: editDiff.firstChangedLine } : {}),
	};
	return { content, details };
}

/** Pi's `bash` reports a non-zero exit after the output. */
function terminalText({ output, exitCode }: PiTerminal): string {
	return exitCode ? `${output}\n\nCommand exited with code ${exitCode}` : (output ?? "");
}

function note(call: AntigravityNormalizedCall, content: (TextContent | ImageContent)[], isError: boolean): string {
	const action = call.title ?? call.toolName;
	const result = content
		.map((block) => (block.type === "text" ? block.text : "(image)"))
		.filter((text) => text !== action)
		.join("\n");
	return `[Antigravity ${isError ? "failed" : "ran"}: ${action}]${result ? `\n${result}` : ""}`;
}

function parseRawSteps(raw: unknown[]): AntigravityPlanStep[] {
	const steps: AntigravityPlanStep[] = [];
	for (const item of raw) {
		if (!isJsonObject(item) || typeof item.title !== "string" || !item.title.trim()) continue;
		steps.push({
			title: item.title.trim(),
			status: normalizeStepStatus(item.status),
		});
	}
	return steps;
}

function normalizeStepStatus(value: unknown): AntigravityPlanStepStatus {
	switch (value) {
		case "done":
		case "completed":
			return "completed";
		case "in_progress":
			return "in_progress";
		case "skipped":
			return "skipped";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		default:
			return "pending";
	}
}

function planStepsEqual(left: readonly AntigravityPlanStep[], right: readonly AntigravityPlanStep[]): boolean {
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		if (
			left[i].title !== right[i].title ||
			left[i].status !== right[i].status ||
			left[i].priority !== right[i].priority
		) {
			return false;
		}
	}
	return true;
}

function acpPlanEntriesEqual(left: readonly AcpPlanEntry[], right: readonly AcpPlanEntry[]): boolean {
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		if (
			left[i].content !== right[i].content ||
			left[i].status !== right[i].status ||
			left[i].priority !== right[i].priority
		) {
			return false;
		}
	}
	return true;
}

function firstString(...values: unknown[]): string | undefined {
	for (const value of values) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function firstFiniteNumber(...values: unknown[]): number | undefined {
	for (const value of values) {
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return undefined;
}

function extractRawEdits(rawInput: JsonObject): Array<{ oldText: string; newText: string }> {
	if (typeof rawInput.Target === "string" && typeof rawInput.Replacement === "string") {
		return [{ oldText: rawInput.Target, newText: rawInput.Replacement }];
	}
	if (typeof rawInput.oldText === "string" && typeof rawInput.newText === "string") {
		return [{ oldText: rawInput.oldText, newText: rawInput.newText }];
	}
	if (Array.isArray(rawInput.Edits)) {
		const edits: Array<{ oldText: string; newText: string }> = [];
		for (const item of rawInput.Edits) {
			if (!isJsonObject(item)) continue;
			const oldText =
				typeof item.Target === "string" ? item.Target : typeof item.oldText === "string" ? item.oldText : undefined;
			const newText =
				typeof item.Replacement === "string"
					? item.Replacement
					: typeof item.newText === "string"
						? item.newText
						: undefined;
			if (oldText !== undefined && newText !== undefined) {
				edits.push({ oldText, newText });
			}
		}
		return edits;
	}
	return [];
}
