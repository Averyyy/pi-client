import { spawn } from "node:child_process";
import { userInfo } from "node:os";
import { createInterface } from "node:readline";
import type { Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { type JsonRpcRequest, McpError, parseJsonRpcMessage } from "@earendil-works/pi-mcp";
import { VERSION } from "../config.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { killProcessTree } from "../utils/shell.ts";

export const ANTIGRAVITY_PROVIDER = "google-antigravity" as const;

/** CustomEntry type marking an Antigravity-only compaction without altering Pi's non-agy model context. */
export const ANTIGRAVITY_COMPACTION_CUSTOM_TYPE = "antigravity_compaction" as const;

export interface AntigravityCompactionRecord {
	reason: "manual" | "threshold";
	tokensBefore: number;
}

/** Narrow persisted CustomEntry.data at the session-file trust boundary. */
export function isAntigravityCompactionRecord(value: unknown): value is AntigravityCompactionRecord {
	if (typeof value !== "object" || value === null) return false;
	const record = value as Record<string, unknown>;
	return (
		(record.reason === "manual" || record.reason === "threshold") &&
		typeof record.tokensBefore === "number" &&
		Number.isFinite(record.tokensBefore) &&
		record.tokensBefore >= 0
	);
}

/**
 * How this client names itself to agy: in ACP `clientInfo`, as its MCP server, and in agy's rule
 * file. It is the Averyyy fork, not upstream Pi, so it does not report Pi's name.
 */
export const ANTIGRAVITY_CLIENT_NAME = "avery-ui";

/** OS user name of the process running `agy`, for sign-in mismatch diagnostics. */
export function getAntigravityOsUser(): string | undefined {
	try {
		const name = userInfo().username.trim();
		if (name) return name;
	} catch {}
	const fallback = (process.env.USERNAME || process.env.USER || "").trim();
	return fallback || undefined;
}

export function isAntigravityAuthRequired(error: unknown): boolean {
	return error instanceof McpError && error.code === -32000 && error.message === "Authentication required";
}

export interface AcpConfigOption {
	id: string;
	category?: string;
	type: string;
	currentValue: string | boolean;
	options?: (AcpChoice | { options: AcpChoice[] })[];
}

interface AcpChoice {
	value: string;
	name: string;
}

export interface AcpSession {
	sessionId: string;
	configOptions?: AcpConfigOption[];
	models?: { availableModels?: { modelId: string; name?: string }[] };
	_meta?: { antigravity?: { tier?: AcpAntigravityTier } };
}

export interface AcpAvailableCommand {
	name: string;
	description: string;
	input?: { hint?: string };
}

export interface AcpAntigravityTier {
	id?: string;
	name: string;
	upgradeUri?: string;
}

export interface AcpUsageUpdate {
	used: number;
	size: number;
}

export interface AcpListedSession {
	sessionId: string;
	cwd?: string;
	title?: string;
	updatedAt?: string;
}

export interface AntigravityCatalogInfo {
	models: Model<"google-antigravity">[];
	tier?: AcpAntigravityTier;
	commands?: AcpAvailableCommand[];
}

export interface AntigravityReplayedTurn {
	role: "user" | "assistant";
	text: string;
	thinking?: string;
}

export interface AntigravityAttachResult {
	sessionId: string;
	title?: string;
	cwd?: string;
	tier?: AcpAntigravityTier;
	usage?: AcpUsageUpdate;
	replayed: AntigravityReplayedTurn[];
}

/** The ACP major version Pi implements. */
const ACP_PROTOCOL_VERSION = 1;

export interface AcpInitialize {
	protocolVersion: number;
	agentCapabilities?: {
		auth?: { logout?: object };
		loadSession?: boolean;
		mcpCapabilities?: { http?: boolean };
		promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
		sessionCapabilities?: {
			close?: object | null;
			resume?: object | null;
			load?: object | null;
			list?: object | null;
			additionalDirectories?: object | null;
			systemPrompt?: object | null;
		};
		_meta?: { antigravity?: { tier?: boolean; systemPrompt?: { append?: boolean } } };
	};
}

/** Client features Pi offers the agent in one ACP connection. */
export interface AcpClientFeatures {
	/** Serve `fs/*` and `terminal/*` requests in the Pi workspace. */
	workspace: boolean;
	/** Answer form elicitations in an interactive UI. */
	questions: boolean;
	/** Show agy's context compactions. */
	compaction: boolean;
	/** Observe and render agy's subagent sessions. */
	subagents?: boolean;
}

type AcpHandler = (method: string, params: unknown) => Promise<unknown> | unknown;

const LOOPBACK_NO_PROXY_HOSTS = ["127.0.0.1", "localhost", "::1"] as const;

function buildAgyEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...baseEnv };
	const existing: string[] = [];
	for (const key of Object.keys(env)) {
		if (key.toLowerCase() === "no_proxy") {
			if (env[key]) existing.push(env[key]);
			delete env[key];
		}
	}
	const entries = existing
		.flatMap((value) => value.split(","))
		.map((entry) => entry.trim())
		.filter(Boolean);
	const seen = new Set(entries.map((entry) => entry.toLowerCase()));
	for (const host of LOOPBACK_NO_PROXY_HOSTS) {
		if (!seen.has(host)) {
			entries.push(host);
			seen.add(host);
		}
	}
	const value = entries.join(",");
	env.NO_PROXY = value;
	if (process.platform !== "win32") env.no_proxy = value;
	return env;
}

