// Cross-model handoff builder: preserves recent images, workspace state, embedded links, and token budget.
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { AssistantMessage, ImageContent, Message, TextContent, UserMessage } from "@earendil-works/pi-ai";
import { resolvePath } from "../utils/paths.ts";
import { BRANCH_SUMMARY_PREFIX, COMPACTION_SUMMARY_PREFIX } from "./messages.ts";

export interface AcpResourceLink {
	type: "resource_link";
	uri: string;
	name: string;
	description?: string;
}

export type AcpPromptBlock = TextContent | ImageContent | AcpResourceLink;

export interface AntigravityHandoffOptions {
	supportsImages: boolean;
	supportsEmbeddedContext: boolean;
	remoteWorkspace: boolean;
	cwd?: string;
	maxChars?: number;
	maxImages?: number;
	maxImageBytes?: number;
	summarizeHead?: (messages: readonly Message[], signal?: AbortSignal) => Promise<string | undefined>;
	signal?: AbortSignal;
}

const DEFAULT_MAX_CHARS = 48_000;
const DEFAULT_MAX_IMAGES = 6;
const DEFAULT_MAX_IMAGE_CHARS = 2_000_000;
const MAX_HANDOFF_TOOL_RESULT_CHARS = 4_000;
const MAX_WORKSPACE_FILES = 16;
const MAX_RESOURCE_LINKS = 8;

const headSummaryCache = new WeakMap<Message, Map<number, string>>();

/** Pi's projection renders its summaries as user messages with these fixed prefixes (messages.ts). */
export function isPiSummaryMessage(message: UserMessage): boolean {
	const [first] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
	return (
		first?.type === "text" &&
		(first.text.startsWith(COMPACTION_SUMMARY_PREFIX) || first.text.startsWith(BRANCH_SUMMARY_PREFIX))
	);
}

