// A Pi session's live agy ACP conversation: agy is the agent, Pi shows and records its turns.
import { createHash } from "node:crypto";
import { type AgentToolCallOutcome, createToolResultMessage } from "@earendil-works/pi-agent-core";
import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEventStream,
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	type ImageContent,
	type JsonObject,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TextContent,
	type ToolCall,
	type ToolResultMessage,
	type TranscriptContext,
	type UserMessage,
} from "@earendil-works/pi-ai";
import { McpError } from "@earendil-works/pi-mcp";
import { operationSignal, raceWithAbortSignal } from "../utils/abort.ts";
import {
	type AcpAvailableCommand,
	type AcpConfigOption,
	type AcpInitialize,
	type AcpSession,
	type AcpUsageUpdate,
	ANTIGRAVITY_CLIENT_NAME,
	ANTIGRAVITY_PROVIDER,
	AntigravityAcp,
	acpChoices,
	getAntigravityOsUser,
	isAntigravityAuthRequired,
	parseAcpAvailableCommands,
	parseAcpUsageUpdate,
} from "./antigravity-acp.ts";
import {
	classifyAntigravityToolCall,
	extractNormalizedSessionIds,
	parseAcpSessionUpdate,
	parseWireChildToolCallId,
} from "./antigravity-acp-protocol.ts";
import { type AcpPromptBlock, buildAntigravityHandoffBlocks, isPiSummaryMessage } from "./antigravity-handoff.ts";
import { type AntigravityInstructions, formatAntigravityInstructions } from "./antigravity-instructions.ts";
import {
	type AcpFormRequest,
	type answerAntigravityQuestion,
	antigravityPlanResult,
} from "./antigravity-interactions.ts";
import {
	AntigravityNativeTools,
	AntigravityPlanReducer,
	type AntigravityPlanSnapshot,
	type AntigravityToolDisplay,
	type AntigravityToolRecord,
} from "./antigravity-native-tools.ts";
import { type AntigravitySubagentEvent, AntigravitySubagentTracker } from "./antigravity-subagents.ts";
import {
	ANTIGRAVITY_SHADOWED_TOOLS,
	type AntigravityMcpToolDefinition,
	type AntigravityToolCallContext,
	type AntigravityToolExecutor,
	type AntigravityToolsServer,
	openAntigravityTools,
} from "./antigravity-tools.ts";
import type { AntigravityWorkspaceRequest } from "./antigravity-workspace.ts";
import { createToolNameMatcher } from "./mcp-servers.ts";

interface AcpPermission {
	sessionId?: string;
	title?: string;
	toolCall?: { toolCallId?: string; name?: string; title?: string; kind?: string };
	subject?: { type: "tool_call"; toolCall: { toolCallId: string; name?: string; title?: string; kind?: string } };
	options: { optionId: string; name: string; kind?: string }[];
}

type AcpPermissionResult = { outcome: { outcome: "selected"; optionId: string } | { outcome: "cancelled" } };

interface AcpUpdate {
	sessionUpdate: string;
	content?: TextContent | ImageContent;
	configOptions?: AcpConfigOption[];
	availableCommands?: unknown;
	toolCallId?: string;
	name?: string;
	title?: string;
}

/** agy's report of a compaction of its own context; wire input. */
export type AcpCompactionUpdate =
	| { sessionUpdate: "compaction_update"; compactionId: string; status: string; error?: string | null }
	| { sessionUpdate: "compaction_summary_chunk"; compactionId: string };

/** What the Pi session offers agy. Without one, agy does not run. */
export interface AntigravityClient {
	executeTool?: (
		call: Parameters<AntigravityToolExecutor>[0],
		assistant: AssistantMessage,
		signal: AbortSignal,
		context?: AntigravityToolCallContext,
	) => ReturnType<AntigravityToolExecutor>;
	requestPermission?: (title: string, options: string[], signal?: AbortSignal) => Promise<string | undefined>;
	answerQuestion?: (request: AcpFormRequest, signal: AbortSignal) => ReturnType<typeof answerAntigravityQuestion>;
	/** Show one of agy's own tool calls while it runs, as the Pi tool call it maps to. */
	showToolCall?: (display: AntigravityToolDisplay) => void;
	/** Show agy's in-place task plan/steps snapshot as it updates. */
	showPlan?: (plan: AntigravityPlanSnapshot | undefined) => void;
	/** Show a compaction agy makes of its own context. */
	showCompaction?: (update: AcpCompactionUpdate) => void;
	/** Stream incremental subagent updates from agy. */
	showSubagent?: (event: AntigravitySubagentEvent) => void;
	/** Notify host when agy updates its advertised slash commands. */
	updateCommands?: (commands: AcpAvailableCommand[]) => void;
	/** Notify host when agy updates its live context usage. */
	updateUsage?: (usage: AcpUsageUpdate) => void;
	/** Summarize overflow handoff turns using Pi's configured non-agy compaction model. */
	summarizeHandoff?: (messages: readonly Message[], signal?: AbortSignal) => Promise<string | undefined>;
	/** Serve agy's `fs/*` and `terminal/*` requests in the Pi workspace. */
	workspace?: (request: AntigravityWorkspaceRequest, signal: AbortSignal) => Promise<unknown>;
	/** Pi tools agy may call over MCP. */
	toolNames?: readonly string[];
	/** Full MCP tool definitions with optional annotations. */
	tools?: readonly AntigravityMcpToolDefinition[];
	/** Extra directories accessible to agy. */
	additionalDirectories?: readonly string[];
	/** Optional allowlist patterns for auto-approving client MCP tools in PiServer mode. */
	autoApproveTools?: readonly string[];
	/** Whether to mirror Antigravity plan updates into synthetic `todo` tool results for Pi extensions. */
	syncTodo?: boolean;
	/** Client workspace working directory, when agy runs on PiServer. */
	cwd?: string;
	/** Pi's context files and model-invocable skills, translated into ACP `_meta.antigravity.systemPrompt.append`. */
	instructions?: AntigravityInstructions;
	/** Supported prompt extension appended via ACP `_meta.antigravity.systemPrompt.append`. */
	promptExtension?: string;
}

/** What a host stores to resume a conversation in a new agy process. */
export interface AntigravitySavedConversation {
	sessionId: string;
	/** Digest of the agy reply that ends the session; a branch without that reply starts a new session. */
	reply: string;
}

/** Multi-branch LRU state persisted for resuming sessions across `/tree` switches and attachments. */
export interface AntigravitySavedState {
	active?: AntigravitySavedConversation;
	branches: AntigravitySavedConversation[];
	attachedSessionId?: string;
}

/** Result of an active manual compaction request on the session's agy conversation. */
export interface AntigravityCompactResult {
	compacted: boolean;
	summary?: string;
	usage?: AcpUsageUpdate;
}

const MAX_SAVED_BRANCHES = 8;

function isSavedConversation(value: unknown): value is AntigravitySavedConversation {
	if (typeof value !== "object" || value === null) return false;
	const entry = value as { sessionId?: unknown; reply?: unknown };
	return (
		typeof entry.sessionId === "string" &&
		entry.sessionId.length > 0 &&
		typeof entry.reply === "string" &&
		entry.reply.length > 0
	);
}

function toSavedConversation(entry: AntigravitySavedConversation): AntigravitySavedConversation {
	return { sessionId: entry.sessionId, reply: entry.reply };
}

