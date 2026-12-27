import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Agent, type AgentMessage, setDefaultStreamFn, type ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import { getOpenCodeSessionHeaders } from "@earendil-works/pi-ai";
import { clampThinkingLevel, type Message, type Model, streamSimple } from "@earendil-works/pi-ai/compat";
import { getAgentDir } from "../config.ts";
import { resolvePath } from "../utils/paths.ts";
import { AgentSession, markRuntimeStreamFunction, oneOffRequest, type SessionStreamOptions } from "./agent-session.ts";
import { ANTIGRAVITY_PROVIDER, attachAntigravitySession, listAntigravitySessions } from "./antigravity-acp.ts";
import { readAntigravityInstructions } from "./antigravity-instructions.ts";
import { answerAntigravityQuestion } from "./antigravity-interactions.ts";
import {
	type AntigravityClient,
	AntigravityRuntime,
	type AntigravitySavedState,
	normalizeSavedState,
} from "./antigravity-runtime.ts";
import { isAntigravityExcludedTool } from "./antigravity-tools.ts";
import { AntigravityWorkspace } from "./antigravity-workspace.ts";
import { formatNoModelsAvailableMessage } from "./auth-guidance.ts";
import { handleBillingResponse } from "./billing.ts";
import { CacheWarmer } from "./cache-warmer.ts";
import { getClientIdentity } from "./client-identity.ts";
import { DEFAULT_THINKING_LEVEL } from "./defaults.ts";
import type { ExtensionRunner, LoadExtensionsResult, SessionStartEvent, ToolDefinition } from "./extensions/index.ts";
import { createToolNameMatcher } from "./mcp-servers.ts";
import { convertToLlm } from "./messages.ts";
import { findInitialModel } from "./model-resolver.ts";
import { ModelRuntime } from "./model-runtime.ts";
import {
	attachPiServerAntigravitySession,
	compactPiServerAntigravity,
	listPiServerAntigravitySessions,
	type PiServerHistorySnapshot,
	type PiServerStreamOptions,
	releasePiServerAntigravity,
	steerPiServerAntigravity,
	streamPiServer,
	streamPiServerAntigravity,
} from "./pi-server-client.ts";
import { PiServerObserver } from "./pi-server-observer.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import { DefaultResourceLoader } from "./resource-loader.ts";
import { getDefaultSessionDir, SessionManager } from "./session-manager.ts";
import {
	applyToolModifiers,
	DEFAULT_TOOL_NAMES,
	getToolListError,
	isToolModifier,
	SettingsManager,
} from "./settings-manager.ts";
import { time } from "./timings.ts";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createPowerShellTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	withFileMutationQueue,
} from "./tools/index.ts";
import { getBranchSelection } from "./virtual-models.ts";

// Preserve the pre-0.81 fallback for extensions that construct Agent instances
// or invoke low-level agent loops without supplying streamFn. Agent core remains
// provider-agnostic and does not import pi-ai/compat itself.
setDefaultStreamFn(streamSimple);

export interface CreateAgentSessionOptions {
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.pi/agent */
	agentDir?: string;

	/** Canonical model/auth runtime. Defaults to a runtime using agentDir/auth.json and models.json. */
	modelRuntime?: ModelRuntime;

	/** Model to use. Default: from settings, else first available */
	model?: Model<any>;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, edit, write)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names or patterns, where `*` matches any characters.
	 *
	 * When omitted, pi uses the resolved `defaultTools` setting for the initial
	 * selection when configured. Otherwise it enables the default built-in tools
	 * (read, bash, edit, write). Extension/custom tools remain enabled unless
	 * `noTools` changes that default. When provided, only matching tools are
	 * enabled. MCP tools stay registered for codemode and tool search unless an
	 * entry starts with `mcp__`; then only matching MCP tools are kept. An empty
	 * list, like `noTools: "all"`, disables MCP tools too.
	 *
	 * A list of only `+name` and `-name` entries is not an allowlist: it adds tools
	 * to or removes them from the default selection, like the `defaultTools` setting.
	 * These entries take exact names. Mixing them with plain entries throws.
	 */
	tools?: string[];
	/**
	 * Optional denylist of tool names or patterns to disable. Applies after `tools` when both are
	 * provided, MCP tools included.
	 */
	excludeTools?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/** Resource loader. When omitted, DefaultResourceLoader is used. */
	resourceLoader?: ResourceLoader;

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;

	/** Settings manager. Default: SettingsManager.create(cwd, agentDir) */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
	/** Whether to generate a display name with an extra provider request after the first turn. */
	autoSessionName?: boolean;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Model discovery or restoration warning, or login guidance if no model is available. */
	modelFallbackMessage?: string;
}