/** Build compact, multimodal, budget-bounded ACP handoff blocks for prior turns before this turn. */
export async function buildAntigravityHandoffBlocks(
	prior: readonly Message[],
	options: AntigravityHandoffOptions,
): Promise<AcpPromptBlock[]> {
	if (prior.length === 0) return [];
	let startIndex = 0;
	for (let i = prior.length - 1; i >= 0; i--) {
		const message = prior[i];
		if (message.role === "user" && isPiSummaryMessage(message)) {
			startIndex = i;
			break;
		}
	}
	const effectivePrior = prior.slice(startIndex);
	if (effectivePrior.length === 0) return [];

	const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
	const maxImages = options.maxImages ?? DEFAULT_MAX_IMAGES;
	const maxImageBytes = options.maxImageBytes ?? DEFAULT_MAX_IMAGE_CHARS;

	const imageLabels = new WeakMap<ImageContent, string>();
	const preservedImages: ImageContent[] = [];
	if (options.supportsImages && maxImages > 0) {
		const candidates: ImageContent[] = [];
		for (let i = effectivePrior.length - 1; i >= 0 && candidates.length < maxImages; i--) {
			const message = effectivePrior[i];
			if (message.role !== "user" && message.role !== "toolResult") continue;
			if (typeof message.content === "string") continue;
			for (let j = message.content.length - 1; j >= 0 && candidates.length < maxImages; j--) {
				const part = message.content[j];
				if (part.type === "image" && part.data.length <= maxImageBytes) {
					candidates.push(part);
				}
			}
		}
		candidates.reverse();
		for (let i = 0; i < candidates.length; i++) {
			const image = candidates[i];
			imageLabels.set(image, `[Image #${i + 1}]`);
			preservedImages.push(image);
		}
	}

	const workspaceFiles = collectWorkspaceFiles(effectivePrior);
	const workspaceSection = formatWorkspaceState(workspaceFiles);
	const header = "Prior conversation context before this turn:";
	const reservedOverhead = header.length + (workspaceSection ? workspaceSection.length + 4 : 0) + 128;
	const availableChars = Math.max(1_000, maxChars - reservedOverhead);

	const formattedEntries = effectivePrior.map((message) => formatMessageEntry(message, imageLabels));
	const totalChars = formattedEntries.reduce((sum, entry) => sum + (entry ? entry.length + 2 : 0), 0);

	const bodyParts: string[] = [header];
	if (totalChars <= availableChars) {
		const nonEmpty = formattedEntries.filter((entry): entry is string => Boolean(entry));
		if (nonEmpty.length === 0) return [];
		bodyParts.push(...nonEmpty);
	} else {
		const tailBudget = Math.floor(availableChars * 0.7);
		let tailStart = effectivePrior.length;
		let tailChars = 0;
		const tailEntries: string[] = [];
		for (let i = effectivePrior.length - 1; i >= 0; i--) {
			const entry = formattedEntries[i];
			if (!entry) {
				tailStart = i;
				continue;
			}
			const clipped =
				tailEntries.length === 0 && entry.length > tailBudget
					? `${entry.slice(0, Math.max(400, tailBudget - 32))}\n...[truncated]`
					: entry;
			if (tailEntries.length > 0 && tailChars + clipped.length + 2 > tailBudget) break;
			tailEntries.push(clipped);
			tailChars += clipped.length + 2;
			tailStart = i;
		}
		tailEntries.reverse();

		const headMessages = effectivePrior.slice(0, tailStart);
		const headBudget = Math.max(400, availableChars - tailChars);
		if (headMessages.length > 0) {
			const headSummary = await summarizeOverflowHead(headMessages, headBudget, options);
			if (headSummary) bodyParts.push(`<prior_summary>\n${headSummary}\n</prior_summary>`);
		}
		bodyParts.push(...tailEntries);
	}

	if (workspaceSection) bodyParts.push(workspaceSection);
	const blocks: AcpPromptBlock[] = [{ type: "text", text: bodyParts.join("\n\n") }];

	if (options.supportsEmbeddedContext && !options.remoteWorkspace && workspaceFiles.length > 0) {
		const linkBase = options.cwd;
		let emitted = 0;
		for (const file of workspaceFiles) {
			if (emitted >= MAX_RESOURCE_LINKS) break;
			const resolved = linkBase ? resolvePath(file.path, linkBase) : file.path;
			if (!isAbsoluteOrDrivePath(resolved)) continue;
			try {
				blocks.push({
					type: "resource_link",
					uri: pathToFileURL(resolved).href,
					name: basename(resolved),
					description: `${file.action} in prior turns`,
				});
				emitted++;
			} catch {
				// Ignore invalid paths rather than failing the handoff.
			}
		}
	}

	for (const image of preservedImages) {
		blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
	}
	return blocks;
}

async function summarizeOverflowHead(
	headMessages: readonly Message[],
	headBudget: number,
	options: AntigravityHandoffOptions,
): Promise<string | undefined> {
	const anchor = headMessages.at(-1);
	if (anchor && options.summarizeHead) {
		const cached = headSummaryCache.get(anchor)?.get(headMessages.length);
		if (cached) return clipText(cached, headBudget);
		try {
			const summary = await options.summarizeHead(headMessages, options.signal);
			const trimmed = summary?.trim();
			if (trimmed) {
				const bucket = headSummaryCache.get(anchor) ?? new Map<number, string>();
				bucket.set(headMessages.length, trimmed);
				if (!headSummaryCache.has(anchor)) headSummaryCache.set(anchor, bucket);
				return clipText(trimmed, headBudget);
			}
		} catch {
			// Fall back to deterministic condensation when summary model fails or is aborted.
		}
	}
	return condenseHeadMessages(headMessages, headBudget);
}