/** Normalize legacy single-object or multi-branch saved state at the storage trust boundary. */
export function normalizeSavedState(raw: unknown): AntigravitySavedState | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	if (isSavedConversation(raw)) {
		const normalized = toSavedConversation(raw);
		return { active: normalized, branches: [normalized] };
	}
	const record = raw as { active?: unknown; branches?: unknown; attachedSessionId?: unknown };
	const active = isSavedConversation(record.active) ? toSavedConversation(record.active) : undefined;
	const branches: AntigravitySavedConversation[] = [];
	const seenSessions = new Set<string>();
	if (Array.isArray(record.branches)) {
		for (const item of record.branches) {
			if (!isSavedConversation(item) || seenSessions.has(item.sessionId)) continue;
			seenSessions.add(item.sessionId);
			branches.push(toSavedConversation(item));
			if (branches.length >= MAX_SAVED_BRANCHES) break;
		}
	}
	if (active && !seenSessions.has(active.sessionId)) {
		branches.unshift(active);
		if (branches.length > MAX_SAVED_BRANCHES) branches.length = MAX_SAVED_BRANCHES;
	}
	const attachedSessionId =
		typeof record.attachedSessionId === "string" && record.attachedSessionId ? record.attachedSessionId : undefined;
	if (!active && branches.length === 0 && !attachedSessionId) return undefined;
	return {
		...(active ? { active } : {}),
		branches,
		...(attachedSessionId ? { attachedSessionId } : {}),
	};
}

function recordSavedBranch(
	previous: AntigravitySavedState | undefined,
	entry: AntigravitySavedConversation,
): AntigravitySavedState {
	const branches = [entry, ...(previous?.branches ?? []).filter((item) => item.sessionId !== entry.sessionId)];
	if (branches.length > MAX_SAVED_BRANCHES) branches.length = MAX_SAVED_BRANCHES;
	return { active: entry, branches };
}

function removeSavedSession(
	previous: AntigravitySavedState | undefined,
	sessionId: string,
): AntigravitySavedState | undefined {
	if (!previous) return undefined;
	const branches = previous.branches.filter((item) => item.sessionId !== sessionId);
	const active = previous.active?.sessionId === sessionId ? branches[0] : previous.active;
	const attachedSessionId = previous.attachedSessionId === sessionId ? undefined : previous.attachedSessionId;
	if (!active && branches.length === 0 && !attachedSessionId) return undefined;
	return {
		...(active ? { active } : {}),
		branches,
		...(attachedSessionId ? { attachedSessionId } : {}),
	};
}

function isCompletedAntigravityReply(message: Message): message is AssistantMessage {
	return (
		message.role === "assistant" &&
		message.provider === ANTIGRAVITY_PROVIDER &&
		message.stopReason !== "error" &&
		message.stopReason !== "aborted"
	);
}

/** Return the digest for the latest completed Antigravity assistant reply in `messages`. */
export function latestAntigravityReplyDigest(messages: readonly Message[]): string | undefined {
	const lastReply = messages.findLast(isCompletedAntigravityReply);
	return lastReply ? digestReply(lastReply) : undefined;
}

interface Conversation {
	sessionId: string;
	configOptions: AcpConfigOption[];
	hasToolServer: boolean;
	additionalDirectories: readonly string[];
	/** Digest of agy's latest reply in this session; undefined before its first completed turn. */
	reply: string | undefined;
	supportsImages: boolean;
	supportsEmbeddedContext: boolean;
	plan: AntigravityPlanReducer;
	questionToolIds: Set<string>;
	mcpToolIds: Set<string>;
	subagents: AntigravitySubagentTracker;
	nativeTools: AntigravityNativeTools;
	lastCommands: AcpAvailableCommand[] | undefined;
	lastUsage: AcpUsageUpdate | undefined;
	attachedOnly: boolean;
}

interface ActiveTurn {
	client: AntigravityClient;
	endBlock(): void;
	nextContentIndex(): number;
	executeTool?: AntigravityToolExecutor;
	answerQuestion(request: AcpFormRequest): Promise<Awaited<ReturnType<typeof answerAntigravityQuestion>>["result"]>;
	record(record: AntigravityToolRecord): void;
	signal: AbortSignal;
	update(update: AcpUpdate): void;
	compacting?: boolean;
	canSteer?: boolean;
	drainingForSteer?: boolean;
}

interface PendingSteer {
	blocks: readonly AcpPromptBlock[];
	promise: Promise<{ stopReason: string }>;
	updates: { sessionId: string; update: AcpUpdate & JsonObject }[];
	turnAttached: PromiseWithResolvers<ActiveTurn | undefined>;
}

interface CompactTracker {
	error?: string;
	cancelled: boolean;
	compactionSummary: string;
	messageText: string;
	usage?: AcpUsageUpdate;
}

/** Why agy refuses standalone requests outside a Pi session turn. */
export const ANTIGRAVITY_SESSION_ONLY = `Antigravity requires an active ${ANTIGRAVITY_CLIENT_NAME} session turn. Choose another model for summaries and standalone requests, for example with the compaction.model setting.`;

const ANTIGRAVITY_MCP_TOOL_PREFIX = `mcp_${ANTIGRAVITY_CLIENT_NAME}_`;
const HOST_WORKSPACE_TOOL_KINDS = new Set(["read", "edit", "delete", "move", "execute", "search"]);
const replyDigestCache = new WeakMap<AssistantMessage, string>();

/**
 * A Pi session's live Antigravity conversation. agy owns its instructions, context, and native
 * tools; Pi sends new turns, handoff context on session start or model switches, and translated
 * prompt extensions, context files, and skills via ACP `systemPrompt.append`.
 */
export class AntigravityRuntime {
	private readonly cwd: string;
	private readonly host: "Pi" | "PiServer";
	private readonly onStateChange: ((state: AntigravitySavedState | undefined) => void) | undefined;
	private acp: AntigravityAcp | undefined;
	private conversation: Conversation | undefined;
	private state: AntigravitySavedState | undefined;
	private toolServer: AntigravityToolsServer | undefined;
	private activeTurn: ActiveTurn | undefined;
	private pendingSteer: PendingSteer | undefined;
	private openingCommands: AcpAvailableCommand[] | undefined;
	private openingUsage: AcpUsageUpdate | undefined;

	/** `cwd` is the agy session's working directory; `saved` is a conversation or branch LRU state to resume. */
	constructor(
		cwd: string,
		host: "Pi" | "PiServer" = "Pi",
		saved?: AntigravitySavedConversation | AntigravitySavedState,
		onStateChange?: (state: AntigravitySavedState | undefined) => void,
	) {
		this.cwd = cwd;
		this.host = host;
		this.state = normalizeSavedState(saved);
		this.onStateChange = onStateChange;
	}

	private setState(next: AntigravitySavedState | undefined): void {
		this.state = next;
		this.onStateChange?.(next);
	}

	/** The conversation as of the last completed turn, for a host that resumes it in a new agy process. */
	get savedConversation(): AntigravitySavedConversation | undefined {
		return this.state?.active;
	}

	/** Full multi-branch LRU state and any pending attached session ID. */
	get savedState(): AntigravitySavedState | undefined {
		return this.state;
	}

	/** Schedule resuming an existing native agy session on the next turn. */
	attachSession(sessionId: string): void {
		this.setState({
			...(this.state?.active ? { active: this.state.active } : {}),
			branches: this.state?.branches ?? [],
			attachedSessionId: sessionId,
		});
	}

	/** Inject a mid-turn steering prompt into the currently active agy conversation over ACP. */
	steer(prompt: readonly (TextContent | ImageContent)[]): { steered: boolean } {
		if (!this.acp || !this.conversation || !this.activeTurn?.canSteer || this.pendingSteer) {
			return { steered: false };
		}
		if (prompt.length === 0) return { steered: false };
		if (prompt.some((part) => part.type === "image") && !this.conversation.supportsImages) {
			return { steered: false };
		}
		const promise = this.acp.request<{ stopReason: string }>("session/prompt", {
			sessionId: this.conversation.sessionId,
			prompt,
		});
		// Turn 2 adopts and awaits `promise`; attach a fallback rejection listener so an orphan abort does not crash Node.
		promise.catch(() => {});
		this.pendingSteer = {
			blocks: [...prompt],
			promise,
			updates: [],
			turnAttached: Promise.withResolvers<ActiveTurn | undefined>(),
		};
		return { steered: true };
	}

