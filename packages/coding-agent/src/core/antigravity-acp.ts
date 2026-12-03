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
}

/** The ACP major version Pi implements. */
const ACP_PROTOCOL_VERSION = 1;

export interface AcpInitialize {
	protocolVersion: number;
	agentCapabilities?: {
		auth?: { logout?: object };
		loadSession?: boolean;
		mcpCapabilities?: { http?: boolean };
		promptCapabilities?: { image?: boolean };
		sessionCapabilities?: { close?: object | null; resume?: object | null; systemPrompt?: object | null };
		_meta?: { antigravity?: { systemPrompt?: { append?: boolean } } };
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

export async function readAntigravityModels(
	cwd: string,
	signal?: AbortSignal,
): Promise<Model<"google-antigravity">[] | undefined> {
	const acp = new AntigravityAcp(cwd, []);
	let sessionId: string | undefined;
	let canCloseSession = false;
	try {
		const { agentCapabilities } = await acp.initialize(signal);
		canCloseSession = Boolean(agentCapabilities?.sessionCapabilities?.close);
		const session = await acp.request<AcpSession>("session/new", { cwd, mcpServers: [] }, signal);
		sessionId = session.sessionId;
		const configOptions = session.configOptions ?? [];
		const model = configOptions.find((option) => option.id === "model" && option.type === "select");
		if (!model) throw new Error("Antigravity CLI did not report an ACP model selector. Update agy.");
		const availableModels = session.models?.availableModels;
		if (!availableModels) throw new Error("Antigravity CLI did not report ACP available models. Update agy.");
		const availableIds = new Set(availableModels.map((entry) => entry.modelId));
		return acpChoices(model).map(({ value, name }) => {
			const efforts = new Set(THINKING_LEVELS.filter((level) => availableIds.has(`${value}-${level}`)));
			return {
				id: value,
				name,
				provider: ANTIGRAVITY_PROVIDER,
				api: ANTIGRAVITY_PROVIDER,
				baseUrl: "",
				input: agentCapabilities?.promptCapabilities?.image ? ["text", "image"] : ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 0,
				maxTokens: 0,
				reasoning: THINKING_LEVELS.some((level) => level !== "off" && efforts.has(level)),
				thinkingLevelMap: Object.fromEntries(
					THINKING_LEVELS.map((level) => [level, efforts.has(level) ? level : null]),
				),
			};
		});
	} catch (error) {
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
