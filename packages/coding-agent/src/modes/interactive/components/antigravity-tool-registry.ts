import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import {
	type AcpToolCallContentBlock,
	type AntigravityNormalizedCall,
	type AntigravityToolCategory,
	isJsonObject,
} from "../../../core/antigravity-acp-protocol.ts";
import {
	type AntigravitySubagentSnapshot,
	type AntigravitySubagentTreeNode,
	buildAntigravitySubagentTree,
} from "../../../core/antigravity-subagents.ts";
import type { ToolRenderContext, ToolRenderers } from "../../../core/extensions/types.ts";
import { generateDiffString } from "../../../core/tools/edit-diff.ts";
import {
	formatToolDuration,
	getTextOutput,
	renderToolPath,
	replaceTabs,
	startToolTimer,
	toolTimerText,
} from "../../../core/tools/render-utils.ts";
import { type Theme, theme } from "../theme/theme.ts";
import { renderDiff } from "./diff.ts";

const COLLAPSED_ARG_LINES = 6;
const COLLAPSED_OUTPUT_LINES = 8;
const COUNTDOWN_BAR_WIDTH = 10;

export interface AntigravityRegistryContext {
	getCall?: () => AntigravityNormalizedCall | undefined;
	getSubagents?: () => readonly AntigravitySubagentSnapshot[];
}

export interface AntigravityCategoryRenderer {
	renderCall: (
		args: JsonObject | undefined,
		call: AntigravityNormalizedCall | undefined,
		thm: Theme,
		context: ToolRenderContext,
		registry: AntigravityRegistryContext,
	) => Text;
	renderResult: (
		result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details?: unknown },
		call: AntigravityNormalizedCall | undefined,
		thm: Theme,
		context: ToolRenderContext,
		registry: AntigravityRegistryContext,
	) => Text;
}

/**
 * Declarative UI registry mapping every `AntigravityToolCategory` to a first-class TUI renderer.
 * Routing is strictly category/schema-driven — zero hardcoded `title === ...` branches.
 */
