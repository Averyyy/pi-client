// Tracks agy's ACP subagent sessions, coalesces text deltas, and applies bounded snapshots.
import type { JsonObject } from "@earendil-works/pi-ai";

export type AntigravitySubagentStatus = "running" | "completed" | "failed" | "cancelled";

export type AntigravitySubagentEntry =
	| { kind: "thought"; text: string }
	| { kind: "text"; text: string }
	| { kind: "tool"; id: string; title: string; status: "running" | "completed" | "failed"; summary?: string };

export interface AntigravitySubagentSnapshot {
	sessionId: string;
	parentSessionId: string;
	parentToolCallId?: string;
	title: string;
	description?: string;
	status: AntigravitySubagentStatus;
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
	activeTool?: string;
	toolCount: number;
	entries: AntigravitySubagentEntry[];
	finalText?: string;
	error?: string;
}

export type AntigravitySubagentEvent =
	| {
			kind: "upsert";
			sessionId: string;
			parentSessionId: string;
			parentToolCallId?: string;
			title: string;
			description?: string;
			status: AntigravitySubagentStatus;
			timestamp: number;
			finalText?: string;
			error?: string;
	  }
	| {
			kind: "append";
			sessionId: string;
			entryKind: "thought" | "text";
			delta: string;
			timestamp: number;
	  }
	| {
			kind: "tool";
			sessionId: string;
			id: string;
			title?: string;
			status: "running" | "completed" | "failed";
			summary?: string;
			timestamp: number;
	  };

const DEFAULT_COALESCE_MS = 50;
const MAX_SUBAGENT_ENTRIES = 200;
const MAX_SUBAGENT_TEXT_CHARS = 64 * 1024;
const MAX_TOOL_SUMMARY_CHARS = 400;

interface PendingAppend {
	sessionId: string;
	entryKind: "thought" | "text";
	delta: string;
	timestamp: number;
}

/** Apply one incremental subagent event into a snapshot map while keeping memory bounded. */
export function applyAntigravitySubagentEvent(
	map: Map<string, AntigravitySubagentSnapshot>,
	event: AntigravitySubagentEvent,
): void {
	switch (event.kind) {
		case "upsert": {
			const existing = map.get(event.sessionId);
			if (existing) {
				if (event.parentSessionId) existing.parentSessionId = event.parentSessionId;
				if (event.parentToolCallId) existing.parentToolCallId = event.parentToolCallId;
				if (event.title) existing.title = event.title;
				if (event.description !== undefined) existing.description = event.description;
				existing.status = event.status;
				existing.updatedAt = event.timestamp;
				if (event.status !== "running") {
					existing.finishedAt ??= event.timestamp;
					existing.activeTool = undefined;
				} else {
					existing.finishedAt = undefined;
				}
				if (event.error !== undefined) existing.error = event.error;
				if (event.finalText !== undefined) existing.finalText = event.finalText;
				else if (event.status === "completed" && !existing.finalText) {
					existing.finalText = lastTextEntry(existing.entries);
				}
				return;
			}
			map.set(event.sessionId, {
				sessionId: event.sessionId,
				parentSessionId: event.parentSessionId,
				...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
				title: event.title || "Subagent",
				...(event.description !== undefined ? { description: event.description } : {}),
				status: event.status,
				startedAt: event.timestamp,
				updatedAt: event.timestamp,
				...(event.status !== "running" ? { finishedAt: event.timestamp } : {}),
				toolCount: 0,
				entries: [],
				...(event.finalText !== undefined ? { finalText: event.finalText } : {}),
				...(event.error !== undefined ? { error: event.error } : {}),
			});
			return;
		}
		case "append": {
			const snapshot = map.get(event.sessionId);
			if (!snapshot || !event.delta) return;
			snapshot.updatedAt = event.timestamp;
			const last = snapshot.entries.at(-1);
			if (last && last.kind === event.entryKind) {
				last.text += event.delta;
			} else {
				snapshot.entries.push({ kind: event.entryKind, text: event.delta });
			}
			if (event.entryKind === "text") {
				const lastText = snapshot.entries.at(-1);
				if (lastText?.kind === "text") snapshot.finalText = lastText.text;
			}
			trimSubagentEntries(snapshot.entries);
			return;
		}
		case "tool": {
			const snapshot = map.get(event.sessionId);
			if (!snapshot) return;
			snapshot.updatedAt = event.timestamp;
			const existingTool = snapshot.entries.find(
				(entry): entry is Extract<AntigravitySubagentEntry, { kind: "tool" }> =>
					entry.kind === "tool" && entry.id === event.id,
			);
			if (existingTool) {
				if (event.title) existingTool.title = event.title;
				existingTool.status = event.status;
				if (event.summary !== undefined) existingTool.summary = event.summary;
			} else {
				snapshot.toolCount++;
				snapshot.entries.push({
					kind: "tool",
					id: event.id,
					title: event.title || "Tool",
					status: event.status,
					...(event.summary !== undefined ? { summary: event.summary } : {}),
				});
				trimSubagentEntries(snapshot.entries);
			}
			snapshot.activeTool = snapshot.entries.findLast(
				(entry): entry is Extract<AntigravitySubagentEntry, { kind: "tool" }> =>
					entry.kind === "tool" && entry.status === "running",
			)?.title;
			return;
		}
	}
}