// Re-exports

export * from "./agent-session-runtime.ts";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	InlineExtension,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "./extensions/index.ts";
export type { PromptTemplate } from "./prompt-templates.ts";
export type { Skill } from "./skills.ts";
export type { Tool } from "./tools/index.ts";

export {
	withFileMutationQueue,
	// Tool factories (for custom cwd)
	createCodingTools,
	createReadOnlyTools,
	createReadTool,
	createBashTool,
	createEditTool,
	createWriteTool,
	createGrepTool,
	createFindTool,
	createLsTool,
	createPowerShellTool,
};

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@earendil-works/pi-ai';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control
 * const loader = new DefaultResourceLoader({
 *   cwd: process.cwd(),
 *   agentDir: getAgentDir(),
 *   settingsManager: SettingsManager.create(),
 * });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	let resourceLoader = options.resourceLoader;

	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const modelRuntime = options.modelRuntime ?? (await ModelRuntime.create({ authPath, modelsPath }));

	const settingsManager = options.settingsManager ?? SettingsManager.create(cwd, agentDir);
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir));

	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await resourceLoader.reload();
		time("resourceLoader.reload");
	}

	// Check if session has existing data to restore
	const existingSession = sessionManager.buildSessionContext();
	const hasExistingSession = existingSession.messages.length > 0;
	const hasThinkingEntry = sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change");

	let model = options.model;
	let modelFallbackMessage: string | undefined;

	// Assistant messages name the physical model that answered, so a virtual selection is only in
	// model_change entries.
	const sessionModel = getBranchSelection(sessionManager.getBranch(), (provider, modelId) =>
		modelRuntime.getModel(provider, modelId),
	);

	if (!model) {
		const result = await findInitialModel({
			scopedModels: [],
			isContinuing: hasExistingSession,
			sessionModel,
			defaultProvider: settingsManager.getDefaultProvider(),
			defaultModelId: settingsManager.getDefaultModel(),
			defaultThinkingLevel: settingsManager.getDefaultThinkingLevel(),
			modelThinkingLevels: settingsManager.getAllModelThinkingLevels(),
			modelRuntime,
		});
		model = result.model;
		modelFallbackMessage = result.fallbackMessage;
		if (!model) {
			modelFallbackMessage = [modelFallbackMessage, formatNoModelsAvailableMessage()].filter(Boolean).join(" ");
		} else if (modelFallbackMessage) {
			modelFallbackMessage += ` Using ${model.provider}/${model.id}`;
		}
	}

	let thinkingLevel = options.thinkingLevel;

	// Explicit branch metadata also applies before the first prompt.
	if (thinkingLevel === undefined && (hasExistingSession || hasThinkingEntry)) {
		thinkingLevel = hasThinkingEntry
			? (existingSession.thinkingLevel as ThinkingLevel)
			: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
	}

	// Fall back to per-model override, then global default
	if (thinkingLevel === undefined && model) {
		const perModel = settingsManager.getModelThinkingLevel(model.provider, model.id);
		if (perModel) {
			thinkingLevel = perModel;
		}
	}
	if (thinkingLevel === undefined) {
		thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
	}

	// Clamp to model capabilities
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampThinkingLevel(model, thinkingLevel) as ThinkingLevel;
	}

	const toolListError = options.tools ? getToolListError(options.tools) : undefined;
	if (toolListError) throw new Error(`Invalid tools option: ${toolListError}`);
	const defaultToolNames = options.noTools ? [] : (settingsManager.getDefaultTools() ?? DEFAULT_TOOL_NAMES);
	// A `tools` list of only `+name`/`-name` entries changes the default selection instead of
	// replacing it, like the `defaultTools` setting.
	const toolModifiers = options.tools?.some(isToolModifier) ? options.tools : undefined;
	const selectedToolNames = toolModifiers ? applyToolModifiers(defaultToolNames, toolModifiers) : options.tools;
	const allowedToolNames = toolModifiers
		? options.noTools === "all"
			? selectedToolNames
			: undefined
		: (options.tools ?? (options.noTools === "all" ? [] : undefined));
	const excludedToolNames = options.excludeTools;
	const isExcludedTool = excludedToolNames ? createToolNameMatcher(excludedToolNames) : undefined;
	const initialActiveToolNames = (selectedToolNames ?? defaultToolNames).filter((name) => !isExcludedTool?.(name));

	let agent: Agent;
	let agentSession: AgentSession | undefined;
	let clientTiming: PiServerStreamOptions["clientTiming"];

	// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
	const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] => {
		const converted = convertToLlm(messages);
		// Check setting dynamically so mid-session changes take effect
		if (!settingsManager.getBlockImages()) {
			return converted;
		}
		// Filter out ImageContent from all messages, replacing with text placeholder
		return converted.map((msg) => {
			if (msg.role === "user" || msg.role === "toolResult") {
				const content = msg.content;
				if (Array.isArray(content)) {
					const hasImages = content.some((c) => c.type === "image");
					if (hasImages) {
						const filteredContent = content
							.map((c) =>
								c.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : c,
							)
							.filter(
								(c, i, arr) =>
									// Dedupe consecutive "Image reading is disabled." texts
									!(
										c.type === "text" &&
										c.text === "Image reading is disabled." &&
										i > 0 &&
										arr[i - 1].type === "text" &&
										(arr[i - 1] as { type: "text"; text: string }).text === "Image reading is disabled."
									),
							);
						return { ...msg, content: filteredContent };
					}
				}
			}
			return msg;
		});
	};

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const antigravityStatePath =
		process.env.PI_SERVER_MODE === "true" || !sessionManager.isPersisted()
			? undefined
			: sessionManager.getSessionFile()
				? `${sessionManager.getSessionFile()}.agy.json`
				: undefined;
	const readAntigravityState = (): AntigravitySavedState | undefined => {
		if (!antigravityStatePath || !existsSync(antigravityStatePath)) return undefined;
		try {
			return normalizeSavedState(JSON.parse(readFileSync(antigravityStatePath, "utf-8")));
		} catch {
			return undefined;
		}
	};
	const writeAntigravityState = (state: AntigravitySavedState | undefined): void => {
		if (!antigravityStatePath) return;
		if (!state) {
			rmSync(antigravityStatePath, { force: true });
			return;
		}
		mkdirSync(dirname(antigravityStatePath), { recursive: true });
		writeFileSync(antigravityStatePath, JSON.stringify(state), "utf-8");
	};
	const antigravity =
		process.env.PI_SERVER_MODE === "true"
			? undefined
			: new AntigravityRuntime(cwd, "Pi", readAntigravityState(), writeAntigravityState);
	// agy's file and terminal requests run here, in the session's workspace, wherever agy runs.
	const antigravityWorkspace = new AntigravityWorkspace(cwd, settingsManager.getShellPath());
	const cacheWarmer = new CacheWarmer(
		modelRuntime,
		sessionManager,
		() => settingsManager.getCacheWarmingMode(),
		async (event) => extensionRunnerRef.current?.emitCacheWarmingDecision(event) ?? event.action,
	);
	const buildRequestOptions = (options: ModelsSimpleStreamOptions = {}): ModelsSimpleStreamOptions => {
		const providerRetrySettings = settingsManager.getProviderRetrySettings();
		const httpIdleTimeoutMs = settingsManager.getHttpIdleTimeoutMs();
		const effectiveTimeoutMs = httpIdleTimeoutMs === 0 ? 2147483647 : httpIdleTimeoutMs;
		const headerRunner = extensionRunnerRef.current;
		return {
			...options,
			onPayload:
				process.env.PI_SERVER_MODE === "true" &&
				options.onPayload === transformProviderPayload &&
				!headerRunner?.hasHandlers("before_provider_request")
					? undefined
					: options.onPayload,
			onResponse:
				process.env.PI_SERVER_MODE === "true" &&
				options.onResponse === handleProviderResponse &&
				!headerRunner?.hasHandlers("after_provider_response")
					? undefined
					: options.onResponse,
			onProviderStreamEvent:
				process.env.PI_SERVER_MODE === "true" &&
				options.onProviderStreamEvent === handleProviderStreamEvent &&
				!headerRunner?.hasHandlers("provider_stream_event")
					? undefined
					: options.onProviderStreamEvent,
			timeoutMs: options.timeoutMs ?? providerRetrySettings.timeoutMs ?? effectiveTimeoutMs,
			websocketConnectTimeoutMs: options.websocketConnectTimeoutMs ?? settingsManager.getWebSocketConnectTimeoutMs(),
			maxRetries: options.maxRetries ?? providerRetrySettings.maxRetries,
			maxRetryDelayMs: options.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
			// Replaces the agent loop's default identity.
			identity: getClientIdentity(),
			transformHeaders: async (headers) =>
				headerRunner?.hasHandlers("before_provider_headers")
					? headerRunner.emitBeforeProviderHeaders(headers)
					: headers,
		};
	};
	// Warm only requests for the selected model. Requests a virtual selection routed, or that an
	// extension redirected, may not be repeated by the next request, so warming them could be wasted.
	const cacheContextIsCurrent = (requestModel: Model<any>) => {
		const messages = agent.state.messages;
		return () => {
			const currentModel = agent.state.model;
			const currentMessages = agent.state.messages;
			return (
				currentModel.provider === requestModel.provider &&
				currentModel.id === requestModel.id &&
				messages.length <= currentMessages.length &&
				messages.every((message, index) => currentMessages[index] === message)
			);
		};
	};
	const transformProviderPayload = async (payload: unknown) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("before_provider_request")) return payload;
		return runner.emitBeforeProviderRequest(payload);
	};
	const handleProviderResponse: NonNullable<ModelsSimpleStreamOptions["onResponse"]> = async (response, model) => {
		const billingWarning = handleBillingResponse(session, model, response);
		const runner = extensionRunnerRef.current;
		if (billingWarning) runner?.getUIContext().notify(billingWarning, "warning");
		if (!runner?.hasHandlers("after_provider_response")) return;
		await runner.emit({
			type: "after_provider_response",
			status: response.status,
			headers: response.headers,
		});
	};
	const handleProviderStreamEvent: NonNullable<ModelsSimpleStreamOptions["onProviderStreamEvent"]> = async (
		data,
		model,
	) => {
		const runner = extensionRunnerRef.current;
		if (!runner?.hasHandlers("provider_stream_event")) return;
		await runner.emit({
			data,
			type: "provider_stream_event",
			provider: model.provider,
			api: model.api,
			model: model.id,
		});
	};

	agent = new Agent({
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel,
			tools: [],
			messages: existingSession.messages,
		},
		convertToLlm: convertToLlmWithBlockImages,
		streamFn: async (model, context, options?: SessionStreamOptions) => {
			// Pi's own one-off requests can reuse the session ID, but only the agent loop's requests
			// are conversation turns: they run agy, keep the prompt cache warm, and extend PiServer's
			// stored context.
			const oneOff = options?.[oneOffRequest] === true;
			if (model.provider === ANTIGRAVITY_PROVIDER) {
				clientTiming = undefined;
				const requestOptions = buildRequestOptions(options);
				const session = agentSession;
				if (!session || options?.sessionId !== session.sessionId || oneOff) {
					return modelRuntime.streamSimple(model, context, requestOptions);
				}
				cacheWarmer.cancel();
				const runner = extensionRunnerRef.current;
				const ui = runner?.hasUI() ? runner.getUIContext() : undefined;
				const antigravityTools = settingsManager.getAntigravityTools();
				const allowAntigravityTool =
					antigravityTools !== undefined ? createToolNameMatcher(antigravityTools) : undefined;
				const antigravityExcludeTools = settingsManager.getAntigravityExcludeTools();
				const excludeAntigravityTool =
					antigravityExcludeTools !== undefined ? createToolNameMatcher(antigravityExcludeTools) : undefined;
				const exposeDeferred = settingsManager.getAntigravityExposeDeferredTools();
				const activeToolNames = new Set(session.getActiveToolNames());
				const remoteAntigravity = !antigravity;
				// Standalone agy runs on the same host, so its native file/shell tools access the workspace directly.
				// PiServer agy runs on the server host without delegating ACP fs/terminal, so expose client workspace
				// tools alongside extension/SDK tools over MCP (filtered by antigravity.tools when configured).
				const antigravityToolDefs = session
					.getAllTools()
					.filter((tool) => {
						if (!remoteAntigravity && tool.sourceInfo.source === "builtin") return false;
						if (isAntigravityExcludedTool(tool.name, excludeAntigravityTool)) return false;
						if (allowAntigravityTool !== undefined && !allowAntigravityTool(tool.name)) return false;
						if (tool.exposure === "hidden") return false;
						if (tool.exposure === "direct" || tool.exposure === "model-only") {
							return activeToolNames.has(tool.name);
						}
						return allowAntigravityTool !== undefined || exposeDeferred;
					})
					.map((tool) => ({
						name: tool.name,
						description: tool.description,
						parameters: tool.parameters,
						...(tool.annotations ? { annotations: tool.annotations } : {}),
					}));
				const toolNames = antigravityToolDefs.map((tool) => tool.name);
				const additionalDirectories = settingsManager
					.getAntigravityAdditionalDirectories()
					?.map((dir) => resolvePath(dir, cwd));
				antigravityWorkspace.setAdditionalDirectories(additionalDirectories ?? []);
				const autoApproveTools = settingsManager.getAntigravityAutoApproveTools();
				const compactionModel = settingsManager.getCompactionModel();
				const client: AntigravityClient = {
					executeTool: (call, assistant, signal, callContext) =>
						session.executeAntigravityTool(call, assistant, signal, callContext),
					showToolCall: (display) => session.showAntigravityToolCall(display),
					showPlan: (plan) => session.showAntigravityPlan(plan),
					showCompaction: (update) => session.showAntigravityCompaction(update),
					showSubagent: (event) => session.showAntigravitySubagent(event),
					updateCommands: (commands) => session.updateAntigravityCommands(commands),
					updateUsage: (usage) => session.updateAntigravityUsage(usage),
					...(compactionModel !== "none"
						? { summarizeHandoff: (messages, signal) => session.summarizeAntigravityHandoff(messages, signal) }
						: {}),
					toolNames,
					tools: antigravityToolDefs,
					...(additionalDirectories?.length ? { additionalDirectories } : {}),
					...(autoApproveTools !== undefined ? { autoApproveTools } : {}),
					syncTodo: activeToolNames.has("todo"),
					cwd,
					answerQuestion: ui
						? (request, signal) =>
								answerAntigravityQuestion(
									request,
									{ ui, events: session.resourceLoader.getEventBus?.() },
									signal,
								)
						: undefined,
					requestPermission: ui ? (title, choices, signal) => ui.select(title, choices, { signal }) : undefined,
					workspace: (request, signal) => antigravityWorkspace.handle(request, signal),
					instructions: readAntigravityInstructions(session.resourceLoader, agentDir, {
						includeProjectFiles: remoteAntigravity,
					}),
					promptExtension: session.getAntigravityPromptExtension(toolNames),
				};
				return antigravity
					? antigravity.stream(model, context, requestOptions, client)
					: streamPiServerAntigravity(model, context, { ...requestOptions, antigravityCwd: cwd }, client);
			}
			const remote = process.env.PI_SERVER_MODE === "true";
			const serverAccount = modelRuntime.isServerAccountProvider(model.provider);
			const requestClientTiming = clientTiming;
			clientTiming = undefined;
			const cacheIsCurrent =
				options?.sessionId === sessionManager.getSessionId() && !oneOff ? cacheContextIsCurrent(model) : undefined;
			if (remote && cacheIsCurrent) cacheWarmer.cancel();
			const auth =
				remote && !serverAccount
					? await modelRuntime.getAuth(model, {
							apiKey: options?.apiKey,
							env: options?.env,
							signal: options?.signal,
						})
					: undefined;
			const requestModel = serverAccount
				? { ...model, headers: undefined }
				: auth?.auth.baseUrl
					? { ...model, baseUrl: auth.auth.baseUrl }
					: model;
			const requestOptions: ModelsSimpleStreamOptions & Pick<PiServerStreamOptions, "authSource"> = {
				...buildRequestOptions(
					remote
						? {
								...options,
								apiKey: serverAccount ? undefined : options?.apiKey,
								headers: serverAccount ? undefined : options?.headers,
								env: serverAccount
									? undefined
									: auth?.env || options?.env
										? { ...(auth?.env ?? {}), ...(options?.env ?? {}) }
										: undefined,
							}
						: options,
				),
				...(serverAccount ? { authSource: "server-account" } : {}),
			};
			const activeAgentSession = agentSession;
			const headerRunner = extensionRunnerRef.current;
			// Only conversation turns replace the selected model's cache entry. Keep its
			// exact request prefix warm while tools run, then apply the configured idle policy.
			if (!remote && cacheIsCurrent) {
				cacheWarmer.start({ model: requestModel, context, options: requestOptions }, cacheIsCurrent);
			}
			if (remote) {
				let headers = serverAccount
					? {}
					: {
							...getOpenCodeSessionHeaders(requestModel, options?.sessionId),
							...model.headers,
							...auth?.auth.headers,
							...options?.headers,
						};
				if (!serverAccount && headerRunner?.hasHandlers("before_provider_headers")) {
					headers = await headerRunner.emitBeforeProviderHeaders(headers ?? {});
				}
				// Requests under the session ID reference PiServer's message store; requests under other
				// IDs stay inline. Only conversation turns record into it: later turns extend them.
				const contextStore: PiServerStreamOptions["contextStore"] =
					activeAgentSession !== undefined && options?.sessionId === activeAgentSession.sessionId
						? oneOff
							? "read"
							: "record"
						: undefined;
				return streamPiServer(requestModel, context, {
					...requestOptions,
					clientTiming: requestClientTiming,
					requireCacheRetention: cacheIsCurrent !== undefined,
					onCacheRetentionResolved: cacheIsCurrent
						? (cacheRetention) => {
								if (options?.signal?.aborted || !cacheIsCurrent()) return;
								// ModelRuntime passes PiServer options through to the replay. It repeats this
								// exact context, so it reads PiServer's stored copy instead of uploading it again.
								const warmOptions: ModelsSimpleStreamOptions &
									Pick<PiServerStreamOptions, "authSource" | "contextStore"> = {
									...requestOptions,
									cacheRetention,
									contextStore: contextStore ? "read" : undefined,
								};
								cacheWarmer.start({ model: requestModel, context, options: warmOptions }, cacheIsCurrent);
							}
						: undefined,
					ownerSessionId: activeAgentSession?.sessionId ?? options?.sessionId,
					contextStore,
					// Summaries under their own request ID belong to no PiServer session.
					ephemeral: options?.sessionId !== sessionManager.getSessionId(),
					onHistoryReconciled: activeAgentSession
						? (snapshot: PiServerHistorySnapshot) => activeAgentSession.reconcilePiServerHistory(snapshot)
						: undefined,
					apiKey: serverAccount ? undefined : (options?.apiKey ?? auth?.auth.apiKey),
					env: requestOptions.env,
					headers,
				});
			}
			return modelRuntime.streamSimple(model, context, requestOptions);
		},
		onPayload: transformProviderPayload,
		onResponse: handleProviderResponse,
		onProviderStreamEvent: handleProviderStreamEvent,
		sessionId: sessionManager.getSessionId(),
		transformContext: async (messages) => {
			const runner = extensionRunnerRef.current;
			if (!runner) return messages;
			return runner.emitContext(messages);
		},
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		transport: settingsManager.getTransport(),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
	});
	// This stream resolves auth through modelRuntime, so summaries must not pre-resolve it (#11520).
	markRuntimeStreamFunction(agent.streamFunction, modelRuntime);

	// Restore missing settings metadata for older sessions.
	if (hasExistingSession) {
		if (!hasThinkingEntry) {
			sessionManager.appendThinkingLevelChange(thinkingLevel);
		}
	} else {
		// Save initial model and thinking level for new sessions so they can be restored on resume
		if (model) {
			sessionManager.appendModelChange(model.provider, model.id);
		}
		sessionManager.appendThinkingLevelChange(thinkingLevel);
	}

	// Capture tool completion before AgentSession awaits extension event handlers.
	agent.subscribe((event) => {
		if (process.env.PI_TIMING === "1" && event.type === "tool_execution_end") {
			clientTiming = { startedAt: performance.now(), boundary: "tool_end" };
		}
	});

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd,
		scopedModels: options.scopedModels,
		resourceLoader,
		customTools: options.customTools,
		modelRuntime,
		cacheWarmer,
		initialActiveToolNames,
		usesDefaultTools: (options.tools === undefined || toolModifiers !== undefined) && !options.noTools,
		defaultToolModifiers: toolModifiers,
		allowedToolNames,
		excludedToolNames,
		extensionRunnerRef,
		sessionStartEvent: options.sessionStartEvent,
		autoSessionName: options.autoSessionName,
		compactAntigravity: (compactModel, reply, compactOptions) =>
			antigravity
				? antigravity.compact(compactModel, reply, compactOptions)
				: compactPiServerAntigravity(compactModel, reply, {
						...compactOptions,
						sessionId: sessionManager.getSessionId(),
					}),
		steerAntigravity: (prompt) =>
			antigravity
				? Promise.resolve(antigravity.steer(prompt))
				: steerPiServerAntigravity(sessionManager.getSessionId(), prompt),
		listAntigravitySessions: (listOptions) =>
			antigravity ? listAntigravitySessions(cwd, listOptions) : listPiServerAntigravitySessions(listOptions),
		attachAntigravitySession: async (targetSessionId, attachOptions) => {
			if (antigravity) {
				const result = await attachAntigravitySession(cwd, targetSessionId, attachOptions);
				antigravity.attachSession(result.sessionId);
				return result;
			}
			return attachPiServerAntigravitySession(sessionManager.getSessionId(), targetSessionId, attachOptions);
		},
	});
	agentSession = session;
	session.subscribe((event) => {
		if (event.type === "session_disposed") {
			antigravityWorkspace.close();
			if (antigravity) void antigravity.close();
			else {
				void releasePiServerAntigravity(session.sessionId).catch((error: unknown) =>
					console.error(error instanceof Error ? error.message : String(error)),
				);
			}
		}
		if (event.type === "abort_start") cacheWarmer.cancel();
		if (process.env.PI_TIMING !== "1") return;
		if (event.type === "run_state_changed" && event.running) {
			clientTiming = { startedAt: performance.now(), boundary: "run_accepted" };
		} else if (event.type === "message_start" && event.message.role === "user" && !clientTiming) {
			clientTiming = { startedAt: performance.now(), boundary: "message_start" };
		} else if (event.type === "agent_settled") {
			clientTiming = undefined;
		}
	});
	if (process.env.PI_SERVER_MODE === "true") new PiServerObserver(session);
	const extensionsResult = resourceLoader.getExtensions();

	return {
		session,
		extensionsResult,
		modelFallbackMessage,
	};
}