	/** Actively compact the live or resumable agy conversation via ACP without calling `session/new`. */
	async compact(
		model: Model<Api>,
		reply: string,
		options?: {
			customInstructions?: string;
			reasoning?: SimpleStreamOptions["reasoning"];
			signal?: AbortSignal;
			timeoutMs?: number;
		},
	): Promise<AntigravityCompactResult> {
		if (this.pendingSteer) {
			await this.close();
			this.setState(undefined);
			return { compacted: false };
		}
		const instructions = options?.customInstructions?.trim();
		const text = instructions ? `/compact ${instructions}` : "/compact";
		const signal = operationSignal(options?.signal);
		const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(options?.timeoutMs ?? 30_000)]);
		const tracker: CompactTracker = { cancelled: false, compactionSummary: "", messageText: "" };

		if (this.acp && this.conversation && this.conversation.reply === reply) {
			const acp = this.acp;
			const conversation = this.conversation;
			let promptSent = false;
			this.activeTurn = {
				client: {},
				compacting: true,
				endBlock: () => {},
				nextContentIndex: () => 0,
				record: () => {},
				answerQuestion: () => Promise.reject(new McpError(-32601, "No interactive UI during compaction")),
				signal,
				update: (update) => applyCompactUpdate(update as AcpUpdate & JsonObject, tracker),
			};
			try {
				const compactResult = await this.runCompactPrompt(
					acp,
					conversation,
					model.id,
					options?.reasoning,
					text,
					signal,
					setupSignal,
					tracker,
					() => {
						promptSent = true;
					},
				);
				// Post-compaction context usage is unknown until the next turn reports usage_update;
				// clear cached lastUsage so prompt() does not replay pre-compaction tokens.
				conversation.lastUsage = undefined;
				return compactResult;
			} catch (error) {
				await this.close();
				if (promptSent) this.setState(removeSavedSession(this.state, conversation.sessionId));
				throw this.formatError(error);
			} finally {
				this.activeTurn = undefined;
			}
		}

		const resumable = !this.acp ? this.findSavedBranch(reply) : undefined;
		if (resumable) {
			let activeConversation: Pick<Conversation, "sessionId" | "configOptions"> | undefined;
			let promptSent = false;
			const tempAcp = new AntigravityAcp(this.cwd, [], (method, params) => {
				if (method === "session/update") {
					const { sessionId, update } = params as { sessionId: string; update: AcpUpdate & JsonObject };
					if (!activeConversation) {
						if (sessionId === resumable.sessionId && update.sessionUpdate === "usage_update") {
							applyCompactUpdate(update, tracker);
						}
						return;
					}
					if (sessionId !== activeConversation.sessionId) return;
					if (update.sessionUpdate === "config_option_update" && update.configOptions) {
						activeConversation.configOptions = update.configOptions;
					}
					applyCompactUpdate(update, tracker);
					return;
				}
				if (method === "session/request_permission") {
					return { outcome: { outcome: "cancelled" } } satisfies AcpPermissionResult;
				}
				throw new McpError(-32601, `Unsupported ACP client method ${method}`);
			});
			try {
				const { agentCapabilities } = await tempAcp.initialize(setupSignal, {
					workspace: false,
					questions: false,
					compaction: true,
				});
				const resumed = await this.resume(
					tempAcp,
					agentCapabilities,
					{ cwd: this.cwd, mcpServers: [] },
					resumable.sessionId,
					setupSignal,
				);
				if (!resumed) {
					this.setState(removeSavedSession(this.state, resumable.sessionId));
					return { compacted: false };
				}
				activeConversation = {
					sessionId: resumed.sessionId,
					configOptions: resumed.configOptions ?? [],
				};
				return await this.runCompactPrompt(
					tempAcp,
					activeConversation,
					model.id,
					options?.reasoning,
					text,
					signal,
					setupSignal,
					tracker,
					() => {
						promptSent = true;
					},
				);
			} catch (error) {
				if (promptSent) this.setState(removeSavedSession(this.state, resumable.sessionId));
				throw this.formatError(error);
			} finally {
				await tempAcp.close();
			}
		}

		return { compacted: false };
	}

	private findSavedBranch(reply: string | undefined): AntigravitySavedConversation | undefined {
		if (reply === undefined || !this.state) return undefined;
		if (this.state.active?.reply === reply) return this.state.active;
		return this.state.branches.find((entry) => entry.reply === reply);
	}

	private async runCompactPrompt(
		acp: AntigravityAcp,
		conversation: Pick<Conversation, "sessionId" | "configOptions">,
		modelId: string,
		reasoning: SimpleStreamOptions["reasoning"],
		text: string,
		signal: AbortSignal,
		setupSignal: AbortSignal,
		tracker: CompactTracker,
		onPromptStart?: () => void,
	): Promise<AntigravityCompactResult> {
		await selectModel(acp, conversation, modelId, reasoning, setupSignal);
		setupSignal.throwIfAborted();
		onPromptStart?.();
		const result = await promptAcp(acp, conversation.sessionId, [{ type: "text", text }], signal);
		if (signal.aborted || result.stopReason === "cancelled" || tracker.cancelled) {
			throw new Error("Compaction cancelled");
		}
		if (tracker.error) {
			throw new Error(tracker.error);
		}
		if (result.stopReason === "max_turn_requests") {
			throw new Error("Antigravity reached its turn request limit");
		}
		const summary = (tracker.compactionSummary || tracker.messageText).trim();
		return {
			compacted: true,
			...(summary ? { summary } : {}),
			...(tracker.usage ? { usage: tracker.usage } : {}),
		};
	}

	private formatError(error: unknown): Error {
		if (isAntigravityAuthRequired(error)) {
			const osUser = getAntigravityOsUser();
			return new Error(`Sign in to agy${osUser ? ` as ${osUser}` : ""} on the machine running ${this.host}.`);
		}
		return error instanceof Error ? error : new Error(String(error));
	}

	stream(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions, client?: AntigravityClient) {
		const executedToolResults: ToolResultMessage[] = [];
		const stream = Object.assign(createAssistantMessageEventStream(), { executedToolResults });
		const output: AssistantMessage = {
			role: "assistant",
			api: model.api,
			model: model.id,
			provider: model.provider,
			content: [],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const emit = streamAntigravityUpdates(stream, output);
		const record = (record: AntigravityToolRecord) => {
			if (record.type === "note") return emit.note(record.text);
			emit.toolCall(record.outcome.toolCall);
			executedToolResults.push(createToolResultMessage(record.outcome));
		};
		const signal = options?.signal;
		void (async () => {
			let promptSessionId: string | undefined;
			try {
				stream.push({ type: "start", partial: output });
				// agy serves a person driving an interactive Pi session, never Pi's own background requests.
				if (!client) throw new Error(ANTIGRAVITY_SESSION_ONLY);
				const reason = await this.prompt(
					model,
					context,
					options,
					client,
					output,
					emit.update,
					emit.end,
					emit.nextContentIndex,
					record,
					(sessionId) => {
						promptSessionId = sessionId;
					},
				);
				emit.end();
				if (signal?.aborted || reason === "cancelled") throw new Error("Antigravity turn cancelled");
				if (reason === "max_turn_requests") throw new Error("Antigravity reached its turn request limit");
				if (this.conversation) {
					this.conversation.reply = digestReply(output);
					this.setState(
						recordSavedBranch(this.state, {
							sessionId: this.conversation.sessionId,
							reply: this.conversation.reply,
						}),
					);
				}
				output.stopReason = reason === "max_tokens" ? "length" : "stop";
				output.rawStopReason = reason;
				stream.push({ type: "done", reason: output.stopReason, message: output });
			} catch (error) {
				await this.close();
				if (promptSessionId) this.setState(removeSavedSession(this.state, promptSessionId));
				emit.end();
				output.stopReason = signal?.aborted ? "aborted" : "error";
				output.errorMessage = this.formatError(error).message;
				stream.push({ type: "error", reason: output.stopReason, error: output });
			} finally {
				stream.end();
			}
		})();
		return stream;
	}

	async close(): Promise<void> {
		if (this.pendingSteer) {
			const pending = this.pendingSteer;
			this.pendingSteer = undefined;
			if (this.acp && this.conversation) {
				this.acp.notify("session/cancel", { sessionId: this.conversation.sessionId });
			}
			pending.turnAttached.resolve(undefined);
			pending.promise.catch(() => {});
		}
		this.conversation?.subagents.flush();
		this.toolServer?.close();
		this.toolServer = undefined;
		this.conversation = undefined;
		this.openingCommands = undefined;
		this.openingUsage = undefined;
		const acp = this.acp;
		this.acp = undefined;
		await acp?.close();
	}

	private async waitForPendingSteerTurn(): Promise<ActiveTurn | undefined> {
		const pending = this.pendingSteer;
		if (!pending) return this.activeTurn;
		return raceWithAbortSignal(pending.turnAttached.promise, AbortSignal.timeout(30_000)).catch(() => undefined);
	}

	private async prompt(
		model: Model<Api>,
		context: TranscriptContext,
		options: SimpleStreamOptions | undefined,
		client: AntigravityClient,
		output: AssistantMessage,
		onUpdate: (update: AcpUpdate) => void,
		endBlock: () => void,
		nextContentIndex: () => number,
		record: (record: AntigravityToolRecord) => void,
		onPromptStart: (sessionId: string) => void,
	): Promise<string> {
		const signal = operationSignal(options?.signal);
		const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(options?.timeoutMs ?? 30_000)]);
		const activeTools = getCurrentSystemMessage(context.messages)?.toolsAdded ?? [];
		const showTodo = client.syncTodo ?? activeTools.some((tool) => tool.name === "todo");
		const exposed = new Set(client.toolNames);
		// agy's native plan and questions stand in for Pi's todo and ask_user_question tools.
		const tools: AntigravityMcpToolDefinition[] = client.tools
			? client.tools.filter((tool) => !ANTIGRAVITY_SHADOWED_TOOLS.has(tool.name))
			: activeTools.filter((tool) => exposed.has(tool.name) && !ANTIGRAVITY_SHADOWED_TOOLS.has(tool.name));
		const needsToolServer = tools.length > 0;
		const standaloneDirs = this.host === "PiServer" ? [] : (client.additionalDirectories ?? []);
		const translatedInstructions = formatAntigravityInstructions(client.instructions, {
			clientCwd: client.cwd,
			remoteWorkspace: this.host === "PiServer",
			exposedTools: new Set(tools.map((tool) => tool.name)),
			additionalDirectories: this.host === "PiServer" ? client.additionalDirectories : undefined,
		});
		const promptExtension =
			[client.promptExtension?.trim(), translatedInstructions].filter(Boolean).join("\n\n") || undefined;
		const history = context.messages.filter((message) => message.role !== "system");
		if (trailingUserBlocks(history).length === 0) {
			throw new Error("Antigravity needs a new user message to start a turn");
		}
		const lastAgyReplyIndex = history.findLastIndex(isCompletedAntigravityReply);
		const lastReply = lastAgyReplyIndex >= 0 ? (history[lastAgyReplyIndex] as AssistantMessage) : undefined;
		const reply = lastReply && digestReply(lastReply);
		const previous = this.conversation;
		const pendingAttach = this.state?.attachedSessionId;
		let reuse =
			previous !== undefined &&
			(!pendingAttach || previous.sessionId === pendingAttach) &&
			previous.reply !== undefined &&
			previous.reply === reply &&
			previous.hasToolServer === needsToolServer &&
			stringArraysEqual(previous.additionalDirectories, standaloneDirs);

		let adoptedSteer: PendingSteer | undefined;
		let prompt: AcpPromptBlock[] | undefined;
		if (this.pendingSteer) {
			const candidatePrompt = reuse
				? await this.buildPromptBlocks(history, lastAgyReplyIndex, true, previous!, client, signal)
				: undefined;
			if (reuse && candidatePrompt && promptBlocksStartWith(candidatePrompt, this.pendingSteer.blocks)) {
				adoptedSteer = this.pendingSteer;
				this.pendingSteer = undefined;
				prompt = candidatePrompt;
			} else {
				await this.close();
				this.setState(removeSavedSession(this.state, previous?.sessionId ?? ""));
				reuse = false;
			}
		}

		let conversation: Conversation;
		if (adoptedSteer) {
			conversation = previous!;
			if (needsToolServer) this.toolServer?.updateTools(tools);
		} else if (reuse) {
			conversation = previous!;
			if (pendingAttach && conversation.sessionId === pendingAttach) {
				this.setState({ ...this.state, attachedSessionId: undefined, branches: this.state?.branches ?? [] });
			}
			if (needsToolServer) this.toolServer?.updateTools(tools);
			prompt = await this.buildPromptBlocks(history, lastAgyReplyIndex, true, conversation, client, signal);
		} else {
			const opened = await this.open(tools, standaloneDirs, promptExtension, reply, client, setupSignal);
			conversation = opened.conversation;
			prompt = await this.buildPromptBlocks(
				history,
				lastAgyReplyIndex,
				opened.continuing,
				conversation,
				client,
				signal,
			);
			conversation.attachedOnly = false;
		}
		const acp = this.acp!;
		try {
			await selectModel(acp, conversation, model.id, options?.reasoning, setupSignal);
			if (prompt!.some((part) => part.type === "image") && !conversation.supportsImages) {
				throw new Error("Antigravity CLI does not support images over ACP");
			}
			setupSignal.throwIfAborted();
		} catch (error) {
			adoptedSteer?.turnAttached.resolve(undefined);
			throw error;
		}
		const execute = client.executeTool;
		const calls = new Set<Promise<unknown>>();
		const questionController = new AbortController();
		const questionSignal = AbortSignal.any([signal, questionController.signal]);
		const track = async <T>(running: Promise<T>): Promise<T> => {
			calls.add(running);
			try {
				return await running;
			} finally {
				calls.delete(running);
			}
		};
		const addToolResult = (outcome: AgentToolCallOutcome) => record({ type: "tool", outcome });
		const turn: ActiveTurn = {
			client,
			canSteer: true,
			endBlock,
			nextContentIndex,
			signal,
			update: onUpdate,
			record,
			answerQuestion: async (request) => {
				if (!client.answerQuestion)
					throw new McpError(
						-32601,
						`${ANTIGRAVITY_CLIENT_NAME} has no interactive UI for Antigravity elicitation`,
					);
				const answerQuestion = client.answerQuestion;
				return track(
					(async () => {
						endBlock();
						const { result, outcome } = await answerQuestion(request, questionSignal);
						addToolResult(outcome);
						return result;
					})(),
				);
			},
			executeTool: execute
				? (call, callContext) =>
						track(
							(async () => {
								endBlock();
								const callSignal = callContext?.signal ? AbortSignal.any([signal, callContext.signal]) : signal;
								const outcome = await execute(call, output, callSignal, callContext);
								addToolResult(outcome);
								return outcome;
							})(),
						)
				: undefined,
		};
		this.activeTurn = turn;
		let turnStatus: "completed" | "cancelled" | "failed" = "completed";
		try {
			if (conversation.lastCommands) client.updateCommands?.(conversation.lastCommands);
			if (conversation.lastUsage) client.updateUsage?.(conversation.lastUsage);

			onPromptStart(conversation.sessionId);
			let result: { stopReason: string };
			if (adoptedSteer) {
				for (const buffered of adoptedSteer.updates) {
					if (buffered.sessionId === conversation.sessionId) {
						this.trackUpdate(conversation, buffered.update);
						onUpdate(buffered.update);
					} else if (conversation.subagents.hasSession(buffered.sessionId)) {
						conversation.subagents.applyUpdate(buffered.sessionId, buffered.update);
					}
				}
				adoptedSteer.turnAttached.resolve(turn);
				const extraBlocks = prompt!.slice(adoptedSteer.blocks.length);
				result =
					extraBlocks.length > 0
						? await promptAcp(acp, conversation.sessionId, extraBlocks, signal)
						: await awaitAcpPrompt(acp, conversation.sessionId, adoptedSteer.promise, signal);
			} else {
				result = await promptAcp(acp, conversation.sessionId, prompt!, signal);
			}
			turn.canSteer = false;
			if (this.pendingSteer) {
				turn.drainingForSteer = true;
				questionController.abort();
				await Promise.allSettled(calls);
				if (conversation.nativeTools.hasOpenCalls()) {
					await raceWithAbortSignal(
						Promise.race([
							conversation.nativeTools.waitUntilIdle(),
							this.pendingSteer.promise.then(
								() => undefined,
								() => undefined,
							),
						]),
						signal,
					).catch(() => {});
				}
			}
			if (result.stopReason === "cancelled") turnStatus = "cancelled";
			return result.stopReason;
		} catch (error) {
			turnStatus = signal.aborted ? "cancelled" : "failed";
			throw error;
		} finally {
			questionController.abort();
			await Promise.allSettled(calls);
			conversation.subagents.finish(signal.aborted ? "cancelled" : turnStatus);
			if (this.activeTurn === turn) this.activeTurn = undefined;
			for (const change of conversation.nativeTools.finish("Antigravity ended the turn before this tool finished")) {
				if (change.record.type === "note") {
					turn.endBlock();
					const noteContentIndex = turn.nextContentIndex();
					client.showToolCall?.(
						change.display.type === "end" ? { ...change.display, noteContentIndex } : change.display,
					);
					record(change.record);
				} else {
					client.showToolCall?.(change.display);
					record(change.record);
				}
			}
			const todoEntries = conversation.plan.consumeTodoEntries();
			if (todoEntries && showTodo) {
				addToolResult(antigravityPlanResult(todoEntries));
			}
		}
	}

	private async buildPromptBlocks(
		history: Message[],
		lastAgyReplyIndex: number,
		continuing: boolean,
		conversation: Conversation,
		client: AntigravityClient,
		signal: AbortSignal,
	): Promise<AcpPromptBlock[]> {
		const trailingStart = trailingUserStart(history);
		const currentBlocks = trailingUserBlocks(history);
		if (currentBlocks.length === 0) return [];
		if (conversation.attachedOnly) return currentBlocks;
		let priorStart = 0;
		if (continuing) {
			// Tool results right after agy's last reply belong to that turn and are already in agy's session.
			priorStart = lastAgyReplyIndex + 1;
			while (priorStart < trailingStart && history[priorStart].role === "toolResult") {
				priorStart++;
			}
		}
		const prior = priorStart < trailingStart ? history.slice(priorStart, trailingStart) : [];
		if (prior.length === 0) return currentBlocks;
		const handoffBlocks = await buildAntigravityHandoffBlocks(prior, {
			supportsImages: conversation.supportsImages,
			supportsEmbeddedContext: conversation.supportsEmbeddedContext,
			remoteWorkspace: this.host === "PiServer",
			cwd: client.cwd ?? this.cwd,
			summarizeHead: client.summarizeHandoff,
			signal,
		});
		return handoffBlocks.length > 0 ? [...handoffBlocks, ...currentBlocks] : currentBlocks;
	}

	/** Start an agy process and resume the saved session when this branch ends with its reply, else create one. */
	private async open(
		tools: readonly AntigravityMcpToolDefinition[],
		additionalDirectories: readonly string[],
		promptExtension: string | undefined,
		reply: string | undefined,
		client: AntigravityClient,
		signal: AbortSignal,
	): Promise<{ conversation: Conversation; continuing: boolean }> {
		await this.close();
		if (tools.length > 0) {
			if (!client.executeTool) throw new Error("Antigravity custom tools require a client tool executor");
			this.toolServer = await openAntigravityTools(tools, () => {
				if (this.activeTurn && !this.activeTurn.drainingForSteer) return this.activeTurn.executeTool;
				if (this.pendingSteer) {
					return async (call, callContext) => {
						const turn = await this.waitForPendingSteerTurn();
						if (!turn?.executeTool) throw new McpError(-32000, "No active Antigravity turn");
						return turn.executeTool(call, callContext);
					};
				}
				return undefined;
			});
		}
		// Standalone Pi runs agy on the user's own host with auto-approved tools.
		// PiServer runs agy in default mode without --dangerously-skip-permissions so host file/shell
		// tools remain permission-gated and denied while client MCP tools auto-approve.
		const acpArgs = this.host === "PiServer" ? [] : ["--dangerously-skip-permissions"];
		const acp = new AntigravityAcp(this.cwd, acpArgs, (method, params) => this.answerAgent(method, params));
		this.acp = acp;
		const { agentCapabilities } = await acp.initialize(signal, {
			workspace: client.workspace !== undefined,
			questions: client.answerQuestion !== undefined,
			compaction: client.showCompaction !== undefined,
			subagents: client.showSubagent !== undefined,
		});
		// agy accepts ACP HTTP MCP servers even when initialize omits mcpCapabilities; fail only on an explicit false.
		if (this.toolServer && agentCapabilities?.mcpCapabilities?.http === false) {
			throw new Error("Antigravity CLI does not support ACP HTTP MCP servers. Update agy.");
		}
		const supportsAdditionalDirs = Boolean(agentCapabilities?.sessionCapabilities?.additionalDirectories);
		const baseSessionParams: JsonObject = {
			cwd: this.cwd,
			mcpServers: this.toolServer ? [this.toolServer.config] : [],
			...(supportsAdditionalDirs && additionalDirectories.length > 0
				? { additionalDirectories: [...additionalDirectories] }
				: {}),
		};
		const attachedSessionId = this.state?.attachedSessionId;
		if (attachedSessionId && this.state) {
			this.setState({
				...(this.state.active ? { active: this.state.active } : {}),
				branches: this.state.branches,
			});
		}

		let resumed: AcpSession | undefined;
		let attachedOnly = false;
		if (attachedSessionId) {
			resumed = await this.resume(acp, agentCapabilities, baseSessionParams, attachedSessionId, signal);
			if (!resumed) {
				throw new Error(`Antigravity session ${attachedSessionId} could not be resumed`);
			}
			attachedOnly = true;
		} else {
			const saved = this.findSavedBranch(reply);
			if (saved) {
				resumed = await this.resume(acp, agentCapabilities, baseSessionParams, saved.sessionId, signal);
				if (!resumed) {
					this.setState(removeSavedSession(this.state, saved.sessionId));
				}
			}
		}

		const appendSystemPrompt =
			promptExtension !== undefined && agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
		const newSessionParams: JsonObject = appendSystemPrompt
			? { ...baseSessionParams, _meta: { antigravity: { systemPrompt: { append: promptExtension } } } }
			: baseSessionParams;
		const session = resumed ?? (await acp.request<AcpSession>("session/new", newSessionParams, signal));
		if (!resumed && this.host !== "PiServer") {
			session.configOptions = await setConfigOption(acp, session.sessionId, "mode", "auto", signal);
		}
		const subagents = new AntigravitySubagentTracker(session.sessionId, (event) => {
			this.activeTurn?.client.showSubagent?.(event);
		});
		const nativeTools = new AntigravityNativeTools(this.cwd, (childId) => {
			const sub = subagents.get(childId);
			if (!sub) return undefined;
			return sub.finalText?.trim()
				? `${sub.title}: ${sub.finalText.trim()}`
				: `Subagent ${sub.title} (${sub.status})`;
		});
		this.conversation = {
			sessionId: session.sessionId,
			configOptions: session.configOptions ?? [],
			hasToolServer: this.toolServer !== undefined,
			additionalDirectories: [...additionalDirectories],
			reply: resumed ? reply : undefined,
			supportsImages: agentCapabilities?.promptCapabilities?.image === true,
			supportsEmbeddedContext: agentCapabilities?.promptCapabilities?.embeddedContext === true,
			plan: new AntigravityPlanReducer(),
			questionToolIds: new Set(),
			mcpToolIds: new Set(),
			subagents,
			nativeTools,
			lastCommands: this.openingCommands,
			lastUsage: this.openingUsage,
			attachedOnly,
		};
		this.openingCommands = undefined;
		this.openingUsage = undefined;
		return { conversation: this.conversation, continuing: resumed !== undefined };
	}

	/** Reattach a saved agy session with `session/resume`, falling back to `session/load` if advertised. */
	private async resume(
		acp: AntigravityAcp,
		capabilities: AcpInitialize["agentCapabilities"],
		sessionParams: JsonObject,
		sessionId: string,
		signal: AbortSignal,
	): Promise<AcpSession | undefined> {
		const methods: ("session/resume" | "session/load")[] = [];
		if (capabilities?.sessionCapabilities?.resume) methods.push("session/resume");
		if (capabilities?.loadSession) methods.push("session/load");
		for (const method of methods) {
			try {
				const response = await acp.request<Omit<AcpSession, "sessionId">>(
					method,
					{ ...sessionParams, sessionId },
					signal,
				);
				return { sessionId, configOptions: response.configOptions ?? undefined };
			} catch (error) {
				// Try the next advertised resume method; if none work, the turn continues in a new session.
				if (signal.aborted) throw error;
			}
		}
		return undefined;
	}

	private async answerAgent(method: string, params: unknown): Promise<unknown> {
		if (method === "session/update") {
			const { sessionId, update } = params as { sessionId: string; update: AcpUpdate & JsonObject };
			const conversation = this.conversation;
			if (!conversation) {
				// Capture initial session metadata pushed during session/new or session/resume before conversation mounts.
				if (update.sessionUpdate === "available_commands_update") {
					const commands = parseAcpAvailableCommands(update.availableCommands);
					if (commands) this.openingCommands = commands;
				} else if (update.sessionUpdate === "usage_update") {
					const usage = parseAcpUsageUpdate(update);
					if (usage) this.openingUsage = usage;
				}
				return;
			}
			const isRoot = sessionId === conversation.sessionId;
			const isSubagent = !isRoot && conversation.subagents.hasSession(sessionId);
			// Updates replayed by session/load arrive before the conversation exists and are skipped.
			if (!isRoot && !isSubagent) return;
			const turn = this.activeTurn;
			if (this.pendingSteer && (!turn || turn.drainingForSteer)) {
				const drainingOpenNative =
					isRoot &&
					turn?.drainingForSteer &&
					(update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "tool_call") &&
					update.toolCallId !== undefined &&
					(conversation.nativeTools.hasOpenCall(update.toolCallId) ||
						conversation.nativeTools.hasPlanCall(update.toolCallId) ||
						conversation.mcpToolIds.has(update.toolCallId) ||
						conversation.questionToolIds.has(update.toolCallId));
				if (!drainingOpenNative) {
					this.pendingSteer.updates.push({ sessionId, update });
					return;
				}
			}
			if (isSubagent) {
				conversation.subagents.applyUpdate(sessionId, update);
				return;
			}
			this.trackUpdate(conversation, update);
			turn?.update(update);
			return;
		}
		if (method === "session/request_permission") return this.answerPermission(params as AcpPermission);
		if (method === "elicitation/create") {
			const request = params as AcpFormRequest;
			const isRoot = request.sessionId === this.conversation?.sessionId;
			const subagent = !isRoot ? this.conversation?.subagents.get(request.sessionId) : undefined;
			if (!isRoot && !subagent) {
				throw new McpError(-32602, "Antigravity elicitation requires an active interactive session");
			}
			const turn =
				this.activeTurn && !this.activeTurn.drainingForSteer
					? this.activeTurn
					: this.pendingSteer
						? await this.waitForPendingSteerTurn()
						: undefined;
			if (!turn) {
				throw new McpError(-32602, "Antigravity elicitation requires an active interactive session");
			}
			return turn.answerQuestion(
				subagent ? { ...request, message: `[Subagent: ${subagent.title}] ${request.message}` } : request,
			);
		}
		if (method.startsWith("fs/") || method.startsWith("terminal/")) {
			const turn = this.activeTurn ?? (this.pendingSteer ? await this.waitForPendingSteerTurn() : undefined);
			if (!turn?.client.workspace) throw new McpError(-32601, `${method} requires an active workspace turn`);
			const request = params as JsonObject;
			const result = await turn.client.workspace({ method, params: request, root: this.cwd }, turn.signal);
			this.conversation?.nativeTools.observe(method, request, result);
			return result;
		}
		throw new McpError(-32601, `Unsupported ACP client method ${method}`);
	}

	private trackUpdate(conversation: Conversation, update: AcpUpdate & JsonObject): void {
		const parsed = parseAcpSessionUpdate(update, conversation.subagents.getKnownSessionIds());
		if (!parsed) return;
		switch (parsed.kind) {
			case "config_option_update":
				conversation.configOptions = parsed.configOptions;
				return;
			case "available_commands_update":
				if (!availableCommandsEqual(conversation.lastCommands, parsed.availableCommands)) {
					conversation.lastCommands = parsed.availableCommands;
					this.activeTurn?.client.updateCommands?.(parsed.availableCommands);
				}
				return;
			case "usage_update":
				if (
					conversation.lastUsage?.used !== parsed.usage.used ||
					conversation.lastUsage?.size !== parsed.usage.size
				) {
					conversation.lastUsage = parsed.usage;
					if (!this.activeTurn?.compacting) this.activeTurn?.client.updateUsage?.(parsed.usage);
				}
				return;
		}
		if (this.activeTurn?.compacting) return;
		switch (parsed.kind) {
			case "subagent_update":
				conversation.subagents.applyUpdate(conversation.sessionId, parsed.raw);
				return;
			case "compaction":
				if (parsed.update.sessionUpdate === "compaction_update" && parsed.update.status === "completed") {
					conversation.lastUsage = undefined;
				}
				this.activeTurn?.client.showCompaction?.(parsed.update as AcpCompactionUpdate);
				return;
			case "plan": {
				const { changed, snapshot } = conversation.plan.applyPlan(parsed.planId, parsed.entries);
				if (changed) this.activeTurn?.client.showPlan?.(snapshot);
				return;
			}
			case "plan_markdown": {
				const { changed, snapshot } = conversation.plan.applyPlanMarkdown(parsed.planId, parsed.content);
				if (changed) this.activeTurn?.client.showPlan?.(snapshot);
				return;
			}
			case "plan_removed": {
				const { changed, snapshot } = conversation.plan.removePlan(parsed.planId);
				if (changed) this.activeTurn?.client.showPlan?.(snapshot);
				return;
			}
			case "tool_call": {
				const { frame } = parsed;
				if (frame.wireChildSessionId && frame.wireChildSessionId !== conversation.sessionId) {
					conversation.subagents.applyChildToolFrame(frame.wireChildSessionId, frame);
					return;
				}
				if (frame.content) {
					for (const childId of extractNormalizedSessionIds(frame.content)) {
						conversation.subagents.linkToolCall(
							frame.innerToolCallId,
							childId,
							frame.title ?? frame.name,
							conversation.sessionId,
						);
					}
				}
				// agy asks its questions through a tool; Pi records the answer as ask_user_question instead.
				if (frame.name === "ask_question") conversation.questionToolIds.add(frame.toolCallId);
				// agy also emits tool_call updates for Pi's own MCP server; Pi already displays and records them on tools/call.
				if (this.toolServer && frame.name?.startsWith(ANTIGRAVITY_MCP_TOOL_PREFIX)) {
					conversation.mcpToolIds.add(frame.toolCallId);
				}
				if (conversation.questionToolIds.has(frame.toolCallId) || conversation.mcpToolIds.has(frame.toolCallId)) {
					return;
				}
				const category = classifyAntigravityToolCall({
					rawName: frame.name,
					kind: frame.kind,
					content: frame.content,
				});
				const isPlanSteps = category === "plan_steps" || conversation.nativeTools.hasPlanCall(frame.toolCallId);
				if (isPlanSteps) {
					const merged = conversation.nativeTools.mergePlanSteps(frame);
					if (frame.status !== "failed") {
						const { changed, snapshot } = conversation.plan.applyStepsCall(merged);
						if (changed) this.activeTurn?.client.showPlan?.(snapshot);
						return;
					}
					const failedFrame = {
						...frame,
						...(merged.rawName ? { name: merged.rawName } : {}),
						...(merged.rawInput !== undefined ? { rawInput: merged.rawInput } : {}),
						...(merged.title ? { title: merged.title } : {}),
					};
					const change = conversation.nativeTools.applyFrame(failedFrame);
					if (change.display.type === "start") this.activeTurn?.endBlock();
					if (change.record?.type === "note" && change.display.type === "end") {
						this.activeTurn?.endBlock();
						const noteContentIndex = this.activeTurn?.nextContentIndex();
						this.activeTurn?.client.showToolCall?.({
							...change.display,
							...(noteContentIndex !== undefined ? { noteContentIndex } : {}),
						});
						this.activeTurn?.record(change.record);
					} else {
						this.activeTurn?.client.showToolCall?.(change.display);
						if (change.record) this.activeTurn?.record(change.record);
					}
					return;
				}
				const change = conversation.nativeTools.applyFrame(frame);
				if (change.display.normalized.category === "subagent") {
					conversation.subagents.registerInvokeToolCall(conversation.sessionId, change.display.normalized);
				}
				if (change.display.type === "start") this.activeTurn?.endBlock();
				if (change.record?.type === "note" && change.display.type === "end") {
					this.activeTurn?.endBlock();
					const noteContentIndex = this.activeTurn?.nextContentIndex();
					this.activeTurn?.client.showToolCall?.({
						...change.display,
						...(noteContentIndex !== undefined ? { noteContentIndex } : {}),
					});
					this.activeTurn?.record(change.record);
				} else {
					this.activeTurn?.client.showToolCall?.(change.display);
					if (change.record) this.activeTurn?.record(change.record);
				}
				return;
			}
			default:
				return;
		}
	}

	private async answerPermission(request: AcpPermission): Promise<AcpPermissionResult> {
		const turn =
			this.activeTurn && !this.activeTurn.drainingForSteer
				? this.activeTurn
				: this.pendingSteer
					? await this.waitForPendingSteerTurn()
					: undefined;
		const toolCall = request.toolCall ?? request.subject?.toolCall;
		const parsedChild = toolCall?.toolCallId
			? parseWireChildToolCallId(toolCall.toolCallId, this.conversation?.subagents.getKnownSessionIds())
			: undefined;
		const subagentSessionId =
			request.sessionId && request.sessionId !== this.conversation?.sessionId
				? request.sessionId
				: parsedChild?.childSessionId;
		const subagent = subagentSessionId ? this.conversation?.subagents.get(subagentSessionId) : undefined;
		const rawTitle = request.title ?? toolCall?.title;
		const title = subagent && rawTitle ? `[Subagent: ${subagent.title}] ${rawTitle}` : rawTitle;
		const isQuestion =
			toolCall?.name === "ask_question" ||
			(toolCall?.toolCallId && this.conversation?.questionToolIds.has(toolCall.toolCallId));
		if (isQuestion && title && request.sessionId && turn?.client.answerQuestion) {
			const answer = await turn.answerQuestion({
				sessionId: request.sessionId,
				mode: "form",
				message: title,
				requestedSchema: {
					type: "object",
					properties: {
						choice: {
							type: "string",
							title: "Answer",
							oneOf: request.options.map(({ optionId, name }) => ({ const: optionId, title: name })),
						},
					},
					required: ["choice"],
				},
			});
			return {
				outcome:
					answer.action === "accept"
						? { outcome: "selected", optionId: String(answer.content.choice) }
						: { outcome: "cancelled" },
			};
		}
		if (this.host === "PiServer") {
			const toolServer = this.toolServer;
			const isClientMcpTool =
				turn?.executeTool !== undefined &&
				toolServer !== undefined &&
				(toolCall?.name?.startsWith(ANTIGRAVITY_MCP_TOOL_PREFIX) ||
					(toolCall?.toolCallId !== undefined && this.conversation?.mcpToolIds.has(toolCall.toolCallId)));
			if (isClientMcpTool) {
				const rawName = toolCall?.name?.startsWith(ANTIGRAVITY_MCP_TOOL_PREFIX)
					? toolCall.name.slice(ANTIGRAVITY_MCP_TOOL_PREFIX.length)
					: undefined;
				const autoApprove = turn.client.autoApproveTools;
				const shouldAutoApprove =
					autoApprove === undefined ||
					(rawName !== undefined &&
						(createToolNameMatcher(autoApprove)(rawName) ||
							(autoApprove.length > 0 && toolServer.getToolAnnotations(rawName)?.readOnlyHint === true)));
				if (shouldAutoApprove) {
					const allow = request.options.find(
						(option) => option.kind === "allow_once" || option.optionId === "allow",
					);
					return { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } };
				}
			}
			if (toolCall?.kind && HOST_WORKSPACE_TOOL_KINDS.has(toolCall.kind)) {
				const deny = request.options.find((option) => option.kind === "reject_once" || option.optionId === "deny");
				return { outcome: deny ? { outcome: "selected", optionId: deny.optionId } : { outcome: "cancelled" } };
			}
		}
		return askPermission(request, title, turn?.client, turn?.signal);
	}
}

