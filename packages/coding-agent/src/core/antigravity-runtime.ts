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
	type AcpConfigOption,
	type AcpInitialize,
	type AcpSession,
	ANTIGRAVITY_CLIENT_NAME,
	ANTIGRAVITY_PROVIDER,
	AntigravityAcp,
	acpChoices,
	getAntigravityOsUser,
	isAntigravityAuthRequired,
} from "./antigravity-acp.ts";
import { type AntigravityInstructions, formatAntigravityInstructions } from "./antigravity-instructions.ts";
import {
	type AcpFormRequest,
	type AcpPlanEntry,
	type answerAntigravityQuestion,
	antigravityPlanResult,
} from "./antigravity-interactions.ts";
import {
	type AcpToolCallUpdate,
	AntigravityNativeTools,
	type AntigravityToolDisplay,
	type AntigravityToolRecord,
} from "./antigravity-native-tools.ts";
import { type AntigravityToolExecutor, openAntigravityTools } from "./antigravity-tools.ts";
import type { AntigravityWorkspaceRequest } from "./antigravity-workspace.ts";
import { BRANCH_SUMMARY_PREFIX, COMPACTION_SUMMARY_PREFIX } from "./messages.ts";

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
	entries?: AcpPlanEntry[];
	plan?: { planId: string } & ({ type: "items"; entries: AcpPlanEntry[] } | { type: "markdown"; content: string });
	planId?: string;
	toolCallId?: string;
	name?: string;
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
	) => ReturnType<AntigravityToolExecutor>;
	requestPermission?: (title: string, options: string[], signal?: AbortSignal) => Promise<string | undefined>;
	answerQuestion?: (request: AcpFormRequest, signal: AbortSignal) => ReturnType<typeof answerAntigravityQuestion>;
	/** Show one of agy's own tool calls while it runs, as the Pi tool call it maps to. */
	showToolCall?: (display: AntigravityToolDisplay) => void;
	/** Show a compaction agy makes of its own context. */
	showCompaction?: (update: AcpCompactionUpdate) => void;
	/** Serve agy's `fs/*` and `terminal/*` requests in the Pi workspace. */
	workspace?: (request: AntigravityWorkspaceRequest, signal: AbortSignal) => Promise<unknown>;
	/** Pi tools agy may call over MCP. */
	toolNames?: readonly string[];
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
	/** Digest of the prompt extension active when the session was created, if any. */
	promptExtension?: string;
}

/** Result of an active manual compaction request on the session's agy conversation. */
export interface AntigravityCompactResult {
	compacted: boolean;
	summary?: string;
}

/** Return the digest for the latest Antigravity assistant reply in `messages`. */
export function latestAntigravityReplyDigest(messages: readonly Message[]): string | undefined {
	const lastReply = messages.findLast(
		(message): message is AssistantMessage =>
			message.role === "assistant" && message.provider === ANTIGRAVITY_PROVIDER,
	);
	return lastReply ? digestReply(lastReply) : undefined;
}

interface Conversation {
	sessionId: string;
	configOptions: AcpConfigOption[];
	toolDefinitions: string;
	promptExtension: string | undefined;
	promptExtensionHash: string | undefined;
	/** Digest of agy's latest reply in this session; undefined before its first completed turn. */
	reply: string | undefined;
	supportsImages: boolean;
	plans: Map<string | null, AcpPlanEntry[]>;
	planChanged: boolean;
	questionToolIds: Set<string>;
	mcpToolIds: Set<string>;
	nativeTools: AntigravityNativeTools;
}

interface ActiveTurn {
	client: AntigravityClient;
	endBlock(): void;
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
	blocks: readonly (TextContent | ImageContent)[];
	promise: Promise<{ stopReason: string }>;
	updates: (AcpUpdate & JsonObject)[];
	turnAttached: PromiseWithResolvers<ActiveTurn | undefined>;
}