function lastTextEntry(entries: readonly AntigravitySubagentEntry[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.kind === "text" && entry.text.trim()) return entry.text;
	}
	return undefined;
}

function trimSubagentEntries(entries: AntigravitySubagentEntry[]): void {
	while (entries.length > MAX_SUBAGENT_ENTRIES) {
		entries.shift();
	}
	let totalChars = 0;
	for (const entry of entries) {
		if (entry.kind === "tool") totalChars += entry.title.length + (entry.summary?.length ?? 0);
		else totalChars += entry.text.length;
	}
	while (totalChars > MAX_SUBAGENT_TEXT_CHARS && entries.length > 1) {
		const removed = entries.shift()!;
		if (removed.kind === "tool") totalChars -= removed.title.length + (removed.summary?.length ?? 0);
		else totalChars -= removed.text.length;
	}
	if (totalChars > MAX_SUBAGENT_TEXT_CHARS && entries.length === 1) {
		const only = entries[0];
		if (only.kind !== "tool" && only.text.length > MAX_SUBAGENT_TEXT_CHARS) {
			only.text = `...[truncated]\n${only.text.slice(-MAX_SUBAGENT_TEXT_CHARS)}`;
		}
	}
}

/** Collects `subagent_update` and child-session `session/update` notifications from agy. */
export class AntigravitySubagentTracker {
	private readonly rootSessionId: string;
	private readonly onEvent: (event: AntigravitySubagentEvent) => void;
	private readonly coalesceMs: number;
	private readonly snapshots = new Map<string, AntigravitySubagentSnapshot>();
	private pendingAppend: PendingAppend | undefined;
	private coalesceTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(
		rootSessionId: string,
		onEvent: (event: AntigravitySubagentEvent) => void,
		coalesceMs = DEFAULT_COALESCE_MS,
	) {
		this.rootSessionId = rootSessionId;
		this.onEvent = onEvent;
		this.coalesceMs = coalesceMs;
	}

	hasSession(sessionId: string): boolean {
		return sessionId !== this.rootSessionId && this.snapshots.has(sessionId);
	}

	get(sessionId: string): AntigravitySubagentSnapshot | undefined {
		return this.snapshots.get(sessionId);
	}

	getAll(): AntigravitySubagentSnapshot[] {
		return [...this.snapshots.values()];
	}

	/** Link a parent `tool_call` content `{ type: "session", sessionId }` to its child subagent. */
	linkToolCall(
		parentToolCallId: string,
		childSessionId: string,
		fallbackTitle?: string,
		parentSessionId = this.rootSessionId,
	): void {
		if (!childSessionId || childSessionId === this.rootSessionId) return;
		const existing = this.snapshots.get(childSessionId);
		if (existing?.parentToolCallId === parentToolCallId && (!fallbackTitle || existing.title !== "Subagent")) {
			return;
		}
		this.emitImmediate({
			kind: "upsert",
			sessionId: childSessionId,
			parentSessionId: existing?.parentSessionId ?? parentSessionId,
			parentToolCallId,
			title: existing?.title && existing.title !== "Subagent" ? existing.title : fallbackTitle || "Subagent",
			...(existing?.description !== undefined ? { description: existing.description } : {}),
			status: existing?.status ?? "running",
			timestamp: Date.now(),
		});
	}

	/** Process one `session/update` notification on either the root session or a registered child session. */
	applyUpdate(sessionId: string, update: JsonObject): boolean {
		const updateType = update.sessionUpdate;
		if (updateType === "subagent_update") {
			const childId = firstNonEmptyString(update.subagentSessionId, update.sessionId);
			if (!childId || childId === this.rootSessionId) return false;
			const existing = this.snapshots.get(childId);
			const title = firstNonEmptyString(update.title, update.role, update.name, existing?.title) ?? "Subagent";
			const description = typeof update.description === "string" ? update.description : existing?.description;
			const status = parseSubagentStatus(update.state ?? update.status, existing?.status ?? "running");
			const error = typeof update.error === "string" ? update.error : undefined;
			const finalText = firstNonEmptyString(update.finalText, update.summary);
			this.emitImmediate({
				kind: "upsert",
				sessionId: childId,
				parentSessionId: sessionId,
				...(existing?.parentToolCallId ? { parentToolCallId: existing.parentToolCallId } : {}),
				title,
				...(description !== undefined ? { description } : {}),
				status,
				timestamp: Date.now(),
				...(finalText !== undefined ? { finalText } : {}),
				...(error !== undefined ? { error } : {}),
			});
			return true;
		}

		if (sessionId === this.rootSessionId || !this.snapshots.has(sessionId)) return false;

		if (updateType === "agent_message_chunk" || updateType === "agent_thought_chunk") {
			const content = update.content as { type?: unknown; text?: unknown } | undefined;
			if (content?.type !== "text" || typeof content.text !== "string" || !content.text) return true;
			const entryKind = updateType === "agent_thought_chunk" ? "thought" : "text";
			this.enqueueAppend(sessionId, entryKind, content.text);
			return true;
		}

		if (updateType === "tool_call" || updateType === "tool_call_update") {
			const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
			if (!toolCallId) return true;
			const title = firstNonEmptyString(update.title, update.name, update.kind);
			const status = update.status === "completed" ? "completed" : update.status === "failed" ? "failed" : "running";
			const summary = extractToolSummary(update);
			this.emitImmediate({
				kind: "tool",
				sessionId,
				id: toolCallId,
				...(title ? { title } : {}),
				status,
				...(summary !== undefined ? { summary } : {}),
				timestamp: Date.now(),
			});
			return true;
		}

		return true;
	}