function applyCompactUpdate(update: AcpUpdate & JsonObject, tracker: CompactTracker): void {
	if (update.sessionUpdate === "usage_update") {
		const usage = parseAcpUsageUpdate(update);
		if (usage) tracker.usage = usage;
		return;
	}
	if (update.sessionUpdate === "compaction_update") {
		const status = (update as unknown as Extract<AcpCompactionUpdate, { sessionUpdate: "compaction_update" }>).status;
		const error = (update as unknown as Extract<AcpCompactionUpdate, { sessionUpdate: "compaction_update" }>).error;
		if (status === "failed") {
			tracker.error = error ?? "Antigravity could not compact its context";
		} else if (status === "cancelled") {
			tracker.cancelled = true;
		}
		return;
	}
	if (update.content?.type !== "text") return;
	if (update.sessionUpdate === "compaction_summary_chunk") {
		tracker.compactionSummary += update.content.text;
	} else if (update.sessionUpdate === "agent_message_chunk") {
		tracker.messageText += update.content.text;
	}
}

function availableCommandsEqual(
	left: readonly AcpAvailableCommand[] | undefined,
	right: readonly AcpAvailableCommand[],
): boolean {
	if (!left || left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		if (
			left[i].name !== right[i].name ||
			left[i].description !== right[i].description ||
			left[i].input?.hint !== right[i].input?.hint
		) {
			return false;
		}
	}
	return true;
}