interface CompactTracker {
	error?: string;
	cancelled: boolean;
	compactionSummary: string;
	messageText: string;
}

/** Why agy refuses standalone requests outside a Pi session turn. */
export const ANTIGRAVITY_SESSION_ONLY = `Antigravity requires an active ${ANTIGRAVITY_CLIENT_NAME} session turn. Choose another model for summaries and standalone requests, for example with the compaction.model setting.`;

const ANTIGRAVITY_MCP_TOOL_PREFIX = `mcp_${ANTIGRAVITY_CLIENT_NAME}_`;
const HOST_WORKSPACE_TOOL_KINDS = new Set(["read", "edit", "delete", "move", "execute", "search"]);

/**
 * A Pi session's live Antigravity conversation. agy owns its instructions, context, and native
 * tools; Pi sends new turns, handoff context on session start or model switches, and translated
 * prompt extensions, context files, and skills via ACP `systemPrompt.append`.
 */
export class AntigravityRuntime {
	private readonly cwd: string;
	private readonly host: "Pi" | "PiServer";
	private acp: AntigravityAcp | undefined;
	private conversation: Conversation | undefined;
	private saved: AntigravitySavedConversation | undefined;
	private toolServer: Awaited<ReturnType<typeof openAntigravityTools>> | undefined;
	private activeTurn: ActiveTurn | undefined;
	private pendingSteer: PendingSteer | undefined;

	/** `cwd` is the agy session's working directory; `saved` is a conversation to resume when it still matches. */
	constructor(cwd: string, host: "Pi" | "PiServer" = "Pi", saved?: AntigravitySavedConversation) {
		this.cwd = cwd;
		this.host = host;
		this.saved = saved;
	}

	/** The conversation as of the last completed turn, for a host that resumes it in a new agy process. */
	get savedConversation(): AntigravitySavedConversation | undefined {
		return this.saved;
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
			this.saved = undefined;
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
			this.activeTurn = {
				client: {},
				compacting: true,
				endBlock: () => {},
				record: () => {},
				answerQuestion: () => Promise.reject(new McpError(-32601, "No interactive UI during compaction")),
				signal,
				update: (update) => applyCompactUpdate(update as AcpUpdate & JsonObject, tracker),
			};
			try {
				return await this.runCompactPrompt(
					acp,
					conversation,
					model.id,
					options?.reasoning,
					text,
					signal,
					setupSignal,
					tracker,
				);
			} catch (error) {
				await this.close();
				throw this.formatError(error);
			} finally {
				this.activeTurn = undefined;
			}
		}

