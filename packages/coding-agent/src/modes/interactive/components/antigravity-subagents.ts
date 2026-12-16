import { type Component, Container, getKeybindings, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import {
	type AntigravitySubagentEntry,
	type AntigravitySubagentSnapshot,
	type AntigravitySubagentStatus,
	type AntigravitySubagentTreeNode,
	buildAntigravitySubagentTree,
} from "../../../core/antigravity-subagents.ts";
import { formatToolDuration } from "../../../core/tools/render-utils.ts";
import { theme } from "../theme/theme.ts";
import { formatStructuredValue } from "./antigravity-tool-registry.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

const MAX_WIDGET_ROWS = 8;
const MAX_INSPECTOR_ROWS = 10;
const MAX_DETAIL_LINES = 18;

function statusBadge(status: AntigravitySubagentStatus): string {
	switch (status) {
		case "running":
			return theme.fg("accent", "[run]");
		case "completed":
			return theme.fg("success", "[ok]");
		case "failed":
			return theme.fg("error", "[err]");
		case "cancelled":
			return theme.fg("warning", "[cancel]");
	}
}

function formatElapsed(startedAt: number, finishedAt?: number): string {
	const ms = Math.max(0, (finishedAt ?? Date.now()) - startedAt);
	return formatToolDuration(ms);
}

function summarizeSubagent(subagent: AntigravitySubagentSnapshot): string {
	if (subagent.activeTool) return subagent.activeTool;
	if (subagent.toolCount > 0) {
		return `${subagent.toolCount} tool${subagent.toolCount === 1 ? "" : "s"}`;
	}
	if (subagent.error) return subagent.error.replace(/\s+/g, " ").trim();
	const preview =
		subagent.finalText ??
		subagent.entries.findLast(
			(entry): entry is Extract<AntigravitySubagentEntry, { kind: "text" }> =>
				entry.kind === "text" && entry.text.trim().length > 0,
		)?.text;
	if (preview) return preview.replace(/\s+/g, " ").trim();
	return subagent.status;
}

interface FlatTreeRow {
	node: AntigravitySubagentTreeNode;
	prefix: string;
	hasChildren: boolean;
}

function flattenTree(
	nodes: readonly AntigravitySubagentTreeNode[],
	collapsedIds?: ReadonlySet<string>,
	ancestorPrefix = "",
): FlatTreeRow[] {
	const rows: FlatTreeRow[] = [];
	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i]!;
		const isLast = i === nodes.length - 1;
		const connector = node.depth === 0 ? "" : isLast ? "└─ " : "├─ ";
		const prefix = `${ancestorPrefix}${connector}`;
		rows.push({ node, prefix, hasChildren: node.children.length > 0 });
		if (node.children.length > 0 && !collapsedIds?.has(node.snapshot.sessionId)) {
			const nextAncestor = node.depth === 0 ? "  " : `${ancestorPrefix}${isLast ? "   " : "│  "}`;
			rows.push(...flattenTree(node.children, collapsedIds, nextAncestor));
		}
	}
	return rows;
}

/** Compact live tree strip rendered above the editor showing Antigravity subagent hierarchy & elapsed durations. */
export class AntigravitySubagentWidget implements Component {
	private subagents: readonly AntigravitySubagentSnapshot[] = [];
	private cachedWidth?: number;
	private cachedLines?: string[];
	private tickTimer?: ReturnType<typeof setInterval>;
	private readonly onTick?: () => void;

	constructor(onTick?: () => void) {
		this.onTick = onTick;
	}

	update(subagents: readonly AntigravitySubagentSnapshot[]): void {
		this.subagents = subagents;
		const hasRunning = subagents.some((entry) => entry.status === "running");
		if (hasRunning && !this.tickTimer) {
			this.tickTimer = setInterval(() => {
				this.invalidate();
				this.onTick?.();
			}, 1000);
			this.tickTimer.unref();
		} else if (!hasRunning) {
			this.stopTimer();
		}
		this.invalidate();
	}

	hasEntries(): boolean {
		return this.subagents.length > 0;
	}

