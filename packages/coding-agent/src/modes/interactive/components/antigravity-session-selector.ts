import {
	type Component,
	Container,
	type Focusable,
	fuzzyFilter,
	getKeybindings,
	Input,
	Spacer,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import type { AcpListedSession } from "../../../core/antigravity-acp.ts";
import { shortenHomePath } from "../../../utils/paths.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint, rawKeyHint } from "./keybinding-hints.ts";

const MAX_VISIBLE_SESSIONS = 10;

function formatRelativeAge(updatedAt?: string): string {
	if (!updatedAt) return "";
	const parsed = Date.parse(updatedAt);
	if (!Number.isFinite(parsed)) return "";
	const diffMs = Math.max(0, Date.now() - parsed);
	const mins = Math.floor(diffMs / 60_000);
	if (mins < 1) return "now";
	if (mins < 60) return `${mins}m`;
	const hours = Math.floor(diffMs / 3_600_000);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(diffMs / 86_400_000);
	if (days < 30) return `${days}d`;
	return `${Math.floor(days / 30)}mo`;
}

class SessionRowsComponent implements Component {
	private readonly getRows: () => readonly AcpListedSession[];
	private readonly getSelectedIndex: () => number;

	constructor(getRows: () => readonly AcpListedSession[], getSelectedIndex: () => number) {
		this.getRows = getRows;
		this.getSelectedIndex = getSelectedIndex;
	}

	invalidate(): void {}

	render(width: number): string[] {
		const rows = this.getRows();
		const selectedIndex = this.getSelectedIndex();
		if (rows.length === 0) {
			return [theme.fg("muted", "  No matching Antigravity sessions.")];
		}

		const startIndex = Math.max(
			0,
			Math.min(selectedIndex - Math.floor(MAX_VISIBLE_SESSIONS / 2), rows.length - MAX_VISIBLE_SESSIONS),
		);
		const endIndex = Math.min(startIndex + MAX_VISIBLE_SESSIONS, rows.length);
		const lines: string[] = [];

		for (let i = startIndex; i < endIndex; i++) {
			const session = rows[i]!;
			const isSelected = i === selectedIndex;
			const cursor = isSelected ? theme.fg("accent", "→ ") : "  ";
			const title = (session.title || "(untitled session)").replace(/[\x00-\x1f\x7f]/g, " ").trim();
			const rightParts: string[] = [];
			if (session.cwd) rightParts.push(shortenHomePath(session.cwd));
			const age = formatRelativeAge(session.updatedAt);
			if (age) rightParts.push(age);
			rightParts.push(session.sessionId.slice(0, 8));
			const rightText = rightParts.join(" · ");

			const maxTitleWidth = Math.max(12, width - 4 - visibleWidth(rightText));
			const shortTitle = truncateToWidth(title, maxTitleWidth, "...");
			const styledTitle = isSelected ? theme.bold(theme.fg("accent", shortTitle)) : shortTitle;
			const left = `${cursor}${styledTitle}`;
			const spacing = Math.max(1, width - visibleWidth(left) - visibleWidth(rightText));
			let line = `${left}${" ".repeat(spacing)}${theme.fg("dim", rightText)}`;
			if (isSelected) line = theme.bg("selectedBg", line);
			lines.push(truncateToWidth(line, width));
		}

		if (startIndex > 0 || endIndex < rows.length) {
			lines.push(theme.fg("muted", `  (${selectedIndex + 1}/${rows.length})`));
		}
		return lines;
	}
}

/** Searchable selector for native persisted Antigravity sessions (`/agy-sessions`). */
export class AntigravitySessionSelector extends Container implements Focusable {
	private readonly allSessions: readonly AcpListedSession[];
	private filteredSessions: readonly AcpListedSession[];
	private selectedIndex = 0;
	private readonly searchInput = new Input();
	private readonly onSelect: (session: AcpListedSession) => void;
	private readonly onCancel: () => void;

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		sessions: readonly AcpListedSession[],
		onSelect: (session: AcpListedSession) => void,
		onCancel: () => void,
	) {
		super();
		this.allSessions = sessions;
		this.filteredSessions = sessions;
		this.onSelect = onSelect;
		this.onCancel = onCancel;
		this.searchInput.onSubmit = () => {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected) this.onSelect(selected);
		};

		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		this.addChild(new Spacer(1));
		this.addChild(new Text(theme.fg("accent", theme.bold("Attach Antigravity Session")), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(this.searchInput);
		this.addChild(new Spacer(1));
		this.addChild(
			new SessionRowsComponent(
				() => this.filteredSessions,
				() => this.selectedIndex,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(
			new Text(
				`${rawKeyHint("↑↓", "navigate")}  ${keyHint("tui.select.confirm", "attach")}  ${keyHint("tui.select.cancel", "cancel")}`,
				1,
				0,
			),
		);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.cancel")) {
			this.onCancel();
			return;
		}
		if (kb.matches(keyData, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
			return;
		}
		if (kb.matches(keyData, "tui.select.down")) {
			this.selectedIndex = Math.min(Math.max(0, this.filteredSessions.length - 1), this.selectedIndex + 1);
			return;
		}
		if (kb.matches(keyData, "tui.select.pageUp")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - MAX_VISIBLE_SESSIONS);
			return;
		}
		if (kb.matches(keyData, "tui.select.pageDown")) {
			this.selectedIndex = Math.min(
				Math.max(0, this.filteredSessions.length - 1),
				this.selectedIndex + MAX_VISIBLE_SESSIONS,
			);
			return;
		}
		if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected) this.onSelect(selected);
			return;
		}

		const prevQuery = this.searchInput.getValue();
		this.searchInput.handleInput(keyData);
		const nextQuery = this.searchInput.getValue();
		if (nextQuery !== prevQuery) {
			const trimmed = nextQuery.trim();
			this.filteredSessions = trimmed
				? fuzzyFilter(
						[...this.allSessions],
						trimmed,
						(item) => `${item.title ?? ""} ${item.cwd ?? ""} ${item.sessionId}`,
					)
				: this.allSessions;
			this.selectedIndex = 0;
		}
	}
}
