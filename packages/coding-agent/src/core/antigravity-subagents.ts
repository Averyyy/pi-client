// Tracks agy's ACP subagent sessions as a multi-level tree, coalesces deltas, and preserves lossless inner tool state.
import type { JsonObject } from "@earendil-works/pi-ai";
import {
	type AcpToolCallFrame,
	type AntigravityNormalizedCall,
	extractNormalizedSessionIds,
	isJsonObject,
	mergeToolCallFrame,
	parseToolCallFrame,
} from "./antigravity-acp-protocol.ts";

export type AntigravitySubagentStatus = "running" | "completed" | "failed" | "cancelled";

export type AntigravitySubagentEntry =
	| { kind: "thought"; text: string }
	| { kind: "text"; text: string }
	| {
			kind: "tool";
			id: string;
			title: string;
			status: "running" | "completed" | "failed";
			summary?: string;
			normalized?: AntigravityNormalizedCall;
	  };

export interface AntigravitySubagentSnapshot {
	sessionId: string;
	parentSessionId: string;
	parentToolCallId?: string;
	title: string;
	description?: string;
	role?: string;
	typeName?: string;
	model?: string;
	prompt?: string;
	status: AntigravitySubagentStatus;
	startedAt: number;
	updatedAt: number;
	finishedAt?: number;
	durationMs?: number;
	activeTool?: string;
	toolCount: number;
	entries: AntigravitySubagentEntry[];
	toolCalls?: Record<string, AntigravityNormalizedCall>;
	finalText?: string;
	error?: string;
}

export type AntigravitySubagentEvent =
	| {
			kind: "upsert";
			sessionId: string;
			replacesSessionId?: string;
			parentSessionId: string;
			parentToolCallId?: string;
			title: string;
			description?: string;
			role?: string;
			typeName?: string;
			model?: string;
			prompt?: string;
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
			normalized?: AntigravityNormalizedCall;
			timestamp: number;
	  };

export interface AntigravitySubagentTreeNode {
	snapshot: AntigravitySubagentSnapshot;
	depth: number;
	children: AntigravitySubagentTreeNode[];
}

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

/** Build a cycle-safe hierarchical tree from flat `AntigravitySubagentSnapshot` records. */
export function buildAntigravitySubagentTree(
	snapshots: readonly AntigravitySubagentSnapshot[],
): AntigravitySubagentTreeNode[] {
	const byId = new Map<string, AntigravitySubagentSnapshot>();
	for (const snapshot of snapshots) byId.set(snapshot.sessionId, snapshot);

	const childrenByParent = new Map<string, AntigravitySubagentSnapshot[]>();
	const roots: AntigravitySubagentSnapshot[] = [];
	for (const snapshot of snapshots) {
		const hasKnownParent = snapshot.parentSessionId !== snapshot.sessionId && byId.has(snapshot.parentSessionId);
		if (hasKnownParent) {
			const list = childrenByParent.get(snapshot.parentSessionId);
			if (list) list.push(snapshot);
			else childrenByParent.set(snapshot.parentSessionId, [snapshot]);
		} else {
			roots.push(snapshot);
		}
	}

	const visited = new Set<string>();
	const buildNode = (snapshot: AntigravitySubagentSnapshot, depth: number): AntigravitySubagentTreeNode => {
		visited.add(snapshot.sessionId);
		const rawChildren = childrenByParent.get(snapshot.sessionId) ?? [];
		const children: AntigravitySubagentTreeNode[] = [];
		for (const child of rawChildren) {
			if (!visited.has(child.sessionId)) {
				children.push(buildNode(child, depth + 1));
			}
		}
		return { snapshot, depth, children };
	};

	const tree: AntigravitySubagentTreeNode[] = [];
	for (const root of roots) {
		if (!visited.has(root.sessionId)) {
			tree.push(buildNode(root, 0));
		}
	}
	// Surface any disconnected cycle members deterministically instead of dropping them.
	for (const snapshot of snapshots) {
		if (!visited.has(snapshot.sessionId)) {
			tree.push(buildNode(snapshot, 0));
		}
	}
	return tree;
}