export const ANTIGRAVITY_TOOL_RENDERERS: Record<AntigravityToolCategory, AntigravityCategoryRenderer> = {
	schedule: {
		renderCall(args, call, thm, context) {
			const input = resolveRawInput(args, call);
			const durationSec = finiteNumber(input?.DurationSeconds);
			const cron = stringVal(input?.CronExpression);
			const promptText = stringVal(input?.Prompt);
			const condition = stringVal(input?.TimerCondition);
			const isDaemon = input?.IsDaemon === true;
			const exactTiming = input?.ExactTiming === true;
			const maxIter = finiteNumber(input?.MaxIterations);

			if (durationSec !== undefined) {
				const state = context.state as { startedAt?: number; countdownInterval?: ReturnType<typeof setInterval> };
				state.startedAt ??= call?.startedAt ?? Date.now();
				if (context.isPartial && !context.isError) {
					const elapsedSec = Math.max(0, (Date.now() - state.startedAt) / 1000);
					const remainingSec = Math.max(0, Math.ceil(durationSec - elapsedSec));
					if (remainingSec > 0 && !state.countdownInterval) {
						state.countdownInterval = setInterval(() => context.invalidate(), 1000);
						state.countdownInterval.unref();
					} else if (remainingSec <= 0 && state.countdownInterval) {
						clearInterval(state.countdownInterval);
						state.countdownInterval = undefined;
					}
					const ratio = durationSec > 0 ? Math.min(1, elapsedSec / durationSec) : 1;
					const filled = Math.round(ratio * COUNTDOWN_BAR_WIDTH);
					const bar = `${"█".repeat(filled)}${"░".repeat(COUNTDOWN_BAR_WIDTH - filled)}`;
					const lines = [
						`${thm.fg("accent", "◷")} ${thm.fg("toolTitle", thm.bold("schedule"))}  ${thm.fg("accent", `timer ${durationSec}s`)}  ${thm.fg("dim", "·")}  ${thm.fg("warning", `${remainingSec}s left`)} ${thm.fg("accent", bar)}`,
					];
					appendScheduleDetails(
						lines,
						{ promptText, condition, input, excluded: SCHEDULE_TIMER_KEYS },
						thm,
						context.expanded,
						context,
					);
					appendMetaAndExtra(lines, call, thm, context.expanded);
					return reuseText(context, lines.join("\n"));
				}
				clearScheduleTimer(context);
				const statusBadge = context.isError ? thm.fg("error", "cancelled/failed") : thm.fg("success", "fired");
				const took = formatDurationBadge(call, context);
				const lines = [
					`${thm.fg(context.isError ? "error" : "success", "◷")} ${thm.fg("toolTitle", thm.bold("schedule"))}  ${thm.fg("accent", `timer ${durationSec}s`)}  ${thm.fg("dim", "·")}  ${statusBadge}${took}`,
				];
				appendScheduleDetails(
					lines,
					{ promptText, condition, input, excluded: SCHEDULE_TIMER_KEYS },
					thm,
					context.expanded,
					context,
				);
				appendMetaAndExtra(lines, call, thm, context.expanded);
				return reuseText(context, lines.join("\n"));
			}

			clearScheduleTimer(context);
			startToolTimer(context);
			if (cron) {
				const badges: string[] = [];
				if (isDaemon) badges.push("[daemon]");
				if (exactTiming) badges.push("[exact]");
				if (maxIter !== undefined) badges.push(`[max ${maxIter}]`);
				const badgeSuffix = badges.length > 0 ? `  ${thm.fg("warning", badges.join(" "))}` : "";
				const lines = [
					`${thm.fg("accent", "↻")} ${thm.fg("toolTitle", thm.bold("schedule"))}  ${thm.fg("accent", `cron "${cron}"`)}${badgeSuffix}`,
				];
				appendScheduleDetails(
					lines,
					{ promptText, input, excluded: SCHEDULE_CRON_KEYS },
					thm,
					context.expanded,
					context,
				);
				appendMetaAndExtra(lines, call, thm, context.expanded);
				return reuseText(context, lines.join("\n"));
			}

			return renderGenericLosslessCall("◷", call?.toolName ?? "schedule", undefined, input, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			if (!context.isPartial || context.isError) clearScheduleTimer(context);
			const input = resolveRawInput(isJsonObject(context.args) ? context.args : undefined, call);
			const isOneShot = finiteNumber(input?.DurationSeconds) !== undefined;
			const timer = isOneShot ? undefined : toolTimerText(context, context.isPartial);
			return reuseText(
				context,
				formatStandardResultLines(result, call, thm, context, timer, { omitFallbackDuration: isOneShot }),
			);
		},
	},

	task_control: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const action = stringVal(input?.Action ?? input?.action);
			const taskId = stringVal(input?.TaskId ?? input?.taskId);
			const subtitle = [action, taskId].filter(Boolean).join(" · ");
			const rest = omitKeys(input, ["Action", "action", "TaskId", "taskId"]);
			return renderGenericLosslessCall(
				"⚙",
				call?.toolName ?? "manage_task",
				subtitle || undefined,
				rest,
				call,
				thm,
				context,
			);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	subagent: {
		renderCall(args, call, thm, context, registry) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const role = stringVal(input?.Role ?? input?.role);
			const typeName = stringVal(input?.TypeName ?? input?.typeName);
			const model = stringVal(input?.Model ?? input?.model);
			const promptText = stringVal(input?.Prompt ?? input?.prompt);
			const displayTitle = role ?? call?.title ?? call?.toolName ?? "subagent";
			const metaParts = [typeName, model].filter(Boolean);
			const metaBadge = metaParts.length > 0 ? `  ${thm.fg("muted", `[${metaParts.join(" · ")}]`)}` : "";
			const lines = [
				`${thm.fg("accent", "◈")} ${thm.fg("toolTitle", thm.bold("subagent"))}  ${thm.fg("accent", displayTitle)}${metaBadge}`,
			];

			if (promptText) {
				const clipped = context.expanded ? promptText : clipInline(promptText, 120);
				lines.push(`  ${thm.fg("muted", "prompt:")} ${thm.fg("text", clipped)}`);
			}

			const extraInput = omitKeys(input, [
				"Role",
				"role",
				"TypeName",
				"typeName",
				"Model",
				"model",
				"Prompt",
				"prompt",
			]);
			appendRemainingFields(lines, extraInput, thm, context.expanded, context);

			const subagents = registry.getSubagents?.() ?? [];
			const matchedNodes = findMatchingSubagentTree(subagents, call, context.toolCallId);
			if (matchedNodes.length > 0) {
				for (const node of matchedNodes) {
					appendInlineSubagentTree(lines, node, "", true, thm, context.expanded);
				}
			}
			appendMetaAndExtra(lines, call, thm, context.expanded);
			return reuseText(context, lines.join("\n"));
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer, { skipEcho: true }));
		},
	},

	subagent_control: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const subtitle =
				firstNonEmpty(
					stringVal(input?.Action),
					stringVal(input?.Name),
					stringVal(input?.Recipient),
					stringVal(input?.Role),
				) ?? undefined;
			const rest = omitKeys(input, ["Action", "Name", "Recipient", "Role"]);
			return renderGenericLosslessCall("◈", call?.toolName ?? "subagent", subtitle, rest, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	workflow: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const subtitle = firstNonEmpty(
				stringVal(input?.Description),
				stringVal(input?.action),
				stringVal(input?.title),
			);
			const rest = omitKeys(input, ["Description", "action", "title"]);
			return renderGenericLosslessCall("◈", call?.toolName ?? "workflow", subtitle, rest, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	search: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const query = stringVal(input?.query ?? input?.Query ?? input?.pattern);
			const domain = stringVal(input?.domain ?? input?.path);
			const subtitle = [query ? `"${query}"` : undefined, domain ? `in ${domain}` : undefined]
				.filter(Boolean)
				.join(" ");
			const rest = omitKeys(input, ["query", "Query", "pattern", "domain", "path"]);
			return renderGenericLosslessCall(
				"⌕",
				call?.toolName ?? "search",
				subtitle || cleanTitle(call),
				rest,
				call,
				thm,
				context,
			);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	fetch: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const target = stringVal(input?.url ?? input?.Url ?? input?.uri);
			const rest = omitKeys(input, ["url", "Url", "uri"]);
			return renderGenericLosslessCall(
				"⇣",
				call?.toolName ?? "fetch",
				target ?? cleanTitle(call),
				rest,
				call,
				thm,
				context,
			);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	file_mutation: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const icon = call?.kind === "move" ? "→" : "✕";
			const name = call?.toolName ?? call?.kind ?? "file";
			return renderGenericLosslessCall(icon, name, cleanTitle(call), input, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	think: {
		renderCall(args, call, thm, context) {
			const input = resolveRawInput(args, call);
			return renderGenericLosslessCall("◇", call?.toolName ?? "think", cleanTitle(call), input, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			return reuseText(
				context,
				formatStandardResultLines(result, call, thm, context, undefined, {
					omitFallbackDuration: true,
					textStyle: (line) => thm.italic(thm.fg("thinkingText", line)),
				}),
			);
		},
	},

	execute: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const cmd = stringVal(input?.CommandLine ?? input?.command) ?? cleanTitle(call);
			const rest = omitKeys(input, ["CommandLine", "command"]);
			return renderGenericLosslessCall("$", call?.toolName ?? "execute", cmd, rest, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	read: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			return renderGenericLosslessCall("▸", call?.toolName ?? "read", cleanTitle(call), input, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	edit: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			return renderGenericLosslessCall("✎", call?.toolName ?? "edit", cleanTitle(call), input, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},

	plan_steps: {
		renderCall(args, call, thm, context) {
			const input = resolveRawInput(args, call);
			const steps = Array.isArray(input?.steps) ? input.steps : [];
			const lines = [
				`${thm.fg("accent", "◆")} ${thm.fg("toolTitle", thm.bold("update_steps"))}  ${thm.fg("muted", `(${steps.length} steps)`)}`,
			];
			for (const item of steps) {
				if (!isJsonObject(item)) continue;
				const status = stringVal(item.status) ?? "pending";
				const title = stringVal(item.title) ?? "";
				const glyph =
					status === "done" || status === "completed"
						? thm.fg("success", "✓")
						: status === "in_progress"
							? thm.fg("accent", "▸")
							: thm.fg("muted", "○");
				lines.push(`  ${glyph} ${thm.fg("text", title)}`);
			}
			appendMetaAndExtra(lines, call, thm, context.expanded);
			return reuseText(context, lines.join("\n"));
		},
		renderResult(result, call, thm, context) {
			return reuseText(context, formatStandardResultLines(result, call, thm, context, undefined));
		},
	},

	unknown: {
		renderCall(args, call, thm, context) {
			startToolTimer(context);
			const input = resolveRawInput(args, call);
			const name = call?.rawName ?? call?.toolName ?? "tool";
			return renderGenericLosslessCall("⚙", name, cleanTitle(call), input, call, thm, context);
		},
		renderResult(result, call, thm, context) {
			const timer = toolTimerText(context, context.isPartial);
			return reuseText(context, formatStandardResultLines(result, call, thm, context, timer));
		},
	},
};

/** Resolve `ToolRenderers` for a given `AntigravityToolCategory` from the declarative registry. */
export function getAntigravityToolRenderers(
	category: AntigravityToolCategory,
	registry: AntigravityRegistryContext = {},
): ToolRenderers {
	const renderer = ANTIGRAVITY_TOOL_RENDERERS[category];
	return {
		renderCall(args, thm, context) {
			const call = registry.getCall?.();
			return renderer.renderCall(isJsonObject(args) ? args : undefined, call, thm, context, registry);
		},
		renderResult(result, _options, thm, context) {
			const detailsCall = extractCallFromDetails(result.details);
			const call = detailsCall ?? registry.getCall?.();
			return renderer.renderResult(result, call, thm, context, registry);
		},
	};
}

/** Format any `JsonValue` recursively into clean indented key/value lines without losing fields. */
export function formatStructuredValue(value: JsonValue, indent = 2): string[] {
	const pad = " ".repeat(indent);
	if (value === null) return [`${pad}null`];
	if (typeof value === "string") {
		const normalized = replaceTabs(value).replace(/\r/g, "");
		return normalized.split("\n").map((line) => `${pad}${line}`);
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return [`${pad}${String(value)}`];
	}
	if (Array.isArray(value)) {
		if (value.length === 0) return [`${pad}[]`];
		const out: string[] = [];
		for (const item of value) {
			if (isJsonObject(item) || Array.isArray(item)) {
				out.push(`${pad}-`);
				out.push(...formatStructuredValue(item, indent + 2));
			} else {
				const scalar = typeof item === "string" ? item : JSON.stringify(item);
				out.push(`${pad}- ${scalar}`);
			}
		}
		return out;
	}
	const entries = Object.entries(value);
	if (entries.length === 0) return [`${pad}{}`];
	const out: string[] = [];
	for (const [key, entryVal] of entries) {
		if (entryVal === undefined) continue;
		if (isJsonObject(entryVal)) {
			const nestedEntries = Object.entries(entryVal);
			if (nestedEntries.length === 0) {
				out.push(`${pad}${key}: {}`);
			} else {
				out.push(`${pad}${key}:`);
				out.push(...formatStructuredValue(entryVal, indent + 2));
			}
		} else if (Array.isArray(entryVal)) {
			if (entryVal.length === 0) {
				out.push(`${pad}${key}: []`);
			} else {
				out.push(`${pad}${key}:`);
				out.push(...formatStructuredValue(entryVal, indent + 2));
			}
		} else if (typeof entryVal === "string") {
			const cleaned = replaceTabs(entryVal).replace(/\r/g, "");
			const parts = cleaned.split("\n");
			out.push(`${pad}${key}: ${parts[0]}`);
			for (let i = 1; i < parts.length; i++) {
				out.push(`${pad}  ${parts[i]}`);
			}
		} else {
			out.push(`${pad}${key}: ${String(entryVal)}`);
		}
	}
	return out;
}

const SCHEDULE_TIMER_KEYS = ["DurationSeconds", "Prompt", "TimerCondition"];
const SCHEDULE_CRON_KEYS = ["CronExpression", "Prompt", "IsDaemon", "ExactTiming", "MaxIterations"];

function reuseText(context: ToolRenderContext, text: string): Text {
	const component = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
	component.setText(text);
	return component;
}

function clearScheduleTimer(context: ToolRenderContext): void {
	const state = context.state as { countdownInterval?: ReturnType<typeof setInterval> };
	if (state.countdownInterval) {
		clearInterval(state.countdownInterval);
		state.countdownInterval = undefined;
	}
}

function appendScheduleDetails(
	lines: string[],
	data: {
		promptText?: string;
		condition?: string;
		input?: JsonObject;
		excluded: readonly string[];
	},
	thm: Theme,
	expanded: boolean,
	context: ToolRenderContext,
): void {
	if (data.condition) {
		lines.push(`  ${thm.fg("muted", "until:")} ${thm.fg("text", data.condition)}`);
	}
	if (data.promptText) {
		const shown = expanded ? data.promptText : clipInline(data.promptText, 120);
		const parts = replaceTabs(shown).replace(/\r/g, "").split("\n");
		lines.push(`  ${thm.fg("muted", "prompt:")} ${thm.fg("text", parts[0] ?? "")}`);
		for (let i = 1; i < parts.length; i++) {
			lines.push(`    ${thm.fg("text", parts[i] ?? "")}`);
		}
	}
	const rest = omitKeys(data.input, data.excluded);
	appendRemainingFields(lines, rest, thm, expanded, context);
}

function renderGenericLosslessCall(
	icon: string,
	name: string,
	subtitle: string | undefined,
	input: JsonObject | undefined,
	call: AntigravityNormalizedCall | undefined,
	thm: Theme,
	context: ToolRenderContext,
): Text {
	const iconColor = context.isError ? "error" : context.isPartial ? "accent" : "success";
	const subText = subtitle ? `  ${thm.fg("accent", subtitle)}` : "";
	const lines = [`${thm.fg(iconColor, icon)} ${thm.fg("toolTitle", thm.bold(name))}${subText}`];

	if (call && call.locations.length > 0) {
		const locs = call.locations
			.map(
				(loc) =>
					`${renderToolPath(loc.path, thm, context.cwd)}${loc.line != null ? thm.fg("warning", `:${loc.line}`) : ""}`,
			)
			.join(thm.fg("dim", ", "));
		lines.push(`  ${thm.fg("muted", "paths:")} ${locs}`);
	}

	appendRemainingFields(lines, input, thm, context.expanded, context);
	appendMetaAndExtra(lines, call, thm, context.expanded);
	return reuseText(context, lines.join("\n"));
}

function appendMetaAndExtra(
	lines: string[],
	call: AntigravityNormalizedCall | undefined,
	thm: Theme,
	expanded: boolean,
): void {
	if (!expanded) return;
	if (call?.meta) {
		lines.push(`  ${thm.fg("dim", "_meta:")}`);
		for (const line of formatStructuredValue(call.meta, 4)) {
			lines.push(thm.fg("dim", line));
		}
	}
	if (call?.extra) {
		lines.push(`  ${thm.fg("dim", "extra:")}`);
		for (const line of formatStructuredValue(call.extra, 4)) {
			lines.push(thm.fg("dim", line));
		}
	}
}

function appendRemainingFields(
	lines: string[],
	input: JsonObject | undefined,
	thm: Theme,
	expanded: boolean,
	context: ToolRenderContext,
): void {
	if (!input || Object.keys(input).length === 0) return;
	const fieldLines = formatStructuredValue(input, 2);
	const displayLines = expanded ? fieldLines : fieldLines.slice(0, COLLAPSED_ARG_LINES);
	for (const line of displayLines) {
		lines.push(thm.fg("muted", line));
	}
	if (!expanded && fieldLines.length > COLLAPSED_ARG_LINES) {
		const hidden = fieldLines.length - COLLAPSED_ARG_LINES;
		lines.push(
			`  ${thm.fg("dim", `... (+${hidden} more parameter lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${thm.fg("dim", ")")}`,
		);
	}
}

function formatStandardResultLines(
	result: { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; details?: unknown },
	call: AntigravityNormalizedCall | undefined,
	thm: Theme,
	context: ToolRenderContext,
	timerText: string | undefined,
	options?: { skipEcho?: boolean; omitFallbackDuration?: boolean; textStyle?: (line: string) => string },
): string {
	const parts: string[] = [];

	// Render any diff content blocks cleanly with line-level highlighting.
	if (call) {
		const diffs = call.content.filter(
			(block): block is Extract<AcpToolCallContentBlock, { type: "diff" }> => block.type === "diff",
		);
		for (const diffBlock of diffs) {
			const { diff } = generateDiffString(diffBlock.oldText ?? "", diffBlock.newText);
			if (diff) {
				parts.push("");
				parts.push(renderToolPath(diffBlock.path, thm, context.cwd));
				parts.push(renderDiff(diff));
			}
		}
	}

	const rawText = getTextOutput(result, context.showImages).trim();
	const echoTarget = call?.title ?? call?.toolName;
	const text = options?.skipEcho && rawText === echoTarget ? "" : rawText;
	const textStyle = options?.textStyle ?? ((line: string) => thm.fg(context.isError ? "error" : "toolOutput", line));
	if (text && text !== echoTarget) {
		const lines = text.split("\n");
		const visible = context.expanded ? lines : lines.slice(0, COLLAPSED_OUTPUT_LINES);
		parts.push("");
		for (const line of visible) {
			parts.push(textStyle(line));
		}
		if (!context.expanded && lines.length > COLLAPSED_OUTPUT_LINES) {
			const remaining = lines.length - COLLAPSED_OUTPUT_LINES;
			parts.push(
				`${thm.fg("muted", `... (${remaining} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${thm.fg("muted", ")")}`,
			);
		}
	}

	// Ensure structured rawOutput is never lost if it holds fields beyond the summarized text output.
	if (call?.rawOutput !== undefined) {
		const isEmptyObject = isJsonObject(call.rawOutput) && Object.keys(call.rawOutput).length === 0;
		const matchesText =
			typeof call.rawOutput === "string" && (call.rawOutput.trim() === "" || call.rawOutput.trim() === text);
		if (!isEmptyObject && !matchesText) {
			const structured = formatStructuredValue(call.rawOutput, 2);
			if (context.expanded || !text) {
				const visible = context.expanded ? structured : structured.slice(0, COLLAPSED_OUTPUT_LINES);
				parts.push("");
				parts.push(thm.fg("dim", "output:"));
				for (const line of visible) {
					parts.push(thm.fg("toolOutput", line));
				}
				if (!context.expanded && structured.length > COLLAPSED_OUTPUT_LINES) {
					parts.push(
						`  ${thm.fg("dim", `... (+${structured.length - COLLAPSED_OUTPUT_LINES} more output lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${thm.fg("dim", ")")}`,
					);
				}
			}
		}
	}

	const effectiveTimer =
		timerText ??
		(!options?.omitFallbackDuration && call?.durationMs !== undefined
			? `Took ${formatToolDuration(call.durationMs)}`
			: undefined);
	if (effectiveTimer) {
		parts.push("");
		parts.push(thm.fg("muted", effectiveTimer));
	}
	return parts.join("\n").trimStart();
}

function findMatchingSubagentTree(
	subagents: readonly AntigravitySubagentSnapshot[],
	call: AntigravityNormalizedCall | undefined,
	toolCallId: string,
): AntigravitySubagentTreeNode[] {
	if (subagents.length === 0) return [];
	const tree = buildAntigravitySubagentTree(subagents);
	const matchesNode = (node: AntigravitySubagentTreeNode): boolean =>
		node.snapshot.parentToolCallId === toolCallId ||
		(call?.subagentSessionId !== undefined && node.snapshot.sessionId === call.subagentSessionId) ||
		node.snapshot.sessionId === toolCallId;

	const results: AntigravitySubagentTreeNode[] = [];
	const visit = (nodes: readonly AntigravitySubagentTreeNode[]) => {
		for (const node of nodes) {
			if (matchesNode(node)) {
				results.push(node);
			} else {
				visit(node.children);
			}
		}
	};
	visit(tree);
	return results;
}

function appendInlineSubagentTree(
	lines: string[],
	node: AntigravitySubagentTreeNode,
	indent: string,
	isLast: boolean,
	thm: Theme,
	expanded: boolean,
): void {
	const { snapshot } = node;
	const branch = indent === "" ? "  " : `${indent}${isLast ? "└─ " : "├─ "}`;
	const childIndent = indent === "" ? "  " : `${indent}${isLast ? "   " : "│  "}`;
	const badge =
		snapshot.status === "running"
			? thm.fg("accent", "[run]")
			: snapshot.status === "completed"
				? thm.fg("success", "[ok]")
				: snapshot.status === "failed"
					? thm.fg("error", "[err]")
					: thm.fg("warning", "[cancel]");
	const elapsedMs = (snapshot.finishedAt ?? Date.now()) - snapshot.startedAt;
	const meta = thm.fg("dim", `(${formatToolDuration(Math.max(0, elapsedMs))}, ${snapshot.toolCount} tools)`);
	lines.push(`${branch}${badge} ${thm.fg("text", snapshot.title)} ${meta}`);

	const toolEntries = snapshot.entries.filter(
		(entry): entry is Extract<typeof entry, { kind: "tool" }> => entry.kind === "tool",
	);
	const visibleTools = expanded ? toolEntries : toolEntries.slice(-3);
	if (!expanded && toolEntries.length > visibleTools.length) {
		lines.push(`${childIndent}  ${thm.fg("dim", `... +${toolEntries.length - visibleTools.length} earlier tools`)}`);
	}
	for (let i = 0; i < visibleTools.length; i++) {
		const tool = visibleTools[i]!;
		const toolLast = i === visibleTools.length - 1 && node.children.length === 0;
		const connector = toolLast ? "└─" : "├─";
		const tGlyph =
			tool.status === "running"
				? thm.fg("accent", "▸")
				: tool.status === "failed"
					? thm.fg("error", "✗")
					: thm.fg("success", "✓");
		const summary = tool.summary
			? ` ${thm.fg("dim", "—")} ${thm.fg("muted", clipInline(tool.summary, expanded ? 200 : 60))}`
			: "";
		lines.push(`${childIndent}${thm.fg("dim", connector)} ${tGlyph} ${thm.fg("text", tool.title)}${summary}`);
		if (expanded && tool.normalized?.rawInput !== undefined) {
			for (const argLine of formatStructuredValue(tool.normalized.rawInput, 2)) {
				lines.push(`${childIndent}${thm.fg("dim", "│")}   ${thm.fg("dim", argLine.trimStart())}`);
			}
		}
	}

	for (let i = 0; i < node.children.length; i++) {
		appendInlineSubagentTree(lines, node.children[i]!, childIndent, i === node.children.length - 1, thm, expanded);
	}
}

function resolveRawInput(
	args: JsonObject | undefined,
	call: AntigravityNormalizedCall | undefined,
): JsonObject | undefined {
	if (call && isJsonObject(call.rawInput)) return call.rawInput;
	return args;
}

function extractCallFromDetails(details: unknown): AntigravityNormalizedCall | undefined {
	if (!isJsonObject(details) || !isJsonObject(details.antigravity)) return undefined;
	const candidate = details.antigravity;
	if (typeof candidate.toolCallId !== "string" || typeof candidate.toolName !== "string") return undefined;
	return candidate as unknown as AntigravityNormalizedCall;
}

function cleanTitle(call: AntigravityNormalizedCall | undefined): string | undefined {
	if (!call?.title) return undefined;
	const redundant = call.rawName ? `Run ${call.rawName}` : undefined;
	return call.title === redundant ? undefined : call.title;
}

function omitKeys(input: JsonObject | undefined, keys: readonly string[]): JsonObject | undefined {
	if (!input) return undefined;
	const skip = new Set(keys);
	const out: JsonObject = {};
	let count = 0;
	for (const [k, v] of Object.entries(input)) {
		if (!skip.has(k) && v !== undefined) {
			out[k] = v;
			count++;
		}
	}
	return count > 0 ? out : undefined;
}

function formatDurationBadge(call: AntigravityNormalizedCall | undefined, context: ToolRenderContext): string {
	const ms = context.durationMs ?? call?.durationMs;
	return ms !== undefined ? `  ${theme.fg("dim", `(${formatToolDuration(ms)})`)}` : "";
}

function stringVal(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstNonEmpty(...values: (string | undefined)[]): string | undefined {
	for (const v of values) {
		if (v) return v;
	}
	return undefined;
}

function clipInline(text: string, maxChars: number): string {
	const oneLine = text.replace(/\s+/g, " ").trim();
	return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars - 3)}...` : oneLine;
}