	/** Flush any coalesced text delta immediately. */
	flush(): void {
		clearTimeout(this.coalesceTimer);
		this.coalesceTimer = undefined;
		if (!this.pendingAppend) return;
		const pending = this.pendingAppend;
		this.pendingAppend = undefined;
		const event: AntigravitySubagentEvent = {
			kind: "append",
			sessionId: pending.sessionId,
			entryKind: pending.entryKind,
			delta: pending.delta,
			timestamp: pending.timestamp,
		};
		applyAntigravitySubagentEvent(this.snapshots, event);
		this.onEvent(event);
	}

	/** Settle any subagents still running when the parent turn ends or is cancelled. */
	finish(status: "completed" | "cancelled" | "failed", error?: string): void {
		this.flush();
		const now = Date.now();
		for (const snapshot of this.snapshots.values()) {
			if (snapshot.status !== "running") continue;
			this.emitImmediate({
				kind: "upsert",
				sessionId: snapshot.sessionId,
				parentSessionId: snapshot.parentSessionId,
				...(snapshot.parentToolCallId ? { parentToolCallId: snapshot.parentToolCallId } : {}),
				title: snapshot.title,
				...(snapshot.description !== undefined ? { description: snapshot.description } : {}),
				status,
				timestamp: now,
				...(error !== undefined ? { error } : {}),
			});
		}
	}

	private enqueueAppend(sessionId: string, entryKind: "thought" | "text", delta: string): void {
		if (
			this.pendingAppend &&
			(this.pendingAppend.sessionId !== sessionId || this.pendingAppend.entryKind !== entryKind)
		) {
			this.flush();
		}
		if (this.pendingAppend) {
			this.pendingAppend.delta += delta;
			this.pendingAppend.timestamp = Date.now();
			return;
		}
		this.pendingAppend = { sessionId, entryKind, delta, timestamp: Date.now() };
		this.coalesceTimer = setTimeout(() => {
			this.coalesceTimer = undefined;
			this.flush();
		}, this.coalesceMs);
		this.coalesceTimer.unref();
	}

	private emitImmediate(event: AntigravitySubagentEvent): void {
		this.flush();
		applyAntigravitySubagentEvent(this.snapshots, event);
		this.onEvent(event);
	}
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
	for (const value of values) {
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

function parseSubagentStatus(value: unknown, fallback: AntigravitySubagentStatus): AntigravitySubagentStatus {
	if (typeof value !== "string") return fallback;
	switch (value.toLowerCase()) {
		case "running":
		case "in_progress":
		case "queued":
			return "running";
		case "completed":
		case "done":
		case "succeeded":
			return "completed";
		case "failed":
		case "error":
			return "failed";
		case "cancelled":
		case "canceled":
		case "aborted":
		case "stopped":
			return "cancelled";
		default:
			return fallback;
	}
}

function extractToolSummary(update: JsonObject): string | undefined {
	const content = update.content;
	if (Array.isArray(content)) {
		for (const item of content) {
			if (typeof item !== "object" || item === null) continue;
			const block = item as { type?: unknown; path?: unknown; content?: { type?: unknown; text?: unknown } };
			if (block.type === "diff" && typeof block.path === "string") {
				return clipSummary(`Changed ${block.path}`);
			}
			if (block.type === "content" && block.content?.type === "text" && typeof block.content.text === "string") {
				const trimmed = block.content.text.trim();
				if (trimmed) return clipSummary(trimmed);
			}
		}
	}
	if (update.rawOutput !== undefined) {
		const raw = typeof update.rawOutput === "string" ? update.rawOutput : JSON.stringify(update.rawOutput);
		if (raw) return clipSummary(raw);
	}
	return undefined;
}

function clipSummary(text: string): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	return singleLine.length > MAX_TOOL_SUMMARY_CHARS ? `${singleLine.slice(0, MAX_TOOL_SUMMARY_CHARS)}...` : singleLine;
}
