import { type Component, Container, getKeybindings, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import type {
	AntigravitySubagentEntry,
	AntigravitySubagentSnapshot,
	AntigravitySubagentStatus,
} from "../../../core/antigravity-subagents.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

const MAX_WIDGET_ROWS = 5;
const MAX_INSPECTOR_ROWS = 8;
const MAX_DETAIL_LINES = 16;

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
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const remSeconds = seconds % 60;
	return `${minutes}m${remSeconds}s`;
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

/** Compact live strip rendered above the editor showing Antigravity subagent progress. */
export class AntigravitySubagentWidget implements Component {
	private subagents: readonly AntigravitySubagentSnapshot[] = [];
	private cachedWidth?: number;
	private cachedLines?: string[];

	update(subagents: readonly AntigravitySubagentSnapshot[]): void {
		this.subagents = subagents;
		this.invalidate();
	}

	hasEntries(): boolean {
		return this.subagents.length > 0;
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (this.subagents.length === 0 || width <= 0) return [];
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;

		const running = this.subagents.filter((entry) => entry.status === "running").length;
		const total = this.subagents.length;
		const header = truncateToWidth(
			` ${theme.fg("muted", `Antigravity subagents (${running} running, ${total} total) — /agy-agents to inspect`)}`,
			width,
			"...",
		);

		const ordered = [
			...this.subagents.filter((entry) => entry.status === "running"),
			...this.subagents.filter((entry) => entry.status !== "running"),
		];
		const lines = [header];
		for (const subagent of ordered.slice(0, MAX_WIDGET_ROWS)) {
			const elapsed = theme.fg("dim", `(${formatElapsed(subagent.startedAt, subagent.finishedAt)})`);
			const summary = theme.fg("muted", summarizeSubagent(subagent));
			const row = `  ${statusBadge(subagent.status)} ${subagent.title} ${elapsed} ${theme.fg("dim", "—")} ${summary}`;
			lines.push(truncateToWidth(row, width, "..."));
		}
		if (ordered.length > MAX_WIDGET_ROWS) {
			lines.push(
				truncateToWidth(
					`  ${theme.fg("dim", `+${ordered.length - MAX_WIDGET_ROWS} more (/agy-agents)`)}`,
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

function formatTranscriptEntries(subagent: AntigravitySubagentSnapshot, showThoughts: boolean): string[] {
	const lines: string[] = [];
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
			lines.push(
				entry.summary ? `${tag} ${entry.title} — ${theme.fg("muted", entry.summary)}` : `${tag} ${entry.title}`,
			);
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

/** Interactive selector and transcript viewer for `/agy-agents`. */
export class AntigravitySubagentInspector extends Container {
	private subagents: readonly AntigravitySubagentSnapshot[];
	private selectedIndex = 0;
	private selectedSessionId?: string;
	private mode: "list" | "detail" = "list";
	private showThoughts = false;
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
			const matchedIndex = this.subagents.findIndex((entry) => entry.sessionId === this.selectedSessionId);
			if (matchedIndex >= 0) {
				this.selectedIndex = matchedIndex;
			} else {
				this.mode = "list";
				this.selectedSessionId = undefined;
				this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.subagents.length - 1));
			}
		} else {
			this.selectedIndex = Math.min(this.selectedIndex, Math.max(0, this.subagents.length - 1));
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
			const header = `${statusBadge(activeSubagent.status)} ${theme.bold(activeSubagent.title)} ${theme.fg("dim", `(${formatElapsed(activeSubagent.startedAt, activeSubagent.finishedAt)})`)}`;
			this.addChild(new Text(header, 1, 0));
			this.addChild(
				new Text(theme.fg("dim", `Session: ${activeSubagent.sessionId}  Tools: ${activeSubagent.toolCount}`), 1, 0),
			);
			this.addChild(new Spacer(1));

			const transcriptLines = formatTranscriptEntries(activeSubagent, this.showThoughts);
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
					`${rawKeyHint("↑↓/PgUp/PgDn", "scroll")}  ${rawKeyHint("t", this.showThoughts ? "hide thoughts" : "show thoughts")}  ${keyHint("tui.select.cancel", "back")}`,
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

		if (this.subagents.length === 0) {
			this.addChild(new Text(theme.fg("muted", "No Antigravity subagents recorded in this session."), 1, 0));
		} else {
			const startIndex = Math.max(
				0,
				Math.min(
					this.selectedIndex - Math.floor(MAX_INSPECTOR_ROWS / 2),
					this.subagents.length - MAX_INSPECTOR_ROWS,
				),
			);
			const endIndex = Math.min(startIndex + MAX_INSPECTOR_ROWS, this.subagents.length);
			for (let i = startIndex; i < endIndex; i++) {
				const subagent = this.subagents[i]!;
				const isSelected = i === this.selectedIndex;
				const prefix = isSelected ? theme.fg("accent", "→ ") : "  ";
				const titleText = isSelected ? theme.fg("accent", subagent.title) : subagent.title;
				const meta = theme.fg(
					"dim",
					`(${formatElapsed(subagent.startedAt, subagent.finishedAt)}, ${subagent.toolCount} tools)`,
				);
				const summary = theme.fg("muted", summarizeSubagent(subagent));
				this.addChild(new Text(`${prefix}${statusBadge(subagent.status)} ${titleText} ${meta} — ${summary}`, 1, 0));
			}
			if (startIndex > 0 || endIndex < this.subagents.length) {
				this.addChild(new Text(theme.fg("muted", `  (${this.selectedIndex + 1}/${this.subagents.length})`), 1, 0));
			}
		}

		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				`${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "inspect")}  ${keyHint("tui.select.cancel", "close")}`,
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
		if (this.subagents.length === 0) return;
		if (kb.matches(keyData, "tui.select.up") || keyData === "k") {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			this.rebuild();
			return;
		}
		if (kb.matches(keyData, "tui.select.down") || keyData === "j") {
			this.selectedIndex = Math.min(this.subagents.length - 1, this.selectedIndex + 1);
			this.rebuild();
			return;
		}
		if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.subagents[this.selectedIndex];
			if (!selected) return;
			this.selectedSessionId = selected.sessionId;
			this.mode = "detail";
			this.scrollOffset = 0;
			this.rebuild();
		}
	}
}