/** Apply one incremental subagent event into a snapshot map while keeping memory bounded. */
export function applyAntigravitySubagentEvent(
	map: Map<string, AntigravitySubagentSnapshot>,
	event: AntigravitySubagentEvent,
): void {
	switch (event.kind) {
		case "upsert": {
			let replaced: AntigravitySubagentSnapshot | undefined;
			if (event.replacesSessionId && event.replacesSessionId !== event.sessionId) {
				replaced = map.get(event.replacesSessionId);
				if (replaced) map.delete(event.replacesSessionId);
			}
			const existing = map.get(event.sessionId) ?? replaced;
			if (existing) {
				if (replaced && !map.has(event.sessionId)) {
					existing.sessionId = event.sessionId;
					map.set(event.sessionId, existing);
				}
				if (event.parentSessionId) existing.parentSessionId = event.parentSessionId;
				if (event.parentToolCallId) existing.parentToolCallId = event.parentToolCallId;
				if (event.title) existing.title = event.title;
				if (event.description !== undefined) existing.description = event.description;
				if (event.role !== undefined) existing.role = event.role;
				if (event.typeName !== undefined) existing.typeName = event.typeName;
				if (event.model !== undefined) existing.model = event.model;
				if (event.prompt !== undefined) existing.prompt = event.prompt;
				existing.status = event.status;
				existing.updatedAt = event.timestamp;
				if (event.status !== "running") {
					existing.finishedAt ??= event.timestamp;
					existing.durationMs = Math.max(0, existing.finishedAt - existing.startedAt);
					existing.activeTool = undefined;
				} else {
					existing.finishedAt = undefined;
					existing.durationMs = undefined;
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
				...(event.role !== undefined ? { role: event.role } : {}),
				...(event.typeName !== undefined ? { typeName: event.typeName } : {}),
				...(event.model !== undefined ? { model: event.model } : {}),
				...(event.prompt !== undefined ? { prompt: event.prompt } : {}),
				status: event.status,
				startedAt: event.timestamp,
				updatedAt: event.timestamp,
				...(event.status !== "running" ? { finishedAt: event.timestamp, durationMs: 0 } : {}),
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
			trimSubagentEntries(snapshot);
			return;
		}
		case "tool": {
			const snapshot = map.get(event.sessionId);
			if (!snapshot) return;
			snapshot.updatedAt = event.timestamp;
			if (event.normalized) {
				snapshot.toolCalls ??= {};
				snapshot.toolCalls[event.id] = event.normalized;
			}
			const existingTool = snapshot.entries.find(
				(entry): entry is Extract<AntigravitySubagentEntry, { kind: "tool" }> =>
					entry.kind === "tool" && entry.id === event.id,
			);
			if (existingTool) {
				if (event.title) existingTool.title = event.title;
				existingTool.status = event.status;
				if (event.summary !== undefined) existingTool.summary = event.summary;
				if (event.normalized !== undefined) existingTool.normalized = event.normalized;
			} else {
				snapshot.toolCount++;
				snapshot.entries.push({
					kind: "tool",
					id: event.id,
					title: event.title || "Tool",
					status: event.status,
					...(event.summary !== undefined ? { summary: event.summary } : {}),
					...(event.normalized !== undefined ? { normalized: event.normalized } : {}),
				});
				trimSubagentEntries(snapshot);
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

function trimSubagentEntries(snapshot: AntigravitySubagentSnapshot): void {
	const entries = snapshot.entries;
	while (entries.length > MAX_SUBAGENT_ENTRIES) {
		const removed = entries.shift();
		if (removed?.kind === "tool" && snapshot.toolCalls) {
			delete snapshot.toolCalls[removed.id];
		}
	}
	let totalChars = 0;
	for (const entry of entries) {
		if (entry.kind === "tool") totalChars += entry.title.length + (entry.summary?.length ?? 0);
		else totalChars += entry.text.length;
	}
	while (totalChars > MAX_SUBAGENT_TEXT_CHARS && entries.length > 1) {
		const removed = entries.shift()!;
		if (removed.kind === "tool") {
			totalChars -= removed.title.length + (removed.summary?.length ?? 0);
			if (snapshot.toolCalls) delete snapshot.toolCalls[removed.id];
		} else {
			totalChars -= removed.text.length;
		}
	}
	if (totalChars > MAX_SUBAGENT_TEXT_CHARS && entries.length === 1) {
		const only = entries[0];
		if (only.kind !== "tool" && only.text.length > MAX_SUBAGENT_TEXT_CHARS) {
			only.text = `...[truncated]\n${only.text.slice(-MAX_SUBAGENT_TEXT_CHARS)}`;
		}
	}
}

/** Collects `subagent_update`, `invoke_subagent`, `<childId>:<callId>` tool frames, and child-session `session/update` notifications. */
export class AntigravitySubagentTracker {
	private readonly rootSessionId: string;
	private readonly onEvent: (event: AntigravitySubagentEvent) => void;
	private readonly coalesceMs: number;
	private readonly snapshots = new Map<string, AntigravitySubagentSnapshot>();
	private readonly provisionalIds = new Set<string>();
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

	/** Return all currently known child/grandchild session IDs for wire prefix splitting. */
	getKnownSessionIds(): Set<string> {
		return new Set(this.snapshots.keys());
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
		const provisional = this.provisionalIds.has(parentToolCallId) ? this.snapshots.get(parentToolCallId) : undefined;
		const existing = this.snapshots.get(childSessionId);
		if (
			existing?.parentToolCallId === parentToolCallId &&
			!provisional &&
			(!fallbackTitle || existing.title !== "Subagent")
		) {
			return;
		}
		if (provisional) this.provisionalIds.delete(parentToolCallId);
		const title =
			existing?.title && existing.title !== "Subagent"
				? existing.title
				: provisional?.title && provisional.title !== "Subagent"
					? provisional.title
					: fallbackTitle || "Subagent";
		this.emitImmediate({
			kind: "upsert",
			sessionId: childSessionId,
			...(provisional ? { replacesSessionId: parentToolCallId } : {}),
			parentSessionId: existing?.parentSessionId ?? provisional?.parentSessionId ?? parentSessionId,
			parentToolCallId,
			title,
			...((existing?.description ?? provisional?.description)
				? { description: existing?.description ?? provisional?.description }
				: {}),
			...((existing?.role ?? provisional?.role) ? { role: existing?.role ?? provisional?.role } : {}),
			...((existing?.typeName ?? provisional?.typeName)
				? { typeName: existing?.typeName ?? provisional?.typeName }
				: {}),
			...((existing?.model ?? provisional?.model) ? { model: existing?.model ?? provisional?.model } : {}),
			...((existing?.prompt ?? provisional?.prompt) ? { prompt: existing?.prompt ?? provisional?.prompt } : {}),
			status: existing?.status ?? provisional?.status ?? "running",
			timestamp: Date.now(),
		});
	}

	/** Register or enrich a subagent node from a normalized `invoke_subagent` tool call. */
	registerInvokeToolCall(parentSessionId: string, call: AntigravityNormalizedCall): void {
		const rawInput = isJsonObject(call.rawInput) ? call.rawInput : undefined;
		const role = firstNonEmptyString(rawInput?.Role, rawInput?.role);
		const typeName = firstNonEmptyString(rawInput?.TypeName, rawInput?.typeName, rawInput?.type);
		const model = firstNonEmptyString(rawInput?.Model, rawInput?.model);
		const prompt = firstNonEmptyString(rawInput?.Prompt, rawInput?.prompt);
		const targetSessionId = call.subagentSessionId;

		if (targetSessionId && targetSessionId !== this.rootSessionId) {
			const provisional = this.provisionalIds.has(call.toolCallId) ? this.snapshots.get(call.toolCallId) : undefined;
			if (provisional) this.provisionalIds.delete(call.toolCallId);
			const existing = this.snapshots.get(targetSessionId);
			const title =
				firstNonEmptyString(
					role,
					existing?.title !== "Subagent" ? existing?.title : undefined,
					call.title,
					typeName,
				) ?? "Subagent";
			const nextStatus =
				existing?.status && existing.status !== "running"
					? existing.status
					: call.status === "failed"
						? "failed"
						: "running";
			this.emitImmediate({
				kind: "upsert",
				sessionId: targetSessionId,
				...(provisional ? { replacesSessionId: call.toolCallId } : {}),
				parentSessionId: existing?.parentSessionId ?? parentSessionId,
				parentToolCallId: call.toolCallId,
				title,
				...(role !== undefined ? { role } : {}),
				...(typeName !== undefined ? { typeName } : {}),
				...(model !== undefined ? { model } : {}),
				...(prompt !== undefined ? { prompt } : {}),
				status: nextStatus,
				timestamp: call.updatedAt,
			});
			return;
		}

		// Provisional entry keyed by toolCallId until agy emits a real child sessionId.
		const existing = this.snapshots.get(call.toolCallId);
		this.provisionalIds.add(call.toolCallId);
		const title =
			firstNonEmptyString(
				role,
				existing?.title !== "Subagent" ? existing?.title : undefined,
				typeName,
				call.title,
			) ?? "Subagent";
		const status: AntigravitySubagentStatus =
			existing?.status && existing.status !== "running"
				? existing.status
				: call.status === "failed"
					? "failed"
					: "running";
		this.emitImmediate({
			kind: "upsert",
			sessionId: call.toolCallId,
			parentSessionId,
			parentToolCallId: call.toolCallId,
			title,
			...(role !== undefined ? { role } : {}),
			...(typeName !== undefined ? { typeName } : {}),
			...(model !== undefined ? { model } : {}),
			...(prompt !== undefined ? { prompt } : {}),
			status,
			timestamp: call.updatedAt,
		});
	}

	/** Apply one `<childSessionId>:<innerToolCallId>` frame routed over the parent ACP stream by agy. */
	applyChildToolFrame(childSessionId: string, frame: AcpToolCallFrame): void {
		if (!childSessionId || childSessionId === this.rootSessionId) return;
		if (!this.snapshots.has(childSessionId)) {
			// If exactly one unlinked provisional invoke_subagent exists, adopt it cleanly.
			const soleProvisional = this.provisionalIds.size === 1 ? [...this.provisionalIds][0] : undefined;
			const provisional = soleProvisional ? this.snapshots.get(soleProvisional) : undefined;
			if (provisional && soleProvisional) {
				this.provisionalIds.delete(soleProvisional);
				this.emitImmediate({
					kind: "upsert",
					sessionId: childSessionId,
					replacesSessionId: soleProvisional,
					parentSessionId: provisional.parentSessionId,
					...(provisional.parentToolCallId ? { parentToolCallId: provisional.parentToolCallId } : {}),
					title: provisional.title,
					...(provisional.role ? { role: provisional.role } : {}),
					...(provisional.typeName ? { typeName: provisional.typeName } : {}),
					...(provisional.model ? { model: provisional.model } : {}),
					...(provisional.prompt ? { prompt: provisional.prompt } : {}),
					status: "running",
					timestamp: Date.now(),
				});
			} else {
				this.emitImmediate({
					kind: "upsert",
					sessionId: childSessionId,
					parentSessionId: this.rootSessionId,
					title: `Subagent ${childSessionId.slice(0, 8)}`,
					status: "running",
					timestamp: Date.now(),
				});
			}
		}

		const snapshot = this.snapshots.get(childSessionId);
		const innerFrame: AcpToolCallFrame = {
			...frame,
			toolCallId: frame.innerToolCallId,
			wireChildSessionId: childSessionId,
		};
		const prevCall = snapshot?.toolCalls?.[innerFrame.toolCallId];
		const now = Date.now();
		const merged = mergeToolCallFrame(prevCall, innerFrame, now);
		for (const grandChildId of extractNormalizedSessionIds(merged.content)) {
			this.linkToolCall(merged.toolCallId, grandChildId, merged.title ?? merged.toolName, childSessionId);
		}
		const toolStatus =
			merged.status === "completed" ? "completed" : merged.status === "failed" ? "failed" : "running";
		const summary = extractToolSummaryFromCall(merged);
		this.emitImmediate({
			kind: "tool",
			sessionId: childSessionId,
			id: merged.toolCallId,
			title: merged.title ?? merged.toolName,
			status: toolStatus,
			...(summary !== undefined ? { summary } : {}),
			normalized: merged,
			timestamp: now,
		});
	}

	/** Process one `session/update` notification on either the root session or a registered child session. */
	applyUpdate(sessionId: string, update: JsonObject): boolean {
		const updateType = update.sessionUpdate;
		if (updateType === "subagent_update") {
			const childId = firstNonEmptyString(update.subagentSessionId, update.sessionId);
			if (!childId || childId === this.rootSessionId) return false;
			const existing = this.snapshots.get(childId);
			const parentSessionId = firstNonEmptyString(update.parentSessionId) ?? existing?.parentSessionId ?? sessionId;
			const parentToolCallId = firstNonEmptyString(update.parentToolCallId) ?? existing?.parentToolCallId;
			const role = firstNonEmptyString(update.role, existing?.role);
			const typeName = firstNonEmptyString(update.typeName, existing?.typeName);
			const model = firstNonEmptyString(update.model, existing?.model);
			const prompt = firstNonEmptyString(update.prompt, existing?.prompt);
			const title = firstNonEmptyString(update.title, update.role, update.name, existing?.title) ?? "Subagent";
			const description = typeof update.description === "string" ? update.description : existing?.description;
			const status = parseSubagentStatus(update.state ?? update.status, existing?.status ?? "running");
			const error = typeof update.error === "string" ? update.error : undefined;
			const finalText = firstNonEmptyString(update.finalText, update.summary);
			this.provisionalIds.delete(childId);
			this.emitImmediate({
				kind: "upsert",
				sessionId: childId,
				parentSessionId,
				...(parentToolCallId ? { parentToolCallId } : {}),
				title,
				...(description !== undefined ? { description } : {}),
				...(role !== undefined ? { role } : {}),
				...(typeName !== undefined ? { typeName } : {}),
				...(model !== undefined ? { model } : {}),
				...(prompt !== undefined ? { prompt } : {}),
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
			const frame = parseToolCallFrame(update, this.getKnownSessionIds());
			if (!frame) return true;
			if (frame.wireChildSessionId && frame.wireChildSessionId !== sessionId) {
				this.linkToolCall(frame.innerToolCallId, frame.wireChildSessionId, frame.title ?? frame.name, sessionId);
				this.applyChildToolFrame(frame.wireChildSessionId, frame);
				return true;
			}
			const snapshot = this.snapshots.get(sessionId);
			const prevCall = snapshot?.toolCalls?.[frame.innerToolCallId];
			const now = Date.now();
			const merged = mergeToolCallFrame(prevCall, frame, now);
			for (const grandChildId of extractNormalizedSessionIds(merged.content)) {
				this.linkToolCall(merged.toolCallId, grandChildId, merged.title ?? merged.toolName, sessionId);
			}
			const status = merged.status === "completed" ? "completed" : merged.status === "failed" ? "failed" : "running";
			const summary = extractToolSummaryFromCall(merged);
			this.emitImmediate({
				kind: "tool",
				sessionId,
				id: merged.toolCallId,
				title: merged.title ?? merged.toolName,
				status,
				...(summary !== undefined ? { summary } : {}),
				normalized: merged,
				timestamp: now,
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
				...(snapshot.role !== undefined ? { role: snapshot.role } : {}),
				...(snapshot.typeName !== undefined ? { typeName: snapshot.typeName } : {}),
				...(snapshot.model !== undefined ? { model: snapshot.model } : {}),
				...(snapshot.prompt !== undefined ? { prompt: snapshot.prompt } : {}),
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

function extractToolSummaryFromCall(call: AntigravityNormalizedCall): string | undefined {
	for (const block of call.content) {
		if (block.type === "diff") {
			return clipSummary(`Changed ${block.path}`);
		}
		if (block.type === "content" && block.content.type === "text" && typeof block.content.text === "string") {
			const trimmed = block.content.text.trim();
			if (trimmed) return clipSummary(trimmed);
		}
	}
	if (call.rawOutput !== undefined) {
		const raw = typeof call.rawOutput === "string" ? call.rawOutput : JSON.stringify(call.rawOutput);
		if (raw) return clipSummary(raw);
	}
	return undefined;
}

function clipSummary(text: string): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	return singleLine.length > MAX_TOOL_SUMMARY_CHARS ? `${singleLine.slice(0, MAX_TOOL_SUMMARY_CHARS)}...` : singleLine;
}
