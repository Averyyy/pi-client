// Normalizes agy ACP wire frames at the trust boundary and performs lossless idempotent state reduction.
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import {
	type AcpAvailableCommand,
	type AcpConfigOption,
	type AcpUsageUpdate,
	parseAcpAvailableCommands,
	parseAcpUsageUpdate,
} from "./antigravity-acp.ts";
import type { AcpPlanEntry } from "./antigravity-interactions.ts";
import { normalizeAcpPath } from "./antigravity-workspace.ts";

export type AcpToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export type AcpToolCallContentBlock =
	| { type: "content"; content: { type: "text"; text: string } }
	| { type: "content"; content: { type: "image"; data: string; mimeType: string } }
	| { type: "content"; content: { type: string; [key: string]: JsonValue | undefined } }
	| { type: "diff"; path: string; oldText?: string | null; newText: string }
	| { type: "terminal"; terminalId: string }
	| { type: "session"; sessionId?: string; title?: string }
	| { type: "unknown"; rawType: string; raw: JsonObject };

export interface AcpToolCallLocation {
	path: string;
	line?: number | null;
}

export interface AcpToolCallFrame {
	isUpdate: boolean;
	toolCallId: string;
	wireChildSessionId?: string;
	innerToolCallId: string;
	name?: string;
	title?: string;
	kind?: string;
	status?: AcpToolCallStatus;
	rawInput?: JsonValue;
	rawOutput?: JsonValue;
	content?: AcpToolCallContentBlock[];
	locations?: AcpToolCallLocation[];
	meta?: JsonObject;
	extra?: JsonObject;
}

export type AntigravityToolCategory =
	| "plan_steps"
	| "schedule"
	| "task_control"
	| "subagent"
	| "subagent_control"
	| "workflow"
	| "read"
	| "edit"
	| "execute"
	| "search"
	| "fetch"
	| "file_mutation"
	| "think"
	| "unknown";

export interface AntigravityNormalizedCall {
	toolCallId: string;
	innerToolCallId: string;
	wireChildSessionId?: string;
	category: AntigravityToolCategory;
	toolName: string;
	rawName?: string;
	kind?: string;
	title?: string;
	status: AcpToolCallStatus;
	rawInput?: JsonValue;
	rawOutput?: JsonValue;
	content: AcpToolCallContentBlock[];
	locations: AcpToolCallLocation[];
	meta?: JsonObject;
	extra?: JsonObject;
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
	durationMs?: number;
	translatedToPi: boolean;
	subagentSessionId?: string;
}

export type AcpCompactionWireUpdate =
	| { sessionUpdate: "compaction_update"; compactionId: string; status: string; error?: string | null }
	| { sessionUpdate: "compaction_summary_chunk"; compactionId: string; text?: string };

export type AcpChunkPayload =
	| { kind: "text"; text: string }
	| { kind: "image"; data: string; mimeType: string }
	| { kind: "other"; raw: JsonObject };

export type AcpNormalizedUpdate =
	| { kind: "agent_message_chunk"; content: AcpChunkPayload }
	| { kind: "agent_thought_chunk"; content: AcpChunkPayload }
	| { kind: "user_message_chunk"; content: AcpChunkPayload }
	| { kind: "config_option_update"; configOptions: AcpConfigOption[] }
	| { kind: "current_mode_update"; currentModeId: string }
	| { kind: "available_commands_update"; availableCommands: AcpAvailableCommand[] }
	| { kind: "usage_update"; usage: AcpUsageUpdate }
	| { kind: "session_info_update"; title?: string }
	| { kind: "plan"; planId: string | null; entries: AcpPlanEntry[] }
	| { kind: "plan_markdown"; planId: string; content: string }
	| { kind: "plan_removed"; planId: string }
	| { kind: "compaction"; update: AcpCompactionWireUpdate }
	| { kind: "subagent_update"; raw: JsonObject }
	| { kind: "tool_call"; frame: AcpToolCallFrame }
	| { kind: "unknown_update"; sessionUpdate: string; raw: JsonObject };

const UUID_PREFIX_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

const KNOWN_TOOL_CALL_KEYS = new Set([
	"sessionUpdate",
	"toolCallId",
	"name",
	"title",
	"kind",
	"status",
	"args",
	"rawInput",
	"rawOutput",
	"content",
	"locations",
	"_meta",
]);

