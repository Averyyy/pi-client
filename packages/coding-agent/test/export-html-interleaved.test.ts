import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const templateJs = readFileSync(new URL("../src/core/export-html/template.js", import.meta.url), "utf-8");

function renderAssistantHtml(entry: unknown): string {
	const start = templateJs.indexOf("function renderEntry(entry)");
	const end = templateJs.indexOf("function computeStats(entryList)");
	expect(start).toBeGreaterThanOrEqual(0);
	expect(end).toBeGreaterThan(start);
	const context: { entry: unknown; html?: string } = { entry };
	runInNewContext(
		`
		const escapeHtml = (value) => String(value);
		const formatTimestamp = () => "";
		const renderCopyLinkButton = () => "";
		const safeMarkedParse = (text) => text;
		const renderToolCall = (block) => '<div class="tool-call" data-id="' + block.id + '">' + block.name + '</div>';
		const isLeadingSystemEntry = () => false;
		const getSystemMessageText = () => "";
		const renderSystemPromptBlock = () => "";
		const renderToolsList = () => "";
		const describeSystemUpdate = () => "";
		const renderSystemMessageUpdate = () => "";
		const formatExpandableOutput = () => "";
		${templateJs.slice(start, end)}
		html = renderEntry(entry);
		`,
		context,
	);
	return context.html ?? "";
}

describe("export HTML interleaved assistant blocks", () => {
	it("renders interleaved thinking, text, and toolCall blocks in chronological order", () => {
		const html = renderAssistantHtml({
			type: "message",
			id: "a1",
			parentId: "u1",
			timestamp: "2026-01-01T00:00:00.000Z",
			message: {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "THINK_FIRST" },
					{ type: "text", text: "TEXT_BEFORE_TOOL" },
					{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "a.ts" } },
					{ type: "thinking", thinking: "THINK_MIDDLE" },
					{ type: "text", text: "TEXT_BETWEEN_TOOLS" },
					{ type: "toolCall", id: "tc-2", name: "edit", arguments: { path: "a.ts" } },
					{ type: "text", text: "TEXT_FINAL" },
				],
				stopReason: "stop",
				timestamp: 1,
			},
		});

		const markers = [
			"THINK_FIRST",
			"TEXT_BEFORE_TOOL",
			'data-id="tc-1"',
			"THINK_MIDDLE",
			"TEXT_BETWEEN_TOOLS",
			'data-id="tc-2"',
			"TEXT_FINAL",
		];
		const positions = markers.map((marker) => html.indexOf(marker));
		for (let i = 0; i < positions.length; i++) {
			expect(positions[i], `Missing marker ${markers[i]}`).toBeGreaterThan(-1);
			if (i > 0) {
				expect(positions[i], `${markers[i]} must follow ${markers[i - 1]}`).toBeGreaterThan(positions[i - 1]!);
			}
		}
	});
});