function spawnAgy(args: string[], cwd: string) {
	return spawn(process.env.PI_ANTIGRAVITY_CLI ?? "agy", ["acp", ...args], {
		cwd,
		env: buildAgyEnv(),
		windowsHide: true,
		detached: process.platform !== "win32",
	});
}

function stopAgy(child: ReturnType<typeof spawnAgy>): void {
	if (child.pid && child.exitCode === null && child.signalCode === null) killProcessTree(child.pid);
}

/** One newline-delimited JSON-RPC connection to the locally installed Antigravity CLI. */
export class AntigravityAcp {
	private readonly child: ReturnType<typeof spawnAgy>;
	private readonly pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	private nextId = 0;
	private failure: Error | undefined;
	private readonly exited: Promise<unknown>;

	constructor(cwd: string, args: string[], handle?: AcpHandler) {
		const child = spawnAgy(args, cwd);
		this.child = child;
		this.exited = new Promise((resolve) => child.once("close", resolve));
		child.stderr.resume();
		child.stdin.on("error", (error) => this.fail(error));
		child.on("error", (error) => this.fail(error));
		child.once("close", (code) => this.fail(new Error(`Antigravity CLI exited (${code})`)));
		createInterface({ input: child.stdout }).on("line", (line) => {
			if (!line.trim()) return;
			try {
				const message = parseJsonRpcMessage(JSON.parse(line));
				if ("method" in message) {
					if ("id" in message) void this.reply(message, handle);
					else if (handle)
						void Promise.resolve(handle(message.method, message.params)).catch((error) => this.fail(error));
					return;
				}
				if (typeof message.id !== "number") return;
				const pending = this.pending.get(message.id);
				this.pending.delete(message.id);
				if ("error" in message) pending?.reject(new McpError(message.error.code, message.error.message));
				else pending?.resolve(message.result);
			} catch (error) {
				this.fail(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	async initialize(
		signal?: AbortSignal,
		features: AcpClientFeatures = { workspace: false, questions: false, compaction: false },
	): Promise<AcpInitialize> {
		const result = await this.request<AcpInitialize>(
			"initialize",
			{
				protocolVersion: ACP_PROTOCOL_VERSION,
				clientInfo: { name: ANTIGRAVITY_CLIENT_NAME, title: ANTIGRAVITY_CLIENT_NAME, version: VERSION },
				clientCapabilities: {
					fs: { readTextFile: features.workspace, writeTextFile: features.workspace },
					terminal: features.workspace,
					...(features.questions ? { elicitation: { form: {} } } : {}),
					...(features.compaction ? { session: { compaction: {} } } : {}),
					...(features.subagents ? { subagents: {} } : {}),
				},
			},
			signal,
		);
		if (result.protocolVersion !== ACP_PROTOCOL_VERSION) {
			throw new Error(
				`Antigravity CLI uses ACP version ${result.protocolVersion}. ${ANTIGRAVITY_CLIENT_NAME} supports version ${ACP_PROTOCOL_VERSION}.`,
			);
		}
		return result;
	}

	async request<T>(method: string, params: object, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		if (this.failure) throw this.failure;
		const id = ++this.nextId;
		const { promise, resolve, reject } = Promise.withResolvers<unknown>();
		this.pending.set(id, { resolve, reject });
		try {
			this.send({ id, method, params });
			return (await raceWithAbortSignal(promise, signal)) as T;
		} finally {
			this.pending.delete(id);
		}
	}

	notify(method: string, params: object): void {
		this.send({ method, params });
	}

	async close(): Promise<void> {
		stopAgy(this.child);
		await this.exited;
	}

	private send(message: object): void {
		if (!this.failure) this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
	}

	private async reply(request: JsonRpcRequest, handle: AcpHandler | undefined): Promise<void> {
		try {
			if (!handle) throw new McpError(-32601, `Unsupported ACP client request ${request.method}`);
			const result = await handle(request.method, request.params);
			this.send({ id: request.id, result });
		} catch (error) {
			this.send({
				id: request.id,
				error: { code: error instanceof McpError ? error.code : -32603, message: String(error) },
			});
		}
	}

	private fail(error: Error): void {
		this.failure ??= error;
		for (const pending of this.pending.values()) pending.reject(this.failure);
		this.pending.clear();
	}
}

export function acpChoices(option: AcpConfigOption | undefined): AcpChoice[] {
	return option?.type === "select"
		? (option.options ?? []).flatMap((choice) => ("value" in choice ? [choice] : choice.options))
		: [];
}

const THINKING_LEVELS: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const COMMANDS_SETTLE_MS = 150;
const DEFAULT_SESSION_LIST_LIMIT = 50;
const MAX_ATTACH_REPLAY_TURNS = 200;
const MAX_ATTACH_REPLAY_CHARS = 128 * 1024;

/** Parse and validate ACP `availableCommands` payload at the wire boundary. */
export function parseAcpAvailableCommands(raw: unknown): AcpAvailableCommand[] | undefined {
	if (!Array.isArray(raw)) return undefined;
	const commands: AcpAvailableCommand[] = [];
	for (const item of raw) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item as { name?: unknown; description?: unknown; input?: unknown };
		if (typeof entry.name !== "string" || !entry.name.trim()) continue;
		const hint =
			typeof entry.input === "object" && entry.input !== null ? (entry.input as { hint?: unknown }).hint : undefined;
		commands.push({
			name: entry.name.trim(),
			description: typeof entry.description === "string" ? entry.description : "",
			...(typeof hint === "string" && hint ? { input: { hint } } : {}),
		});
	}
	return commands;
}

/** Parse and validate `_meta.antigravity.tier` at the ACP wire boundary. */
export function parseAcpTier(meta: unknown): AcpAntigravityTier | undefined {
	if (typeof meta !== "object" || meta === null) return undefined;
	const antigravity = (meta as { antigravity?: unknown }).antigravity;
	if (typeof antigravity !== "object" || antigravity === null) return undefined;
	const tier = (antigravity as { tier?: unknown }).tier;
	if (typeof tier !== "object" || tier === null) return undefined;
	const record = tier as { id?: unknown; name?: unknown; upgradeUri?: unknown };
	if (typeof record.name !== "string" || !record.name.trim()) return undefined;
	return {
		...(typeof record.id === "string" && record.id ? { id: record.id } : {}),
		name: record.name.trim(),
		...(typeof record.upgradeUri === "string" && record.upgradeUri ? { upgradeUri: record.upgradeUri } : {}),
	};
}

/** Parse and validate ACP `usage_update` payload at the wire boundary. */
export function parseAcpUsageUpdate(update: unknown): AcpUsageUpdate | undefined {
	if (typeof update !== "object" || update === null) return undefined;
	const record = update as { used?: unknown; size?: unknown };
	if (typeof record.used !== "number" || !Number.isFinite(record.used) || record.used < 0) return undefined;
	if (typeof record.size !== "number" || !Number.isFinite(record.size) || record.size <= 0) return undefined;
	return { used: record.used, size: record.size };
}

/** Parse and validate ACP `session/list` response at the wire boundary. */
export function parseAcpListedSessions(raw: unknown): AcpListedSession[] {
	if (typeof raw !== "object" || raw === null) return [];
	const list = (raw as { sessions?: unknown }).sessions;
	if (!Array.isArray(list)) return [];
	const sessions: AcpListedSession[] = [];
	for (const item of list) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item as { sessionId?: unknown; cwd?: unknown; title?: unknown; updatedAt?: unknown };
		if (typeof entry.sessionId !== "string" || !entry.sessionId) continue;
		sessions.push({
			sessionId: entry.sessionId,
			...(typeof entry.cwd === "string" && entry.cwd ? { cwd: entry.cwd } : {}),
			...(typeof entry.title === "string" && entry.title ? { title: entry.title } : {}),
			...(typeof entry.updatedAt === "string" && entry.updatedAt ? { updatedAt: entry.updatedAt } : {}),
		});
	}
	return sessions;
}

/** Discover Antigravity models, subscription tier, and slash commands in one ACP handshake. */
export async function readAntigravityCatalog(
	cwd: string,
	signal?: AbortSignal,
): Promise<AntigravityCatalogInfo | undefined> {
	const commandsBySession = new Map<string, AcpAvailableCommand[]>();
	let expectedSessionId: string | undefined;
	const commandsReady = Promise.withResolvers<void>();
	const acp = new AntigravityAcp(cwd, [], (method, params) => {
		if (method !== "session/update" || typeof params !== "object" || params === null) return;
		const { sessionId, update } = params as { sessionId?: unknown; update?: unknown };
		if (typeof sessionId !== "string" || typeof update !== "object" || update === null) return;
		const entry = update as { sessionUpdate?: unknown; availableCommands?: unknown };
		if (entry.sessionUpdate !== "available_commands_update") return;
		const parsed = parseAcpAvailableCommands(entry.availableCommands);
		if (!parsed) return;
		commandsBySession.set(sessionId, parsed);
		if (sessionId === expectedSessionId) commandsReady.resolve();
	});
	let sessionId: string | undefined;
	let canCloseSession = false;
	try {
		const { agentCapabilities } = await acp.initialize(signal);
		canCloseSession = Boolean(agentCapabilities?.sessionCapabilities?.close);
		const session = await acp.request<AcpSession>("session/new", { cwd, mcpServers: [] }, signal);
		sessionId = session.sessionId;
		expectedSessionId = session.sessionId;
		const configOptions = session.configOptions ?? [];
		const model = configOptions.find((option) => option.id === "model" && option.type === "select");
		if (!model) throw new Error("Antigravity CLI did not report an ACP model selector. Update agy.");
		const availableModels = session.models?.availableModels;
		if (!availableModels) throw new Error("Antigravity CLI did not report ACP available models. Update agy.");
		const availableIds = new Set(availableModels.map((entry) => entry.modelId));
		const models = acpChoices(model).map(({ value, name }) => {
			const efforts = new Set(THINKING_LEVELS.filter((level) => availableIds.has(`${value}-${level}`)));
			return {
				id: value,
				name,
				provider: ANTIGRAVITY_PROVIDER,
				api: ANTIGRAVITY_PROVIDER,
				baseUrl: "",
				input: agentCapabilities?.promptCapabilities?.image
					? (["text", "image"] as ("text" | "image")[])
					: (["text"] as ("text" | "image")[]),
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
				reasoning: THINKING_LEVELS.some((level) => level !== "off" && efforts.has(level)),
				thinkingLevelMap: Object.fromEntries(
					THINKING_LEVELS.map((level) => [level, efforts.has(level) ? level : null]),
				),
			};
		});
		if (!commandsBySession.has(session.sessionId)) {
			const settleSignals = signal
				? [signal, AbortSignal.timeout(COMMANDS_SETTLE_MS)]
				: [AbortSignal.timeout(COMMANDS_SETTLE_MS)];
			await raceWithAbortSignal(commandsReady.promise, AbortSignal.any(settleSignals)).catch(() => {});
		}
		const tier = parseAcpTier(session._meta);
		const commands = commandsBySession.get(session.sessionId);
		return {
			models,
			...(tier ? { tier } : {}),
			...(commands ? { commands } : {}),
		};
	} catch (error) {
		commandsReady.resolve();
		if (isAntigravityAuthRequired(error)) return undefined;
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && !process.env.PI_ANTIGRAVITY_CLI) return undefined;
		throw error;
	} finally {
		if (sessionId && canCloseSession && !signal?.aborted) {
			await acp.request("session/close", { sessionId }, AbortSignal.timeout(5_000)).catch(() => {});
		}
		await acp.close();
	}
}

export async function readAntigravityModels(
	cwd: string,
	signal?: AbortSignal,
): Promise<Model<"google-antigravity">[] | undefined> {
	return (await readAntigravityCatalog(cwd, signal))?.models;
}

/** List persisted native Antigravity sessions via ACP `session/list`. */
export async function listAntigravitySessions(
	cwd: string,
	options?: { filterCwd?: string; limit?: number; signal?: AbortSignal },
): Promise<AcpListedSession[]> {
	const acp = new AntigravityAcp(cwd, []);
	try {
		const { agentCapabilities } = await acp.initialize(options?.signal);
		if (!agentCapabilities?.sessionCapabilities?.list) {
			throw new Error("Antigravity CLI does not support ACP session/list. Update agy.");
		}
		const raw = await acp.request<unknown>(
			"session/list",
			options?.filterCwd ? { cwd: options.filterCwd } : {},
			options?.signal,
		);
		const sessions = parseAcpListedSessions(raw);
		sessions.sort((left, right) => {
			const leftTime = left.updatedAt ? Date.parse(left.updatedAt) : 0;
			const rightTime = right.updatedAt ? Date.parse(right.updatedAt) : 0;
			return (Number.isFinite(rightTime) ? rightTime : 0) - (Number.isFinite(leftTime) ? leftTime : 0);
		});
		const limit = options?.limit ?? DEFAULT_SESSION_LIST_LIMIT;
		return limit > 0 ? sessions.slice(0, limit) : sessions;
	} finally {
		await acp.close();
	}
}

/** Validate and optionally replay a native Antigravity session for attachment to Pi. */
export async function attachAntigravitySession(
	cwd: string,
	targetSessionId: string,
	options?: { targetCwd?: string; signal?: AbortSignal },
): Promise<AntigravityAttachResult> {
	const replayed: AntigravityReplayedTurn[] = [];
	let totalChars = 0;
	let usage: AcpUsageUpdate | undefined;
	let title: string | undefined;
	const appendChunk = (role: "user" | "assistant", field: "text" | "thinking", delta: string) => {
		if (!delta || totalChars >= MAX_ATTACH_REPLAY_CHARS) return;
		const remaining = MAX_ATTACH_REPLAY_CHARS - totalChars;
		const clipped = delta.length > remaining ? delta.slice(0, remaining) : delta;
		totalChars += clipped.length;
		const last = replayed.at(-1);
		if (last && last.role === role) {
			if (field === "thinking") last.thinking = `${last.thinking ?? ""}${clipped}`;
			else last.text += clipped;
			return;
		}
		if (replayed.length >= MAX_ATTACH_REPLAY_TURNS) return;
		replayed.push({
			role,
			text: field === "text" ? clipped : "",
			...(field === "thinking" ? { thinking: clipped } : {}),
		});
	};

	const acp = new AntigravityAcp(cwd, [], (method, params) => {
		if (method !== "session/update" || typeof params !== "object" || params === null) return;
		const { sessionId, update } = params as { sessionId?: unknown; update?: unknown };
		if (sessionId !== targetSessionId || typeof update !== "object" || update === null) return;
		const entry = update as {
			sessionUpdate?: unknown;
			content?: { type?: unknown; text?: unknown };
			title?: unknown;
		};
		if (entry.sessionUpdate === "usage_update") {
			const parsedUsage = parseAcpUsageUpdate(entry);
			if (parsedUsage) usage = parsedUsage;
		} else if (entry.sessionUpdate === "session_info_update" && typeof entry.title === "string" && entry.title) {
			title = entry.title;
		} else if (entry.content?.type === "text" && typeof entry.content.text === "string") {
			if (entry.sessionUpdate === "user_message_chunk") appendChunk("user", "text", entry.content.text);
			else if (entry.sessionUpdate === "agent_message_chunk") appendChunk("assistant", "text", entry.content.text);
			else if (entry.sessionUpdate === "agent_thought_chunk")
				appendChunk("assistant", "thinking", entry.content.text);
		}
	});

	const sessionCwd = options?.targetCwd ?? cwd;
	const signal = options?.signal;
	try {
		const { agentCapabilities } = await acp.initialize(signal);
		let loaded: AcpSession | undefined;
		let tier: AcpAntigravityTier | undefined;
		if (agentCapabilities?.loadSession) {
			try {
				const response = await acp.request<Omit<AcpSession, "sessionId">>(
					"session/load",
					{ cwd: sessionCwd, mcpServers: [], sessionId: targetSessionId },
					signal,
				);
				loaded = { sessionId: targetSessionId, ...response };
				tier = parseAcpTier(response._meta);
			} catch (error) {
				// agy 1.5.18 can return -32002 on session/load while session/resume succeeds.
				const shouldFallback =
					error instanceof McpError && (error.code === -32002 || error.code === -32601) && !signal?.aborted;
				if (!shouldFallback) throw error;
				replayed.length = 0;
				totalChars = 0;
			}
		}
		if (!loaded) {
			if (!agentCapabilities?.sessionCapabilities?.resume) {
				throw new Error(`Antigravity session ${targetSessionId} could not be loaded or resumed.`);
			}
			const response = await acp.request<Omit<AcpSession, "sessionId">>(
				"session/resume",
				{ cwd: sessionCwd, mcpServers: [], sessionId: targetSessionId },
				signal,
			);
			tier = parseAcpTier(response._meta);
		}
		return {
			sessionId: targetSessionId,
			...(title ? { title } : {}),
			cwd: sessionCwd,
			...(tier ? { tier } : {}),
			...(usage ? { usage } : {}),
			replayed,
		};
	} finally {
		await acp.close();
	}
}

export async function logoutAntigravity(cwd: string, signal: AbortSignal): Promise<void> {
	const acp = new AntigravityAcp(cwd, []);
	try {
		const initialization = await acp.initialize(signal);
		if (!initialization.agentCapabilities?.auth?.logout)
			throw new Error("Antigravity CLI does not support ACP sign-out. Update agy.");
		await acp.request("logout", {}, signal);
	} finally {
		await acp.close();
	}
}

const ANTIGRAVITY_SLASH_PATTERN = /^\/agy[-:]([a-zA-Z0-9._-]+)(?:\s+([\s\S]*))?$/;

/** Parse a `/agy-<cmd>` or `/agy:<cmd>` invocation into command name and trailing arguments. */
export function parseAntigravitySlashCommand(text: string): { command: string; args: string } | undefined {
	const match = ANTIGRAVITY_SLASH_PATTERN.exec(text.trim());
	if (!match) return undefined;
	return { command: match[1], args: (match[2] ?? "").trim() };
}