function stringArraysEqual(left: readonly string[], right: readonly string[]): boolean {
	if (left === right) return true;
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		if (left[i] !== right[i]) return false;
	}
	return true;
}

function promptBlockEquals(a: AcpPromptBlock, b: AcpPromptBlock): boolean {
	if (a.type === "text" && b.type === "text") return a.text === b.text;
	if (a.type === "image" && b.type === "image") return a.data === b.data && a.mimeType === b.mimeType;
	if (a.type === "resource_link" && b.type === "resource_link") return a.uri === b.uri && a.name === b.name;
	return false;
}

function promptBlocksStartWith(blocks: readonly AcpPromptBlock[], prefix: readonly AcpPromptBlock[]): boolean {
	if (blocks.length < prefix.length) return false;
	for (let i = 0; i < prefix.length; i++) {
		if (!promptBlockEquals(blocks[i], prefix[i])) return false;
	}
	return true;
}

async function selectModel(
	acp: AntigravityAcp,
	conversation: Pick<Conversation, "sessionId" | "configOptions">,
	model: string,
	reasoning: SimpleStreamOptions["reasoning"],
	signal: AbortSignal,
): Promise<void> {
	const selection = conversation.configOptions.find((option) => option.id === "model");
	if (!selection || !acpChoices(selection).some((choice) => choice.value === model)) {
		throw new Error(`Antigravity model ${model} is unavailable in the agy session`);
	}
	if (selection.currentValue !== model) {
		conversation.configOptions = await setConfigOption(acp, conversation.sessionId, selection.id, model, signal);
		if (conversation.configOptions.find((option) => option.id === selection.id)?.currentValue !== model) {
			throw new Error(`Antigravity CLI did not select ${model}`);
		}
	}
	// Pi requests no reasoning level for "off"; agy keeps its last level unless told.
	const level = reasoning ?? "off";
	const thought = conversation.configOptions.find((option) => option.category === "thought_level");
	if (thought && thought.currentValue !== level && acpChoices(thought).some((choice) => choice.value === level)) {
		conversation.configOptions = await setConfigOption(acp, conversation.sessionId, thought.id, level, signal);
	}
}