const STATUS_RANK: Record<AcpToolCallStatus, number> = {
	pending: 0,
	in_progress: 1,
	completed: 2,
	failed: 2,
};

/** Type guard at JSON wire/storage boundaries: plain non-array objects only. */
export function isJsonObject(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Narrow an arbitrary JSON-like value at a wire boundary into a clone-free `JsonValue`. */
export function toJsonValue(value: unknown): JsonValue | undefined {
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : null;
	if (Array.isArray(value)) {
		const items: JsonValue[] = [];
		for (const item of value) {
			const normalized = toJsonValue(item);
			items.push(normalized === undefined ? null : normalized);
		}
		return items;
	}
	if (typeof value === "object") {
		const out: JsonObject = {};
		for (const [key, entry] of Object.entries(value)) {
			if (entry === undefined) continue;
			const normalized = toJsonValue(entry);
			if (normalized !== undefined) out[key] = normalized;
		}
		return out;
	}
	return undefined;
}

/** Split `<childSessionId>:<innerToolCallId>` routed onto the root stream by agy for child tool calls. */
export function parseWireChildToolCallId(
	toolCallId: string,
	knownChildIds?: ReadonlySet<string>,
): { childSessionId?: string; innerToolCallId: string } {
	if (knownChildIds && knownChildIds.size > 0) {
		const colon = toolCallId.indexOf(":");
		if (colon > 0) {
			const prefix = toolCallId.slice(0, colon);
			if (knownChildIds.has(prefix)) {
				return { childSessionId: prefix, innerToolCallId: toolCallId.slice(colon + 1) };
			}
		}
	}
	const match = UUID_PREFIX_PATTERN.exec(toolCallId);
	if (match) {
		return { childSessionId: match[1], innerToolCallId: match[2] };
	}
	return { innerToolCallId: toolCallId };
}

/** Whether a JSON value carries no meaningful fields and must never clobber existing data. */
export function isEmptyJsonValue(value: JsonValue | undefined): boolean {
	if (value === undefined || value === null) return true;
	if (typeof value === "string") return value.length === 0;
	if (Array.isArray(value)) return value.length === 0;
	if (typeof value === "object") return Object.keys(value).length === 0;
	return false;
}

/**
 * Losslessly merge two `JsonValue` trees: populated values are never overwritten by empty
 * placeholders (`undefined`, `null`, `""`, `{}`, `[]`), and nested objects merge key-by-key.
 */
export function mergeJsonValueLossless(
	prev: JsonValue | undefined,
	next: JsonValue | undefined,
): JsonValue | undefined {
	if (next === undefined) return prev;
	if (prev === undefined) return next;
	if (prev === null && next !== null) return next;
	if (isEmptyJsonValue(next)) return prev;
	if (isJsonObject(prev) && isJsonObject(next)) {
		const merged: JsonObject = { ...prev };
		for (const [key, nextVal] of Object.entries(next)) {
			if (nextVal === undefined) continue;
			const combined = mergeJsonValueLossless(prev[key], nextVal);
			if (combined !== undefined) merged[key] = combined;
		}
		return merged;
	}
	if (isEmptyJsonValue(prev)) return next;
	return next;
}

/** Parse one ACP `session/update` payload at the wire trust boundary. */
export function parseAcpSessionUpdate(
	raw: unknown,
	knownChildIds?: ReadonlySet<string>,
): AcpNormalizedUpdate | undefined {
	if (!isJsonObject(raw) || typeof raw.sessionUpdate !== "string" || !raw.sessionUpdate) return undefined;
	const updateType = raw.sessionUpdate;
	switch (updateType) {
		case "agent_message_chunk": {
			const content = parseChunkPayload(raw.content);
			return content ? { kind: "agent_message_chunk", content } : undefined;
		}
		case "agent_thought_chunk": {
			const content = parseChunkPayload(raw.content);
			return content ? { kind: "agent_thought_chunk", content } : undefined;
		}
		case "user_message_chunk": {
			const content = parseChunkPayload(raw.content);
			return content ? { kind: "user_message_chunk", content } : undefined;
		}
		case "config_option_update": {
			if (!Array.isArray(raw.configOptions)) return undefined;
			return { kind: "config_option_update", configOptions: raw.configOptions as unknown as AcpConfigOption[] };
		}
		case "current_mode_update": {
			if (typeof raw.currentModeId !== "string" || !raw.currentModeId) return undefined;
			return { kind: "current_mode_update", currentModeId: raw.currentModeId };
		}
		case "available_commands_update": {
			const availableCommands = parseAcpAvailableCommands(raw.availableCommands);
			return availableCommands ? { kind: "available_commands_update", availableCommands } : undefined;
		}
		case "usage_update": {
			const usage = parseAcpUsageUpdate(raw);
			return usage ? { kind: "usage_update", usage } : undefined;
		}
		case "session_info_update": {
			return {
				kind: "session_info_update",
				...(typeof raw.title === "string" && raw.title ? { title: raw.title } : {}),
			};
		}
		case "plan": {
			const entries = parsePlanEntries(raw.entries);
			return entries ? { kind: "plan", planId: null, entries } : undefined;
		}
		case "plan_update": {
			if (!isJsonObject(raw.plan) || typeof raw.plan.planId !== "string") return undefined;
			if (raw.plan.type === "items") {
				const entries = parsePlanEntries(raw.plan.entries);
				return entries ? { kind: "plan", planId: raw.plan.planId, entries } : undefined;
			}
			if (raw.plan.type === "markdown" && typeof raw.plan.content === "string") {
				return { kind: "plan_markdown", planId: raw.plan.planId, content: raw.plan.content };
			}
			return undefined;
		}
		case "plan_removed": {
			if (typeof raw.planId !== "string") return undefined;
			return { kind: "plan_removed", planId: raw.planId };
		}
		case "compaction_update": {
			if (typeof raw.compactionId !== "string" || typeof raw.status !== "string") return undefined;
			return {
				kind: "compaction",
				update: {
					sessionUpdate: "compaction_update",
					compactionId: raw.compactionId,
					status: raw.status,
					...(raw.error === null || typeof raw.error === "string" ? { error: raw.error } : {}),
				},
			};
		}
		case "compaction_summary_chunk": {
			if (typeof raw.compactionId !== "string") return undefined;
			const content =
				isJsonObject(raw.content) && raw.content.type === "text" && typeof raw.content.text === "string"
					? raw.content.text
					: undefined;
			return {
				kind: "compaction",
				update: {
					sessionUpdate: "compaction_summary_chunk",
					compactionId: raw.compactionId,
					...(content !== undefined ? { text: content } : {}),
				},
			};
		}
		case "subagent_update":
			return { kind: "subagent_update", raw };
		case "tool_call":
		case "tool_call_update": {
			const frame = parseToolCallFrame(raw, knownChildIds);
			return frame ? { kind: "tool_call", frame } : undefined;
		}
		default:
			return { kind: "unknown_update", sessionUpdate: updateType, raw };
	}
}

/** Parse one raw `tool_call` / `tool_call_update` payload into a normalized frame. */
export function parseToolCallFrame(raw: unknown, knownChildIds?: ReadonlySet<string>): AcpToolCallFrame | undefined {
	if (!isJsonObject(raw) || typeof raw.toolCallId !== "string" || !raw.toolCallId) return undefined;
	const { childSessionId, innerToolCallId } = parseWireChildToolCallId(raw.toolCallId, knownChildIds);
	const wireArgs = raw.args !== undefined ? toJsonValue(raw.args) : undefined;
	const wireRawInput = raw.rawInput !== undefined ? toJsonValue(raw.rawInput) : undefined;
	const mergedRawInput = mergeJsonValueLossless(wireArgs, wireRawInput);
	const rawOutput = raw.rawOutput !== undefined ? toJsonValue(raw.rawOutput) : undefined;
	const status = parseToolCallStatus(raw.status);
	const content = Array.isArray(raw.content) ? parseToolCallContentBlocks(raw.content) : undefined;
	const locations = Array.isArray(raw.locations) ? parseToolCallLocations(raw.locations) : undefined;
	const meta = isJsonObject(raw._meta) ? (toJsonValue(raw._meta) as JsonObject) : undefined;

	let extra: JsonObject | undefined;
	for (const [key, value] of Object.entries(raw)) {
		if (KNOWN_TOOL_CALL_KEYS.has(key) || value === undefined) continue;
		const jsonValue = toJsonValue(value);
		if (jsonValue !== undefined) {
			extra ??= {};
			extra[key] = jsonValue;
		}
	}

	return {
		isUpdate: raw.sessionUpdate === "tool_call_update",
		toolCallId: raw.toolCallId,
		...(childSessionId ? { wireChildSessionId: childSessionId } : {}),
		innerToolCallId,
		...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
		...(typeof raw.title === "string" && raw.title.trim() ? { title: raw.title.trim() } : {}),
		...(typeof raw.kind === "string" && raw.kind.trim() ? { kind: raw.kind.trim() } : {}),
		...(status ? { status } : {}),
		...(mergedRawInput !== undefined ? { rawInput: mergedRawInput } : {}),
		...(rawOutput !== undefined ? { rawOutput } : {}),
		...(content !== undefined ? { content } : {}),
		...(locations !== undefined ? { locations } : {}),
		...(meta ? { meta } : {}),
		...(extra ? { extra } : {}),
	};
}

/** Classify a tool call purely from structured protocol fields (`name`, `kind`, `content`), never `title`. */
export function classifyAntigravityToolCall(params: {
	rawName?: string;
	kind?: string;
	content?: readonly AcpToolCallContentBlock[];
}): AntigravityToolCategory {
	switch (params.rawName) {
		case "update_steps":
			return "plan_steps";
		case "schedule":
			return "schedule";
		case "manage_task":
			return "task_control";
		case "invoke_subagent":
			return "subagent";
		case "manage_subagents":
		case "define_subagent":
		case "send_message":
			return "subagent_control";
		case "run_workflow":
		case "swarm":
			return "workflow";
		case "read_file":
			return "read";
		case "edit_file":
		case "write_file":
			return "edit";
		case "run_command":
			return "execute";
		case "search_web":
			return "search";
	}
	if (params.content?.some((item) => item.type === "session" && Boolean(item.sessionId))) {
		return "subagent";
	}
	switch (params.kind) {
		case "read":
			return "read";
		case "edit":
			return "edit";
		case "execute":
			return "execute";
		case "search":
			return "search";
		case "fetch":
			return "fetch";
		case "delete":
		case "move":
			return "file_mutation";
		case "think":
			return "think";
		default:
			return "unknown";
	}
}

/** Compute a clean canonical display tool name without flattening to `agy_other`. */
export function resolveCanonicalToolName(rawName?: string, kind?: string): string {
	if (rawName) return rawName;
	if (kind && kind !== "other") return kind;
	return "tool";
}

/**
 * Idempotently reduce one `AcpToolCallFrame` into an `AntigravityNormalizedCall`.
 * - Out-of-order status frames never regress terminal (`completed`/`failed`) back to `pending`/`in_progress`.
 * - Late `rawInput`, `rawOutput`, `content`, `locations`, `_meta`, and `extra` still merge losslessly.
 */
export function mergeToolCallFrame(
	existing: AntigravityNormalizedCall | undefined,
	frame: AcpToolCallFrame,
	now = Date.now(),
): AntigravityNormalizedCall {
	const rawName = frame.name ?? existing?.rawName;
	const kind = frame.kind ?? existing?.kind;
	const title = frame.title ?? existing?.title;
	const rawInput = mergeJsonValueLossless(existing?.rawInput, frame.rawInput);
	const rawOutput = mergeJsonValueLossless(existing?.rawOutput, frame.rawOutput);
	const content = mergeContentBlocks(existing?.content ?? [], frame.content);
	const locations = mergeLocations(existing?.locations ?? [], frame.locations);
	const meta = mergeJsonObject(existing?.meta, frame.meta);
	const extra = mergeJsonObject(existing?.extra, frame.extra);

	const prevStatus = existing?.status ?? "pending";
	const nextStatus = frame.status;
	let status = prevStatus;
	if (nextStatus !== undefined) {
		if (STATUS_RANK[nextStatus] > STATUS_RANK[prevStatus]) {
			status = nextStatus;
		} else if (STATUS_RANK[nextStatus] === STATUS_RANK[prevStatus] && nextStatus === "failed") {
			// A late failure verdict overrides a completed status if status rank ties, never vice versa.
			status = "failed";
		}
	}

	const startedAt = existing?.startedAt ?? now;
	const isTerminal = status === "completed" || status === "failed";
	const finishedAt = isTerminal ? (existing?.finishedAt ?? now) : existing?.finishedAt;
	const durationMs = finishedAt !== undefined ? Math.max(0, finishedAt - startedAt) : undefined;
	const subagentSessionId =
		extractFirstSessionId(content) ?? existing?.subagentSessionId ?? extractSessionIdFromJson(rawOutput);
	const category = classifyAntigravityToolCall({ rawName, kind, content });
	const toolName = resolveCanonicalToolName(rawName, kind);

	return {
		toolCallId: existing?.toolCallId ?? frame.toolCallId,
		innerToolCallId: existing?.innerToolCallId ?? frame.innerToolCallId,
		...((frame.wireChildSessionId ?? existing?.wireChildSessionId)
			? { wireChildSessionId: frame.wireChildSessionId ?? existing?.wireChildSessionId }
			: {}),
		category,
		toolName,
		...(rawName ? { rawName } : {}),
		...(kind ? { kind } : {}),
		...(title ? { title } : {}),
		status,
		...(rawInput !== undefined ? { rawInput } : {}),
		...(rawOutput !== undefined ? { rawOutput } : {}),
		content,
		locations,
		...(meta ? { meta } : {}),
		...(extra ? { extra } : {}),
		startedAt,
		updatedAt: now,
		...(finishedAt !== undefined ? { finishedAt } : {}),
		...(durationMs !== undefined ? { durationMs } : {}),
		translatedToPi: existing?.translatedToPi ?? false,
		...(subagentSessionId ? { subagentSessionId } : {}),
	};
}

/** Extract child session IDs embedded in normalized `session` content blocks. */
export function extractNormalizedSessionIds(content: readonly AcpToolCallContentBlock[]): string[] {
	const ids: string[] = [];
	for (const item of content) {
		if (item.type === "session" && item.sessionId) ids.push(item.sessionId);
	}
	return ids;
}

function mergeJsonObject(prev: JsonObject | undefined, next: JsonObject | undefined): JsonObject | undefined {
	if (!next) return prev;
	if (!prev) return next;
	const merged = mergeJsonValueLossless(prev, next);
	return isJsonObject(merged) ? merged : prev;
}

function sameLocationPath(left: string, right: string): boolean {
	const a = normalizeAcpPath(left).replaceAll("\\", "/");
	const b = normalizeAcpPath(right).replaceAll("\\", "/");
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function mergeLocations(
	prev: readonly AcpToolCallLocation[],
	next: readonly AcpToolCallLocation[] | undefined,
): AcpToolCallLocation[] {
	if (!next || next.length === 0) return [...prev];
	return next.map((loc) => {
		if (loc.line != null) return loc;
		const previousMatch = prev.find((old) => sameLocationPath(old.path, loc.path) && old.line != null);
		return previousMatch ? { path: loc.path, line: previousMatch.line } : loc;
	});
}

function mergeContentBlocks(
	prev: readonly AcpToolCallContentBlock[],
	next: readonly AcpToolCallContentBlock[] | undefined,
): AcpToolCallContentBlock[] {
	if (!next || next.length === 0) return [...prev];
	const nextTerminals = new Set<string>();
	const nextSessions = new Set<string>();
	const nextDiffPaths: string[] = [];
	let nextHasBodyContent = false;
	for (const block of next) {
		if (block.type === "terminal") nextTerminals.add(block.terminalId);
		else if (block.type === "session" && block.sessionId) nextSessions.add(block.sessionId);
		else if (block.type === "diff") nextDiffPaths.push(block.path);
		else if (block.type === "content" || block.type === "unknown") nextHasBodyContent = true;
	}
	const preserved: AcpToolCallContentBlock[] = [];
	for (const block of prev) {
		if (block.type === "terminal" && !nextTerminals.has(block.terminalId)) preserved.push(block);
		else if (block.type === "session" && block.sessionId && !nextSessions.has(block.sessionId)) preserved.push(block);
		else if (block.type === "diff" && !nextDiffPaths.some((p) => sameLocationPath(p, block.path))) {
			preserved.push(block);
		} else if (!nextHasBodyContent && (block.type === "content" || block.type === "unknown")) {
			preserved.push(block);
		}
	}
	return [...preserved, ...next];
}

function extractFirstSessionId(content: readonly AcpToolCallContentBlock[]): string | undefined {
	for (const item of content) {
		if (item.type === "session" && item.sessionId) return item.sessionId;
	}
	return undefined;
}

function extractSessionIdFromJson(rawOutput: JsonValue | undefined): string | undefined {
	if (!isJsonObject(rawOutput)) return undefined;
	for (const key of ["sessionId", "conversationId", "subagentSessionId"] as const) {
		const val = rawOutput[key];
		if (typeof val === "string" && val.trim()) return val.trim();
	}
	return undefined;
}

function parseChunkPayload(raw: unknown): AcpChunkPayload | undefined {
	if (!isJsonObject(raw) || typeof raw.type !== "string") return undefined;
	if (raw.type === "text" && typeof raw.text === "string") {
		return { kind: "text", text: raw.text };
	}
	if (raw.type === "image" && typeof raw.data === "string" && typeof raw.mimeType === "string") {
		return { kind: "image", data: raw.data, mimeType: raw.mimeType };
	}
	const normalized = toJsonValue(raw);
	return isJsonObject(normalized) ? { kind: "other", raw: normalized } : undefined;
}

function parseToolCallStatus(value: unknown): AcpToolCallStatus | undefined {
	switch (value) {
		case "pending":
		case "in_progress":
		case "completed":
		case "failed":
			return value;
		default:
			return undefined;
	}
}

function parseToolCallLocations(raw: unknown[]): AcpToolCallLocation[] {
	const result: AcpToolCallLocation[] = [];
	for (const item of raw) {
		if (!isJsonObject(item) || typeof item.path !== "string" || !item.path) continue;
		const path = normalizeAcpPath(item.path);
		const line =
			typeof item.line === "number" && Number.isFinite(item.line)
				? item.line
				: item.line === null
					? null
					: undefined;
		result.push(line !== undefined ? { path, line } : { path });
	}
	return result;
}

function parseToolCallContentBlocks(raw: unknown[]): AcpToolCallContentBlock[] {
	const blocks: AcpToolCallContentBlock[] = [];
	for (const item of raw) {
		if (!isJsonObject(item) || typeof item.type !== "string") continue;
		if (item.type === "diff" && typeof item.path === "string" && typeof item.newText === "string") {
			blocks.push({
				type: "diff",
				path: normalizeAcpPath(item.path),
				...(item.oldText === null || typeof item.oldText === "string" ? { oldText: item.oldText } : {}),
				newText: item.newText,
			});
			continue;
		}
		if (item.type === "terminal" && typeof item.terminalId === "string" && item.terminalId) {
			blocks.push({ type: "terminal", terminalId: item.terminalId });
			continue;
		}
		if (item.type === "session") {
			blocks.push({
				type: "session",
				...(typeof item.sessionId === "string" && item.sessionId ? { sessionId: item.sessionId } : {}),
				...(typeof item.title === "string" && item.title ? { title: item.title } : {}),
			});
			continue;
		}
		if (item.type === "content" && isJsonObject(item.content) && typeof item.content.type === "string") {
			if (item.content.type === "text" && typeof item.content.text === "string") {
				blocks.push({ type: "content", content: { type: "text", text: item.content.text } });
			} else if (
				item.content.type === "image" &&
				typeof item.content.data === "string" &&
				typeof item.content.mimeType === "string"
			) {
				blocks.push({
					type: "content",
					content: { type: "image", data: item.content.data, mimeType: item.content.mimeType },
				});
			} else {
				const normalized = toJsonValue(item.content);
				if (isJsonObject(normalized)) {
					blocks.push({
						type: "content",
						content: normalized as { type: string; [key: string]: JsonValue | undefined },
					});
				}
			}
			continue;
		}
		const normalized = toJsonValue(item);
		if (isJsonObject(normalized)) {
			blocks.push({ type: "unknown", rawType: item.type, raw: normalized });
		}
	}
	return blocks;
}

function parsePlanEntries(raw: unknown): AcpPlanEntry[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const entries: AcpPlanEntry[] = [];
	for (const item of raw) {
		if (!isJsonObject(item) || typeof item.content !== "string") continue;
		const priority =
			item.priority === "high" || item.priority === "medium" || item.priority === "low" ? item.priority : "medium";
		const status =
			item.status === "pending" ||
			item.status === "in_progress" ||
			item.status === "completed" ||
			item.status === "cancelled"
				? item.status
				: "pending";
		entries.push({ content: item.content, priority, status });
	}
	return entries;
}