	dispose(): void {
		this.stopTimer();
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	private stopTimer(): void {
		if (this.tickTimer) {
			clearInterval(this.tickTimer);
			this.tickTimer = undefined;
		}
	}

	render(width: number): string[] {
		if (this.subagents.length === 0 || width <= 0) return [];
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;

		const running = this.subagents.filter((entry) => entry.status === "running").length;
		const total = this.subagents.length;
		const header = truncateToWidth(
			` ${theme.fg("accent", "◈")} ${theme.fg("muted", `Antigravity subagents (${running} running, ${total} total) — /agy-agents to inspect`)}`,
			width,
			"...",
		);

		const tree = buildAntigravitySubagentTree(this.subagents);
		const rows = flattenTree(tree);
		const lines = [header];
		for (const { node, prefix } of rows.slice(0, MAX_WIDGET_ROWS)) {
			const subagent = node.snapshot;
			const elapsed = formatElapsed(subagent.startedAt, subagent.finishedAt);
			const modelPart = subagent.model ? `${subagent.model} · ` : "";
			const meta = theme.fg("dim", `(${modelPart}${elapsed})`);
			const summary = theme.fg("muted", summarizeSubagent(subagent));
			const row = `  ${theme.fg("dim", prefix)}${statusBadge(subagent.status)} ${subagent.title} ${meta} ${theme.fg("dim", "—")} ${summary}`;
			lines.push(truncateToWidth(row, width, "..."));
		}
		if (rows.length > MAX_WIDGET_ROWS) {
			lines.push(
				truncateToWidth(
					`  ${theme.fg("dim", `+${rows.length - MAX_WIDGET_ROWS} more (/agy-agents)`)}`,
					width,
					"...",
				),
			);
		}
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
}

function formatTranscriptEntries(
	subagent: AntigravitySubagentSnapshot,
	showThoughts: boolean,
	showToolDetails: boolean,
): string[] {
	const lines: string[] = [];
	if (subagent.prompt) {
		lines.push(theme.fg("dim", `Prompt: ${subagent.prompt.replace(/\s+/g, " ").trim()}`));
		lines.push("");
	}
	for (const entry of subagent.entries) {
		if (entry.kind === "thought") {
			if (!showThoughts) continue;
			const rawLines = entry.text.split(/\r?\n/);
			for (let i = 0; i < rawLines.length; i++) {
				const part = rawLines[i] ?? "";
				lines.push(theme.fg("dim", i === 0 ? `[thought] ${part}` : `          ${part}`));
			}
			continue;
		}
		if (entry.kind === "tool") {
			const tag =
				entry.status === "running"
					? theme.fg("accent", "[tool:run]")
					: entry.status === "failed"
						? theme.fg("error", "[tool:err]")
						: theme.fg("success", "[tool:ok]");
			const dur =
				entry.normalized?.durationMs !== undefined
					? ` ${theme.fg("dim", `(${formatToolDuration(entry.normalized.durationMs)})`)}`
					: "";
			lines.push(
				entry.summary
					? `${tag} ${entry.title}${dur} — ${theme.fg("muted", entry.summary)}`
					: `${tag} ${entry.title}${dur}`,
			);
			if (showToolDetails && entry.normalized) {
				if (entry.normalized.rawInput !== undefined) {
					lines.push(theme.fg("dim", "  input:"));
					for (const line of formatStructuredValue(entry.normalized.rawInput, 4)) {
						lines.push(theme.fg("muted", line));
					}
				}
				if (entry.normalized.rawOutput !== undefined) {
					lines.push(theme.fg("dim", "  output:"));
					for (const line of formatStructuredValue(entry.normalized.rawOutput, 4)) {
						lines.push(theme.fg("toolOutput", line));
					}
				}
			}
			continue;
		}
		for (const part of entry.text.split(/\r?\n/)) {
			lines.push(part);
		}
	}
	if (subagent.error) {
		lines.push(theme.fg("error", `Error: ${subagent.error}`));
	}
	return lines.length > 0 ? lines : [theme.fg("muted", "No output recorded yet.")];
}

/** Interactive collapsible tree selector and lossless transcript viewer for `/agy-agents`. */
export class AntigravitySubagentInspector extends Container {
	private subagents: readonly AntigravitySubagentSnapshot[];
	private visibleRows: FlatTreeRow[] = [];
	private selectedIndex = 0;
	private selectedSessionId?: string;
	private mode: "list" | "detail" = "list";
	private showThoughts = false;
	private showToolDetails = true;
	private collapsedIds = new Set<string>();
	private scrollOffset = 0;
	private maxDetailScroll = 0;
	private readonly onClose: () => void;

	constructor(subagents: readonly AntigravitySubagentSnapshot[], onClose: () => void) {
		super();
		this.subagents = [...subagents];
		this.onClose = onClose;
		this.rebuild();
	}

	refresh(subagents: readonly AntigravitySubagentSnapshot[]): void {
		this.subagents = [...subagents];
		if (this.selectedSessionId) {
			const matched = this.subagents.some((entry) => entry.sessionId === this.selectedSessionId);
			if (!matched) {
				this.mode = "list";
				this.selectedSessionId = undefined;
			}
		}
		this.rebuild();
	}

	private rebuild(): void {
		this.clear();
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		this.addChild(new Spacer(1));

		const activeSubagent =
			this.mode === "detail" && this.selectedSessionId
				? this.subagents.find((entry) => entry.sessionId === this.selectedSessionId)
				: undefined;

		if (activeSubagent) {
			const metaBadge = [activeSubagent.typeName, activeSubagent.model].filter(Boolean).join(" · ");
			const header = `${statusBadge(activeSubagent.status)} ${theme.bold(activeSubagent.title)}${metaBadge ? ` ${theme.fg("muted", `[${metaBadge}]`)}` : ""} ${theme.fg("dim", `(${formatElapsed(activeSubagent.startedAt, activeSubagent.finishedAt)})`)}`;
			this.addChild(new Text(header, 1, 0));
			this.addChild(
				new Text(
					theme.fg(
						"dim",
						`Session: ${activeSubagent.sessionId}  Parent: ${activeSubagent.parentSessionId.slice(0, 8)}  Tools: ${activeSubagent.toolCount}`,
					),
					1,
					0,
				),
			);
			this.addChild(new Spacer(1));

			const transcriptLines = formatTranscriptEntries(activeSubagent, this.showThoughts, this.showToolDetails);
			this.maxDetailScroll = Math.max(0, transcriptLines.length - MAX_DETAIL_LINES);
			this.scrollOffset = Math.min(this.scrollOffset, this.maxDetailScroll);
			const visible = transcriptLines.slice(this.scrollOffset, this.scrollOffset + MAX_DETAIL_LINES);
			for (const line of visible) {
				this.addChild(new Text(line, 1, 0));
			}
			if (transcriptLines.length > MAX_DETAIL_LINES) {
				this.addChild(
					new Text(
						theme.fg(
							"muted",
							`  Lines ${this.scrollOffset + 1}-${Math.min(this.scrollOffset + MAX_DETAIL_LINES, transcriptLines.length)} of ${transcriptLines.length}`,
						),
						1,
						0,
					),
				);
			}
			this.addChild(new Spacer(1));
			this.addChild(
				new Text(
					`${rawKeyHint("↑↓/PgUp/PgDn", "scroll")}  ${rawKeyHint("e", this.showToolDetails ? "hide tool I/O" : "show tool I/O")}  ${rawKeyHint("t", this.showThoughts ? "hide thoughts" : "show thoughts")}  ${keyHint("tui.select.cancel", "back")}`,
					1,
					0,
				),
			);
			this.addChild(new Spacer(1));
			this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
			return;
		}

		this.mode = "list";
		this.addChild(new Text(theme.fg("accent", theme.bold("Antigravity Subagents")), 1, 0));
		this.addChild(new Spacer(1));

		const tree = buildAntigravitySubagentTree(this.subagents);
		this.visibleRows = flattenTree(tree, this.collapsedIds);
		this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.visibleRows.length - 1));

		if (this.visibleRows.length === 0) {
			this.addChild(new Text(theme.fg("muted", "No Antigravity subagents recorded in this session."), 1, 0));
		} else {
			const startIndex = Math.max(
				0,
				Math.min(
					this.selectedIndex - Math.floor(MAX_INSPECTOR_ROWS / 2),
					this.visibleRows.length - MAX_INSPECTOR_ROWS,
				),
			);
			const endIndex = Math.min(startIndex + MAX_INSPECTOR_ROWS, this.visibleRows.length);
			for (let i = startIndex; i < endIndex; i++) {
				const { node, prefix, hasChildren } = this.visibleRows[i]!;
				const subagent = node.snapshot;
				const isSelected = i === this.selectedIndex;
				const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
				const foldGlyph = hasChildren
					? this.collapsedIds.has(subagent.sessionId)
						? theme.fg("accent", "▸ ")
						: theme.fg("dim", "▾ ")
					: "  ";
				const titleText = isSelected ? theme.fg("accent", subagent.title) : subagent.title;
				const modelBadge = subagent.model ? `${subagent.model}, ` : "";
				const meta = theme.fg(
					"dim",
					`(${modelBadge}${formatElapsed(subagent.startedAt, subagent.finishedAt)}, ${subagent.toolCount} tools)`,
				);
				const summary = theme.fg("muted", summarizeSubagent(subagent));
				this.addChild(
					new Text(
						`${cursor}${theme.fg("dim", prefix)}${foldGlyph}${statusBadge(subagent.status)} ${titleText} ${meta} — ${summary}`,
						1,
						0,
					),
				);
			}
			if (startIndex > 0 || endIndex < this.visibleRows.length) {
				this.addChild(
					new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.visibleRows.length})`), 1, 0),
				);
			}
		}

		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				`${rawKeyHint("↑↓", "navigate")}  ${rawKeyHint("←/→/Space", "fold")}  ${keyHint("tui.select.confirm", "inspect")}  ${keyHint("tui.select.cancel", "close")}`,
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (this.mode === "detail") {
			if (kb.matches(keyData, "tui.select.cancel") || keyData === "q") {
				this.mode = "list";
				this.scrollOffset = 0;
				this.rebuild();
				return;
			}
			if (keyData === "e") {
				this.showToolDetails = !this.showToolDetails;
				this.scrollOffset = 0;
				this.rebuild();
				return;
			}
			if (keyData === "t") {
				this.showThoughts = !this.showThoughts;
				this.scrollOffset = 0;
				this.rebuild();
				return;
			}
			if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
				this.scrollOffset = Math.max(0, this.scrollOffset - 1);
				this.rebuild();
				return;
			}
			if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
				this.scrollOffset = Math.min(this.maxDetailScroll, this.scrollOffset + 1);
				this.rebuild();
				return;
			}
			if (kb.matches(keyData, "tui.select.pageUp")) {
				this.scrollOffset = Math.max(0, this.scrollOffset - 10);
				this.rebuild();
				return;
			}
			if (kb.matches(keyData, "tui.select.pageDown")) {
				this.scrollOffset = Math.min(this.maxDetailScroll, this.scrollOffset + 10);
				this.rebuild();
			}
			return;
		}

		if (kb.matches(keyData, "tui.select.cancel") || keyData === "q") {
			this.onClose();
			return;
		}
		if (this.visibleRows.length === 0) return;
		if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.rebuild();
			return;
		}
		if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			this.selectedIndex = Math.min(this.visibleRows.length - 1, this.selectedIndex + 1);
			this.rebuild();
			return;
		}
		const currentRow = this.visibleRows[this.selectedIndex];
		if (keyData === " " && currentRow?.hasChildren) {
			const id = currentRow.node.snapshot.sessionId;
			if (this.collapsedIds.has(id)) this.collapsedIds.delete(id);
			else this.collapsedIds.add(id);
			this.rebuild();
			return;
		}
		if (
			(kb.matches(keyData, "tui.editor.cursorLeft") ||
				kb.matches(keyData, "app.tree.foldOrUp") ||
				keyData === "h") &&
			currentRow?.hasChildren
		) {
			this.collapsedIds.add(currentRow.node.snapshot.sessionId);
			this.rebuild();
			return;
		}
		if (
			(kb.matches(keyData, "tui.editor.cursorRight") ||
				kb.matches(keyData, "app.tree.unfoldOrDown") ||
				keyData === "l") &&
			currentRow?.hasChildren
		) {
			this.collapsedIds.delete(currentRow.node.snapshot.sessionId);
			this.rebuild();
			return;
		}
		if (kb.matches(keyData, "tui.select.confirm") && currentRow) {
			this.selectedSessionId = currentRow.node.snapshot.sessionId;
			this.mode = "detail";
			this.scrollOffset = 0;
			this.rebuild();
		}
	}
}