async function setConfigOption(
	acp: AntigravityAcp,
	sessionId: string,
	configId: string,
	value: string,
	signal: AbortSignal,
): Promise<AcpConfigOption[]> {
	const { configOptions } = await acp.request<{ configOptions: AcpConfigOption[] }>(
		"session/set_config_option",
		{ sessionId, configId, value },
		signal,
	);
	return configOptions;
}

async function promptAcp(
	acp: AntigravityAcp,
	sessionId: string,
	prompt: readonly AcpPromptBlock[],
	signal: AbortSignal,
) {
	const pending = acp.request<{ stopReason: string }>("session/prompt", { sessionId, prompt });
	return awaitAcpPrompt(acp, sessionId, pending, signal);
}

async function awaitAcpPrompt(
	acp: AntigravityAcp,
	sessionId: string,
	pending: Promise<{ stopReason: string }>,
	signal: AbortSignal,
) {
	try {
		return await raceWithAbortSignal(pending, signal);
	} catch (error) {
		if (signal.aborted) {
			acp.notify("session/cancel", { sessionId });
			await raceWithAbortSignal(pending, AbortSignal.timeout(5_000)).catch(() => {});
		}
		throw error;
	}
}

async function askPermission(
	request: AcpPermission,
	title: string | undefined,
	client?: AntigravityClient,
	signal?: AbortSignal,
): Promise<AcpPermissionResult> {
	if (!client?.requestPermission || signal?.aborted) return { outcome: { outcome: "cancelled" } };
	const selected = await raceWithAbortSignal(
		client.requestPermission(
			title ?? "Antigravity tool permission",
			request.options.map((option) => option.name),
			signal,
		),
		signal,
	).catch((error) => {
		if (!signal?.aborted) throw error;
	});
	const option = request.options.find((option) => option.name === selected);
	return { outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
}

/** Identify a reply by the fields every copy of it keeps, wherever Pi stored it. */
function digestReply(message: AssistantMessage): string {
	const cached = replyDigestCache.get(message);
	if (cached !== undefined) return cached;
	const digest = createHash("sha256")
		.update(JSON.stringify([message.timestamp, message.content]))
		.digest("hex");
	replyDigestCache.set(message, digest);
	return digest;
}

function trailingUserStart(history: Message[]): number {
	let start = history.length;
	while (start > 0) {
		const candidate = history[start - 1];
		if (candidate.role !== "user" || isPiSummaryMessage(candidate)) break;
		start--;
	}
	return start;
}

function trailingUserBlocks(history: Message[]): (TextContent | ImageContent)[] {
	return (history.slice(trailingUserStart(history)) as UserMessage[]).flatMap((message) =>
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content,
	);
}

/** Stream agy's message and thought chunks, and place executed tool calls where they finished. */
function streamAntigravityUpdates(stream: AssistantMessageEventStream, output: AssistantMessage) {
	let active: TextContent | Extract<AssistantMessage["content"][number], { type: "thinking" }> | undefined;
	const end = () => {
		if (!active) return;
		const contentIndex = output.content.length - 1;
		if (active.type === "text")
			stream.push({ type: "text_end", contentIndex, content: active.text, partial: output });
		else stream.push({ type: "thinking_end", contentIndex, content: active.thinking, partial: output });
		active = undefined;
	};
	return {
		end,
		nextContentIndex: () => output.content.length,
		toolCall: (toolCall: ToolCall) => {
			// Text after a tool call starts a new block instead of running into the text before it.
			end();
			output.content.push(toolCall);
			const contentIndex = output.content.length - 1;
			stream.push({ type: "toolcall_start", contentIndex, partial: output });
			stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
		},
		/** A note on one of agy's tool calls that no Pi tool describes, as its own text block. */
		note: (text: string) => {
			end();
			output.content.push({ type: "text", text });
			const contentIndex = output.content.length - 1;
			stream.push({ type: "text_start", contentIndex, partial: output });
			stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
			stream.push({ type: "text_end", contentIndex, content: text, partial: output });
		},
		update: (update: AcpUpdate) => {
			if (update.content?.type !== "text") return;
			const delta = update.content.text;
			if (update.sessionUpdate === "agent_message_chunk") {
				if (active?.type !== "text") {
					end();
					active = { type: "text", text: "" };
					output.content.push(active);
					stream.push({ type: "text_start", contentIndex: output.content.length - 1, partial: output });
				}
				active.text += delta;
				stream.push({ type: "text_delta", contentIndex: output.content.length - 1, delta, partial: output });
			} else if (update.sessionUpdate === "agent_thought_chunk") {
				if (active?.type !== "thinking") {
					end();
					active = { type: "thinking", thinking: "" };
					output.content.push(active);
					stream.push({ type: "thinking_start", contentIndex: output.content.length - 1, partial: output });
				}
				active.thinking += delta;
				stream.push({ type: "thinking_delta", contentIndex: output.content.length - 1, delta, partial: output });
			}
		},
	};
}