function condenseHeadMessages(messages: readonly Message[], budget: number): string | undefined {
	const lines: string[] = [];
	let used = 0;
	for (const message of messages) {
		let line = "";
		if (message.role === "user") {
			const text = extractMessageText(message.content);
			if (text) line = `- User: ${singleLine(text, 240)}`;
		} else if (message.role === "assistant") {
			const textParts: string[] = [];
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim()) textParts.push(block.text.trim());
			}
			if (textParts.length > 0) line = `- Assistant (${message.model}): ${singleLine(textParts.join(" "), 280)}`;
		} else if (message.role === "toolResult" && message.isError) {
			const text = extractMessageText(message.content);
			if (text) line = `- Tool error (${message.toolName}): ${singleLine(text, 200)}`;
		}
		if (!line) continue;
		if (used + line.length + 1 > budget) break;
		lines.push(line);
		used += line.length + 1;
	}
	return lines.length > 0 ? lines.join("\n") : undefined;
}

function formatMessageEntry(message: Message, imageLabels: WeakMap<ImageContent, string>): string | undefined {
	if (message.role === "user") {
		const text = extractMessageText(message.content, imageLabels);
		if (!text) return undefined;
		return isPiSummaryMessage(message) ? text : `User:\n${text}`;
	}
	if (message.role === "assistant") {
		return formatAssistantEntry(message);
	}
	if (message.role === "toolResult") {
		const text = extractMessageText(message.content, imageLabels);
		if (!text) return undefined;
		const body =
			text.length > MAX_HANDOFF_TOOL_RESULT_CHARS
				? `${text.slice(0, MAX_HANDOFF_TOOL_RESULT_CHARS)}\n...[truncated]`
				: text;
		return `Tool result (${message.toolName}${message.isError ? ", error" : ""}):\n${body}`;
	}
	return undefined;
}

function formatAssistantEntry(message: AssistantMessage): string | undefined {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.trim()) {
			parts.push(block.text.trim());
		} else if (block.type === "toolCall") {
			parts.push(`[Tool call: ${block.name}(${JSON.stringify(block.arguments)})]`);
		}
	}
	return parts.length > 0 ? `Assistant (${message.provider}/${message.model}):\n${parts.join("\n")}` : undefined;
}

function extractMessageText(
	content: string | readonly (TextContent | ImageContent)[],
	imageLabels?: WeakMap<ImageContent, string>,
): string {
	if (typeof content === "string") return content.trim();
	return content
		.map((part) => (part.type === "text" ? part.text.trim() : (imageLabels?.get(part) ?? "[image]")))
		.filter(Boolean)
		.join("\n")
		.trim();
}

interface WorkspaceFileTouch {
	path: string;
	action: "edited" | "written" | "read";
}

function collectWorkspaceFiles(messages: readonly Message[]): WorkspaceFileTouch[] {
	const byPath = new Map<string, WorkspaceFileTouch>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content) {
			if (block.type !== "toolCall") continue;
			const action =
				block.name === "edit"
					? "edited"
					: block.name === "write"
						? "written"
						: block.name === "read"
							? "read"
							: undefined;
			if (!action) continue;
			const filePath = (block.arguments as { path?: unknown }).path;
			if (typeof filePath !== "string" || !filePath.trim()) continue;
			const normalized = filePath.trim();
			const prev = byPath.get(normalized);
			// Refresh recency order by deleting and re-inserting; keep stronger mutation action over read.
			byPath.delete(normalized);
			const effectiveAction = prev && prev.action !== "read" && action === "read" ? prev.action : action;
			byPath.set(normalized, { path: normalized, action: effectiveAction });
		}
	}
	const recent = [...byPath.values()].reverse().slice(0, MAX_WORKSPACE_FILES);
	return recent;
}

function formatWorkspaceState(files: readonly WorkspaceFileTouch[]): string | undefined {
	if (files.length === 0) return undefined;
	const lines = files.map((file) => `- ${file.path} (${file.action})`);
	return `<workspace_state>\n${lines.join("\n")}\n</workspace_state>`;
}

function singleLine(text: string, maxLen: number): string {
	const collapsed = text.replace(/\s+/g, " ").trim();
	return collapsed.length > maxLen ? `${collapsed.slice(0, maxLen)}...` : collapsed;
}

function clipText(text: string, maxLen: number): string {
	return text.length > maxLen ? `${text.slice(0, Math.max(100, maxLen - 16))}\n...[truncated]` : text;
}

function isAbsoluteOrDrivePath(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}