		if (!this.acp && this.saved?.reply === reply) {
			let activeConversation: Pick<Conversation, "sessionId" | "configOptions"> | undefined;
			const tempAcp = new AntigravityAcp(this.cwd, [], (method, params) => {
				if (method === "session/update") {
					if (!activeConversation) return;
					const { sessionId, update } = params as { sessionId: string; update: AcpUpdate & JsonObject };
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
					this.saved.sessionId,
					setupSignal,
				);
				if (!resumed) {
					this.saved = undefined;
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
				);
			} catch (error) {
				throw this.formatError(error);
			} finally {
				await tempAcp.close();
			}
		}

		return { compacted: false };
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
	): Promise<AntigravityCompactResult> {
		await selectModel(acp, conversation, modelId, reasoning, setupSignal);
		setupSignal.throwIfAborted();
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
		return { compacted: true, ...(summary ? { summary } : {}) };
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
			try {
				stream.push({ type: "start", partial: output });
				// agy serves a person driving an interactive Pi session, never Pi's own background requests.
				if (!client) throw new Error(ANTIGRAVITY_SESSION_ONLY);
				const reason = await this.prompt(model, context, options, client, output, emit.update, emit.end, record);
				if (reason === "cancelled") await this.close();
				emit.end();
				if (signal?.aborted || reason === "cancelled") throw new Error("Antigravity turn cancelled");
				if (reason === "max_turn_requests") throw new Error("Antigravity reached its turn request limit");
				if (this.conversation) {
					this.conversation.reply = digestReply(output);
					this.saved = {
						sessionId: this.conversation.sessionId,
						reply: this.conversation.reply,
						...(this.conversation.promptExtensionHash
							? { promptExtension: this.conversation.promptExtensionHash }
							: {}),
					};
				}
				output.stopReason = reason === "max_tokens" ? "length" : "stop";
				output.rawStopReason = reason;
				stream.push({ type: "done", reason: output.stopReason, message: output });
			} catch (error) {
				await this.close();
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
		this.toolServer?.close();
		this.toolServer = undefined;
		this.conversation = undefined;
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
		record: (record: AntigravityToolRecord) => void,
	): Promise<string> {
		const signal = operationSignal(options?.signal);
		const setupSignal = AbortSignal.any([signal, AbortSignal.timeout(options?.timeoutMs ?? 30_000)]);
		const activeTools = getCurrentSystemMessage(context.messages)?.toolsAdded ?? [];
		const showTodo = activeTools.some((tool) => tool.name === "todo");
		const exposed = new Set(client.toolNames);
		// agy's native plan and questions stand in for Pi's todo and ask_user_question tools.
		const tools = activeTools.filter(
			(tool) => exposed.has(tool.name) && tool.name !== "todo" && tool.name !== "ask_user_question",
		);
		const toolDefinitions = JSON.stringify(tools);
		const translatedInstructions = formatAntigravityInstructions(client.instructions, {
			clientCwd: client.cwd,
			remoteWorkspace: this.host === "PiServer",
			exposedTools: new Set(tools.map((tool) => tool.name)),
		});
		const promptExtension =
			[client.promptExtension?.trim(), translatedInstructions].filter(Boolean).join("\n\n") || undefined;
		const history = context.messages.filter((message) => message.role !== "system");
		if (trailingUserBlocks(history).length === 0) {
			throw new Error("Antigravity needs a new user message to start a turn");
		}
		const lastAgyReplyIndex = history.findLastIndex(
			(message) => message.role === "assistant" && message.provider === ANTIGRAVITY_PROVIDER,
		);
		const lastReply = lastAgyReplyIndex >= 0 ? (history[lastAgyReplyIndex] as AssistantMessage) : undefined;
		const reply = lastReply && digestReply(lastReply);
		const previous = this.conversation;
		let reuse =
			previous !== undefined &&
			previous.reply !== undefined &&
			previous.reply === reply &&
			previous.toolDefinitions === toolDefinitions &&
			previous.promptExtension === promptExtension;

		let adoptedSteer: PendingSteer | undefined;
		let prompt: (TextContent | ImageContent)[] | undefined;
		if (this.pendingSteer) {
			const candidatePrompt = reuse ? promptBlocks(history, lastAgyReplyIndex, true) : undefined;
			if (reuse && candidatePrompt && promptBlocksStartWith(candidatePrompt, this.pendingSteer.blocks)) {
				adoptedSteer = this.pendingSteer;
				this.pendingSteer = undefined;
				prompt = candidatePrompt;
			} else {
				await this.close();
				this.saved = undefined;
				reuse = false;
			}
		}

		let conversation: Conversation;
		if (adoptedSteer) {
			conversation = previous!;
		} else {
			const opened = reuse
				? { conversation: previous!, continuing: true }
				: await this.open(tools, toolDefinitions, promptExtension, reply, client, setupSignal);
			conversation = opened.conversation;
			prompt = promptBlocks(history, lastAgyReplyIndex, opened.continuing);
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
				? (call) =>
						track(
							(async () => {
								endBlock();
								const outcome = await execute(call, output, signal);
								addToolResult(outcome);
								return outcome;
							})(),
						)
				: undefined,
		};
		this.activeTurn = turn;
		try {
			let result: { stopReason: string };
			if (adoptedSteer) {
				for (const bufferedUpdate of adoptedSteer.updates) {
					this.trackUpdate(conversation, bufferedUpdate);
					onUpdate(bufferedUpdate);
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
			return result.stopReason;
		} finally {
			if (this.activeTurn === turn) this.activeTurn = undefined;
			questionController.abort();
			await Promise.allSettled(calls);
			for (const change of conversation.nativeTools.finish("Antigravity ended the turn before this tool finished")) {
				client.showToolCall?.(change.display);
				record(change.record);
			}
			if (conversation.planChanged && showTodo) {
				addToolResult(antigravityPlanResult([...conversation.plans.values()].flat()));
				conversation.planChanged = false;
			}
		}
	}

	/** Start an agy process and resume the saved session when this branch ends with its reply, else create one. */
	private async open(
		tools: Parameters<typeof openAntigravityTools>[0],
		toolDefinitions: string,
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
					return async (call) => {
						const turn = await this.waitForPendingSteerTurn();
						if (!turn?.executeTool) throw new McpError(-32000, "No active Antigravity turn");
						return turn.executeTool(call);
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
		});
		// agy accepts ACP HTTP MCP servers even when initialize omits mcpCapabilities; fail only on an explicit false.
		if (this.toolServer && agentCapabilities?.mcpCapabilities?.http === false) {
			throw new Error("Antigravity CLI does not support ACP HTTP MCP servers. Update agy.");
		}
		const baseSessionParams: JsonObject = {
			cwd: this.cwd,
			mcpServers: this.toolServer ? [this.toolServer.config] : [],
		};
		const promptExtensionHash = promptExtension ? digestText(promptExtension) : undefined;
		const saved =
			reply !== undefined && this.saved?.reply === reply && this.saved.promptExtension === promptExtensionHash
				? this.saved
				: undefined;
		const resumed = saved && (await this.resume(acp, agentCapabilities, baseSessionParams, saved.sessionId, signal));
		const appendSystemPrompt =
			promptExtension !== undefined && agentCapabilities?._meta?.antigravity?.systemPrompt?.append === true;
		const newSessionParams: JsonObject = appendSystemPrompt
			? { ...baseSessionParams, _meta: { antigravity: { systemPrompt: { append: promptExtension } } } }
			: baseSessionParams;
		const session = resumed ?? (await acp.request<AcpSession>("session/new", newSessionParams, signal));
		if (!resumed && this.host !== "PiServer") {
			session.configOptions = await setConfigOption(acp, session.sessionId, "mode", "auto", signal);
		}
		this.conversation = {
			sessionId: session.sessionId,
			configOptions: session.configOptions ?? [],
			toolDefinitions,
			promptExtension,
			promptExtensionHash,
			reply: resumed ? reply : undefined,
			supportsImages: agentCapabilities?.promptCapabilities?.image === true,
			plans: new Map(),
			planChanged: false,
			questionToolIds: new Set(),
			mcpToolIds: new Set(),
			nativeTools: new AntigravityNativeTools(this.cwd),
		};
		return { conversation: this.conversation, continuing: resumed !== undefined };
	}

	/** Reattach a saved agy session with `session/resume`, or `session/load`, which replays updates Pi ignores. */
	private async resume(
		acp: AntigravityAcp,
		capabilities: AcpInitialize["agentCapabilities"],
		sessionParams: JsonObject,
		sessionId: string,
		signal: AbortSignal,
	): Promise<AcpSession | undefined> {
		const method = capabilities?.sessionCapabilities?.resume
			? "session/resume"
			: capabilities?.loadSession
				? "session/load"
				: undefined;
		if (!method) return undefined;
		try {
			const response = await acp.request<Omit<AcpSession, "sessionId">>(
				method,
				{ ...sessionParams, sessionId },
				signal,
			);
			return { sessionId, configOptions: response.configOptions ?? undefined };
		} catch (error) {
			// agy no longer holds the session; the turn continues in a new one.
			if (signal.aborted) throw error;
			return undefined;
		}
	}

	private async answerAgent(method: string, params: unknown): Promise<unknown> {
		if (method === "session/update") {
			const { sessionId, update } = params as { sessionId: string; update: AcpUpdate & JsonObject };
			// Updates replayed by session/load arrive before the conversation exists and are skipped.
			if (sessionId !== this.conversation?.sessionId) return;
			const turn = this.activeTurn;
			if (this.pendingSteer && (!turn || turn.drainingForSteer)) {
				const drainingOpenNative =
					turn?.drainingForSteer &&
					(update.sessionUpdate === "tool_call_update" || update.sessionUpdate === "tool_call") &&
					update.toolCallId !== undefined &&
					(this.conversation.nativeTools.hasOpenCall(update.toolCallId) ||
						this.conversation.mcpToolIds.has(update.toolCallId) ||
						this.conversation.questionToolIds.has(update.toolCallId));
				if (!drainingOpenNative) {
					this.pendingSteer.updates.push(update);
					return;
				}
			}
			this.trackUpdate(this.conversation, update);
			turn?.update(update);
			return;
		}
		if (method === "session/request_permission") return this.answerPermission(params as AcpPermission);
		if (method === "elicitation/create") {
			const request = params as AcpFormRequest;
			if (request.sessionId !== this.conversation?.sessionId) {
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
			return turn.answerQuestion(request);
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
		if (update.sessionUpdate === "config_option_update" && update.configOptions) {
			conversation.configOptions = update.configOptions;
		}
		if (this.activeTurn?.compacting) return;
		if (update.sessionUpdate === "compaction_update" || update.sessionUpdate === "compaction_summary_chunk") {
			this.activeTurn?.client.showCompaction?.(update as unknown as AcpCompactionUpdate);
		}
		if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
			// agy asks its questions through a tool; Pi records the answer as ask_user_question instead.
			if (update.name === "ask_question" && update.toolCallId) conversation.questionToolIds.add(update.toolCallId);
			// agy also emits tool_call updates for Pi's own MCP server; Pi already displays and records them on tools/call.
			if (this.toolServer && update.name?.startsWith(ANTIGRAVITY_MCP_TOOL_PREFIX) && update.toolCallId) {
				conversation.mcpToolIds.add(update.toolCallId);
			}
			if (
				update.toolCallId &&
				!conversation.questionToolIds.has(update.toolCallId) &&
				!conversation.mcpToolIds.has(update.toolCallId)
			) {
				const change = conversation.nativeTools.apply(update as unknown as AcpToolCallUpdate);
				if (change.display.type === "start") this.activeTurn?.endBlock();
				this.activeTurn?.client.showToolCall?.(change.display);
				if (change.record) this.activeTurn?.record(change.record);
			}
		}
		if (update.sessionUpdate === "plan" && update.entries) {
			conversation.plans.set(null, update.entries);
			conversation.planChanged = true;
		} else if (update.sessionUpdate === "plan_update" && update.plan) {
			const { plan } = update;
			if (plan.type === "items") {
				conversation.plans.set(plan.planId, plan.entries);
				conversation.planChanged = true;
			} else if (conversation.plans.delete(plan.planId)) {
				conversation.planChanged = true;
			}
		} else if (update.sessionUpdate === "plan_removed" && update.planId !== undefined) {
			if (conversation.plans.delete(update.planId)) conversation.planChanged = true;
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
		const title = request.title ?? toolCall?.title;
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
			const isClientMcpTool =
				turn?.executeTool !== undefined &&
				this.toolServer !== undefined &&
				(toolCall?.name?.startsWith(ANTIGRAVITY_MCP_TOOL_PREFIX) ||
					(toolCall?.toolCallId !== undefined && this.conversation?.mcpToolIds.has(toolCall.toolCallId)));
			if (isClientMcpTool) {
				const allow = request.options.find((option) => option.kind === "allow_once" || option.optionId === "allow");
				return { outcome: allow ? { outcome: "selected", optionId: allow.optionId } : { outcome: "cancelled" } };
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

function promptBlockEquals(a: TextContent | ImageContent, b: TextContent | ImageContent): boolean {
	if (a.type === "text" && b.type === "text") return a.text === b.text;
	if (a.type === "image" && b.type === "image") return a.data === b.data && a.mimeType === b.mimeType;
	return false;
}

function promptBlocksStartWith(
	blocks: readonly (TextContent | ImageContent)[],
	prefix: readonly (TextContent | ImageContent)[],
): boolean {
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
	prompt: readonly (TextContent | ImageContent)[],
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
	return createHash("sha256")
		.update(JSON.stringify([message.timestamp, message.content]))
		.digest("hex");
}

function digestText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function trailingUserStart(history: Message[]): number {
	let start = history.length;
	while (start > 0) {
		const candidate = history[start - 1];
		if (candidate.role !== "user" || isPiSummary(candidate)) break;
		start--;
	}
	return start;
}

function trailingUserBlocks(history: Message[]): (TextContent | ImageContent)[] {
	return (history.slice(trailingUserStart(history)) as UserMessage[]).flatMap((message) =>
		typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content,
	);
}

const MAX_HANDOFF_TOOL_RESULT_CHARS = 4_000;

function extractMessageText(content: string | (TextContent | ImageContent)[]): string {
	if (typeof content === "string") return content.trim();
	return content
		.map((part) => (part.type === "text" ? part.text.trim() : "[image]"))
		.filter(Boolean)
		.join("\n")
		.trim();
}

function formatContextHandoff(messages: Message[]): string | undefined {
	const entries: string[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			const text = extractMessageText(message.content);
			if (text) entries.push(isPiSummary(message) ? text : `User:\n${text}`);
		} else if (message.role === "assistant") {
			const parts: string[] = [];
			for (const block of message.content) {
				if (block.type === "text" && block.text.trim()) parts.push(block.text.trim());
				else if (block.type === "toolCall") {
					parts.push(`[Tool call: ${block.name}(${JSON.stringify(block.arguments)})]`);
				}
			}
			if (parts.length > 0) entries.push(`Assistant (${message.provider}/${message.model}):\n${parts.join("\n")}`);
		} else if (message.role === "toolResult") {
			const text = extractMessageText(message.content);
			if (text) {
				const body =
					text.length > MAX_HANDOFF_TOOL_RESULT_CHARS
						? `${text.slice(0, MAX_HANDOFF_TOOL_RESULT_CHARS)}\n...[truncated]`
						: text;
				entries.push(`Tool result (${message.toolName}${message.isError ? ", error" : ""}):\n${body}`);
			}
		}
	}
	if (entries.length === 0) return undefined;
	return `Prior conversation context before this turn:\n\n${entries.join("\n\n")}`;
}

/**
 * Build ACP prompt blocks for this turn. Continuing an existing or resumed agy session sends only
 * the new user input, plus a compact handoff if another model replied or Pi summarized the branch
 * since agy's last reply. A new agy session started mid-thread receives prior thread context first.
 */
function promptBlocks(
	history: Message[],
	lastAgyReplyIndex: number,
	continuing: boolean,
): (TextContent | ImageContent)[] {
	const trailingStart = trailingUserStart(history);
	const currentBlocks = trailingUserBlocks(history);
	if (currentBlocks.length === 0) return [];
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
	const handoff = formatContextHandoff(prior);
	return handoff ? [{ type: "text", text: handoff }, ...currentBlocks] : currentBlocks;
}

/** Pi's projection renders its summaries as user messages with these fixed prefixes (messages.ts). */
function isPiSummary(message: UserMessage): boolean {
	const [first] = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content;
	return (
		first?.type === "text" &&
		(first.text.startsWith(COMPACTION_SUMMARY_PREFIX) || first.text.startsWith(BRANCH_SUMMARY_PREFIX))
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
