import type {
	AssistantMessage,
	ImageContent,
	JsonObject,
	Message,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import { buildAntigravityHandoffBlocks, isPiSummaryMessage } from "../src/core/antigravity-handoff.ts";
import { BRANCH_SUMMARY_PREFIX, COMPACTION_SUMMARY_PREFIX } from "../src/core/messages.ts";

function user(text: string, images: ImageContent[] = [], timestamp = 1): UserMessage {
	return {
		role: "user",
		content: [{ type: "text", text }, ...images],
		timestamp,
	};
}

function assistant(
	text: string,
	provider = "anthropic",
	model = "claude-sonnet-4-5",
	toolCalls: { id: string; name: string; arguments: JsonObject }[] = [],
	timestamp = 2,
): AssistantMessage {
	return {
		role: "assistant",
		api: "anthropic-messages",
		provider,
		model,
		content: [
			...(text ? [{ type: "text" as const, text }] : []),
			...toolCalls.map((call) => ({
				type: "toolCall" as const,
				id: call.id,
				name: call.name,
				arguments: call.arguments,
			})),
		],
		stopReason: "stop",
		timestamp,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

function toolResult(toolName: string, text: string, isError = false, images: ImageContent[] = []): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: `${toolName}-1`,
		toolName,
		content: [{ type: "text", text }, ...images],
		isError,
		timestamp: 3,
	};
}

function img(tag: string): ImageContent {
	return { type: "image", data: Buffer.from(`img:${tag}`).toString("base64"), mimeType: "image/png" };
}

describe("buildAntigravityHandoffBlocks", () => {
	it("preserves exact plain text format when within budget with no workspace file touches", async () => {
		const prior: Message[] = [user("Hello"), assistant("Hi there")];
		const blocks = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: true,
			supportsEmbeddedContext: true,
			remoteWorkspace: false,
		});
		expect(blocks).toEqual([
			{
				type: "text",
				text: [
					"Prior conversation context before this turn:",
					"User:\nHello",
					"Assistant (anthropic/claude-sonnet-4-5):\nHi there",
				].join("\n\n"),
			},
		]);
	});

	it("preserves up to 6 recent images when supportsImages is true and omits them when false", async () => {
		const prior: Message[] = [
			user("first batch", [img("1"), img("2"), img("3"), img("4")]),
			assistant("noted"),
			toolResult("screenshot", "captured", false, [img("5"), img("6"), img("7")]),
		];
		const enabled = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: true,
			supportsEmbeddedContext: false,
			remoteWorkspace: false,
		});
		const imageBlocks = enabled.filter((block) => block.type === "image");
		expect(imageBlocks).toHaveLength(6);
		expect(imageBlocks.map((block) => Buffer.from(block.data, "base64").toString("utf8"))).toEqual([
			"img:2",
			"img:3",
			"img:4",
			"img:5",
			"img:6",
			"img:7",
		]);
		expect((enabled[0] as { type: "text"; text: string }).text).toContain("[Image #1]");
		expect((enabled[0] as { type: "text"; text: string }).text).toContain("[Image #6]");

		const disabled = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: false,
			supportsEmbeddedContext: false,
			remoteWorkspace: false,
		});
		expect(disabled.some((block) => block.type === "image")).toBe(false);
	});

	it("builds <workspace_state> and emits resource_link only when supportsEmbeddedContext && !remoteWorkspace", async () => {
		const fileA = "/repo/src/a.ts";
		const fileB = "src/b.ts";
		const prior: Message[] = [
			user("Inspect files"),
			assistant("Checking", "openai", "gpt-5", [
				{ id: "1", name: "edit", arguments: { path: fileA } },
				{ id: "2", name: "read", arguments: { path: fileA } },
				{ id: "3", name: "write", arguments: { path: fileB } },
			]),
		];

		const localBlocks = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: false,
			supportsEmbeddedContext: true,
			remoteWorkspace: false,
			cwd: "/repo",
		});
		const textBlock = (localBlocks[0] as { type: "text"; text: string }).text;
		expect(textBlock).toContain("<workspace_state>");
		expect(textBlock).toContain("- /repo/src/a.ts (edited)");
		expect(textBlock).toContain("- src/b.ts (written)");
		const links = localBlocks.filter((block) => block.type === "resource_link");
		expect(links).toHaveLength(2);
		expect(links[0]).toMatchObject({ type: "resource_link", name: "b.ts" });
		expect(links[1]).toMatchObject({ type: "resource_link", name: "a.ts" });

		const remoteBlocks = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: false,
			supportsEmbeddedContext: true,
			remoteWorkspace: true,
			cwd: "/repo",
		});
		expect(remoteBlocks.some((block) => block.type === "resource_link")).toBe(false);
		expect((remoteBlocks[0] as { type: "text"; text: string }).text).toContain("<workspace_state>");
	});

	it("anchors on Pi summary messages and omits earlier turns", async () => {
		const compactionUser = user(`${COMPACTION_SUMMARY_PREFIX}Kept milestone decision\n\nSummary body`);
		expect(isPiSummaryMessage(compactionUser)).toBe(true);
		const branchUser = user(`${BRANCH_SUMMARY_PREFIX}Switched from alt branch`);
		expect(isPiSummaryMessage(branchUser)).toBe(true);

		const prior: Message[] = [
			user("Old forgotten prompt"),
			assistant("Old forgotten reply"),
			compactionUser,
			user("Recent follow-up"),
			assistant("Recent answer"),
		];
		const blocks = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: false,
			supportsEmbeddedContext: false,
			remoteWorkspace: false,
		});
		const text = (blocks[0] as { type: "text"; text: string }).text;
		expect(text).not.toContain("Old forgotten prompt");
		expect(text).toContain("Kept milestone decision");
		expect(text).toContain("Recent follow-up");
	});

	it("condenses overflow head using memoized summarizeHead and falls back deterministically when unavailable", async () => {
		const longChunk = "x".repeat(700);
		const prior: Message[] = [
			user(`Goal 1: ${longChunk}`),
			assistant(`Reply 1: ${longChunk}`),
			user(`Goal 2: ${longChunk}`),
			assistant(`Reply 2: ${longChunk}`),
			user("Latest turn"),
			assistant("Latest answer"),
		];
		const summarizeHead = vi.fn(async () => "Condensed head summary: keep Goal 1 and Goal 2");
		const first = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: false,
			supportsEmbeddedContext: false,
			remoteWorkspace: false,
			maxChars: 1800,
			summarizeHead,
		});
		const firstText = (first[0] as { type: "text"; text: string }).text;
		expect(summarizeHead).toHaveBeenCalledTimes(1);
		expect(firstText).toContain("<prior_summary>\nCondensed head summary: keep Goal 1 and Goal 2\n</prior_summary>");
		expect(firstText).toContain("Latest answer");

		// Second call with identical prefix messages reuses the WeakMap cache without calling summarizeHead again.
		const second = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: false,
			supportsEmbeddedContext: false,
			remoteWorkspace: false,
			maxChars: 1800,
			summarizeHead,
		});
		expect(summarizeHead).toHaveBeenCalledTimes(1);
		expect(second).toEqual(first);

		// Deterministic fallback when summarizeHead is omitted.
		const fallback = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: false,
			supportsEmbeddedContext: false,
			remoteWorkspace: false,
			maxChars: 1800,
		});
		const fallbackText = (fallback[0] as { type: "text"; text: string }).text;
		expect(fallbackText).toContain("<prior_summary>");
		expect(fallbackText).toContain("- User: Goal 1:");
	});
});
