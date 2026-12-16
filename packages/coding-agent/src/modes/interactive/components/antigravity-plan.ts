import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import type { AntigravityPlanSnapshot, AntigravityPlanStep } from "../../../core/antigravity-native-tools.ts";
import { theme } from "../theme/theme.ts";

const MAX_VISIBLE_STEPS = 8;
const PROGRESS_BAR_WIDTH = 10;

function renderProgressBar(completed: number, total: number): string {
	const filled = total > 0 ? Math.round((completed / total) * PROGRESS_BAR_WIDTH) : 0;
	return `${"█".repeat(filled)}${"░".repeat(PROGRESS_BAR_WIDTH - filled)}`;
}

function renderStepLine(step: AntigravityPlanStep): string {
	const priorityTag = step.priority === "high" ? ` ${theme.fg("warning", "[high]")}` : "";
	switch (step.status) {
		case "completed":
			return `  ${theme.fg("success", "✓")} ${theme.fg("dim", step.title)}${priorityTag}`;
		case "in_progress":
			return `  ${theme.fg("accent", "▸")} ${theme.bold(theme.fg("text", step.title))}${priorityTag}`;
		case "failed":
			return `  ${theme.fg("error", "✗")} ${theme.fg("error", step.title)}${priorityTag}`;
		case "skipped":
		case "cancelled":
			return `  ${theme.fg("dim", "⊘")} ${theme.fg("dim", step.title)}${priorityTag}`;
		case "pending":
			return `  ${theme.fg("muted", "○")} ${theme.fg("muted", step.title)}${priorityTag}`;
	}
}

function selectWindow(steps: readonly AntigravityPlanStep[]): { start: number; end: number } {
	if (steps.length <= MAX_VISIBLE_STEPS) return { start: 0, end: steps.length };
	const activeIdx = steps.findIndex((step) => step.status === "in_progress");
	if (activeIdx >= 0) {
		const start = Math.max(0, Math.min(activeIdx - 3, steps.length - MAX_VISIBLE_STEPS));
		return { start, end: start + MAX_VISIBLE_STEPS };
	}
	const allDone = steps.every((step) => step.status === "completed");
	if (allDone) {
		return { start: steps.length - MAX_VISIBLE_STEPS, end: steps.length };
	}
	return { start: 0, end: MAX_VISIBLE_STEPS };
}

/**
 * Calm, in-place progress strip rendered above the editor for `update_steps` and ACP `plan` frames.
 * Updates in place without appending repetitive entries to the chat transcript.
 */
export class AntigravityPlanWidget implements Component {
	private plan: AntigravityPlanSnapshot | undefined;
	private cachedWidth?: number;
	private cachedLines?: string[];

	update(plan: AntigravityPlanSnapshot | undefined): void {
		this.plan = plan;
		this.invalidate();
	}

	hasEntries(): boolean {
		if (!this.plan) return false;
		return this.plan.steps.length > 0 || Boolean(this.plan.markdown?.trim());
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (!this.plan || !this.hasEntries() || width <= 0) return [];
		if (this.cachedWidth === width && this.cachedLines) return this.cachedLines;

		const lines: string[] = [];
		const steps = this.plan.steps;
		if (steps.length > 0) {
			const total = steps.length;
			const completed = steps.filter((step) => step.status === "completed").length;
			const failed = steps.filter((step) => step.status === "failed").length;
			const active = steps.find((step) => step.status === "in_progress");
			const pct = Math.round((completed / total) * 100);
			const bar = renderProgressBar(completed, total);
			const title =
				failed > 0
					? theme.fg("error", "✗ Plan")
					: completed === total
						? theme.fg("success", "✓ Plan")
						: theme.fg("accent", "◆ Plan");
			const barColor = failed > 0 ? "error" : completed === total ? "success" : "accent";
			const activeSuffix = active ? `  ${theme.fg("dim", "·")} ${theme.fg("text", active.title)}` : "";
			const header = ` ${title}  ${theme.fg("muted", `${completed}/${total}`)}  ${theme.fg(barColor, bar)} ${theme.fg("dim", `${pct}%`)}${activeSuffix}`;
			lines.push(truncateToWidth(header, width, "..."));

			const { start, end } = selectWindow(steps);
			if (start > 0) {
				lines.push(
					truncateToWidth(
						`  ${theme.fg("dim", `... +${start} earlier step${start === 1 ? "" : "s"}`)}`,
						width,
						"...",
					),
				);
			}
			for (let i = start; i < end; i++) {
				lines.push(truncateToWidth(renderStepLine(steps[i]!), width, "..."));
			}
			if (end < steps.length) {
				const remaining = steps.length - end;
				lines.push(
					truncateToWidth(
						`  ${theme.fg("dim", `... +${remaining} more step${remaining === 1 ? "" : "s"}`)}`,
						width,
						"...",
					),
				);
			}
		} else if (this.plan.markdown) {
			lines.push(truncateToWidth(` ${theme.fg("accent", "◆ Plan")}`, width, "..."));
			const mdLines = this.plan.markdown.split(/\r?\n/).filter((line) => line.trim().length > 0);
			for (const line of mdLines.slice(0, MAX_VISIBLE_STEPS)) {
				lines.push(truncateToWidth(`  ${theme.fg("muted", line)}`, width, "..."));
			}
			if (mdLines.length > MAX_VISIBLE_STEPS) {
				lines.push(
					truncateToWidth(
						`  ${theme.fg("dim", `... +${mdLines.length - MAX_VISIBLE_STEPS} more lines`)}`,
						width,
						"...",
					),
				);
			}
		}

		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
}
