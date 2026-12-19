import { randomUUID } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import type { JsonObject, Tool, ToolCall } from "@earendil-works/pi-ai";
import {
	isJsonRpcNotification,
	isJsonRpcRequest,
	type JsonRpcId,
	LATEST_PROTOCOL_VERSION,
	McpError,
	type Tool as McpTool,
	parseJsonRpcMessage,
	STATELESS_PROTOCOL_VERSION,
	SUPPORTED_PROTOCOL_VERSIONS,
	type ToolAnnotations,
} from "@earendil-works/pi-mcp";
import { ANTIGRAVITY_CLIENT_NAME } from "./antigravity-acp.ts";

export const ANTIGRAVITY_SHADOWED_TOOLS: ReadonlySet<string> = new Set(["todo", "ask_user_question"]);

/** Whether a Pi tool is hidden from Antigravity by native-equivalent exclusions or the configured denylist. */
export function isAntigravityExcludedTool(toolName: string, excludeMatcher?: (name: string) => boolean): boolean {
	return ANTIGRAVITY_SHADOWED_TOOLS.has(toolName) || (excludeMatcher?.(toolName) ?? false);
}

export interface AntigravityMcpToolDefinition {
	name: string;
	description: string;
	parameters: Tool["parameters"];
	annotations?: ToolAnnotations;
}

export interface AntigravityToolCallContext {
	signal: AbortSignal;
	onProgress?: (progress: number, total?: number, message?: string) => void;
}

export type AntigravityToolExecutor = (
	toolCall: ToolCall,
	context?: AntigravityToolCallContext,
) => Promise<AgentToolCallOutcome>;

export interface AntigravityToolsServer {
	config: { type: "http"; name: string; url: string; headers: [] };
	updateTools: (tools: readonly AntigravityMcpToolDefinition[]) => boolean;
	hasTool: (name: string) => boolean;
	getToolAnnotations: (name: string) => ToolAnnotations | undefined;
	close: () => void;
}

/** Serve the Pi session's tools to the local Antigravity ACP worker over Streamable HTTP (2025-11-25 & 2026-07-28). */
export async function openAntigravityTools(
	tools: readonly AntigravityMcpToolDefinition[],
	getExecutor: () => AntigravityToolExecutor | undefined,
): Promise<AntigravityToolsServer> {
	const path = `/${randomUUID()}`;
	let currentDefs: AntigravityMcpToolDefinition[] = [...tools];
	let mcpTools: McpTool[] = toMcpTools(currentDefs);
	let toolMap = indexTools(currentDefs);
	const sseClients = new Map<ServerResponse, { subscriptionId?: JsonRpcId }>();
	const inFlightCalls = new Map<JsonRpcId, AbortController>();

	const broadcastNotification = (method: string, params?: object) => {
		if (sseClients.size === 0) return;
		const record = params as Record<string, unknown> | undefined;
		for (const [client, meta] of sseClients) {
			if (client.destroyed || client.writableEnded) {
				sseClients.delete(client);
				continue;
			}
			const existingMeta =
				record && typeof record._meta === "object" && record._meta !== null
					? (record._meta as Record<string, unknown>)
					: undefined;
			const payloadParams =
				meta.subscriptionId !== undefined
					? {
							...(record ?? {}),
							_meta: {
								...existingMeta,
								"io.modelcontextprotocol/subscriptionId": meta.subscriptionId,
							},
						}
					: params;
			const frame = `data: ${JSON.stringify({
				jsonrpc: "2.0",
				method,
				...(payloadParams !== undefined ? { params: payloadParams } : {}),
			})}\n\n`;
			client.write(frame);
		}
	};

	const openSseClient = (response: ServerResponse, subscriptionId?: JsonRpcId, toolsListChanged?: boolean) => {
		response.writeHead(200, {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			Connection: "keep-alive",
		});
		response.flushHeaders();
		response.write(": ok\n\n");
		sseClients.set(response, { ...(subscriptionId !== undefined ? { subscriptionId } : {}) });
		if (subscriptionId !== undefined) {
			response.write(
				`data: ${JSON.stringify({
					jsonrpc: "2.0",
					method: "notifications/subscriptions/acknowledged",
					params: {
						notifications: { toolsListChanged: toolsListChanged !== false },
						_meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId },
					},
				})}\n\n`,
			);
		}
		const cleanup = () => sseClients.delete(response);
		response.once("close", cleanup);
		response.once("error", cleanup);
	};

	const server = createServer(async (request, response) => {
		if (request.url !== path || request.headers.origin !== undefined) {
			response.writeHead(403).end();
			return;
		}
		if (request.method === "GET") {
			const accept = request.headers.accept ?? "";
			if (!accept.includes("text/event-stream")) {
				response.writeHead(405, { Allow: "GET, POST, DELETE" }).end();
				return;
			}
			openSseClient(response);
			return;
		}
		if (request.method === "DELETE") {
			response.writeHead(200).end();
			return;
		}
		if (request.method !== "POST") {
			response.writeHead(405, { Allow: "GET, POST, DELETE" }).end();
			return;
		}
		let id: JsonRpcId | null = null;
		let streamingPost = false;
		try {
			let body = "";
			request.setEncoding("utf8");
			for await (const chunk of request) body += chunk;
			const message = parseJsonRpcMessage(JSON.parse(body));
			if (isJsonRpcNotification(message)) {
				if (
					message.method === "notifications/cancelled" &&
					typeof message.params === "object" &&
					message.params !== null
				) {
					const requestId = (message.params as { requestId?: unknown }).requestId;
					if (typeof requestId === "string" || typeof requestId === "number") {
						inFlightCalls.get(requestId)?.abort();
					}
				}
				response.writeHead(202).end();
				return;
			}
			if (!isJsonRpcRequest(message)) {
				response.writeHead(202).end();
				return;
			}
			id = message.id;
			if (message.method === "subscriptions/listen") {
				const notifications =
					typeof message.params === "object" && message.params !== null
						? (message.params as { notifications?: { toolsListChanged?: unknown } }).notifications
						: undefined;
				openSseClient(response, message.id, notifications?.toolsListChanged !== false);
				return;
			}
			const acceptSse = (request.headers.accept ?? "").includes("text/event-stream");
			const result = await dispatch(message.id, message.method, message.params, mcpTools, toolMap, getExecutor(), {
				inFlightCalls,
				broadcastNotification,
				beginProgressStream: acceptSse
					? () => {
							if (!streamingPost) {
								streamingPost = true;
								response.writeHead(200, {
									"Content-Type": "text/event-stream",
									"Cache-Control": "no-cache",
									Connection: "keep-alive",
								});
								response.flushHeaders();
							}
							return (method: string, params: object) => {
								if (!response.destroyed && !response.writableEnded) {
									response.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method, params })}\n\n`);
								}
							};
						}
					: undefined,
			});
			if (streamingPost) {
				if (!response.destroyed && !response.writableEnded) {
					response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
				}
			} else {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
			}
		} catch (error) {
			const errObj = { code: error instanceof McpError ? error.code : -32603, message: String(error) };
			if (streamingPost) {
				if (!response.destroyed && !response.writableEnded) {
					response.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id, error: errObj })}\n\n`);
				}
			} else {
				response.writeHead(200, { "Content-Type": "application/json" });
				response.end(JSON.stringify({ jsonrpc: "2.0", id, error: errObj }));
			}
		}
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	const { port } = server.address() as { port: number };
	return {
		config: { type: "http", name: ANTIGRAVITY_CLIENT_NAME, url: `http://127.0.0.1:${port}${path}`, headers: [] },
		updateTools: (nextTools: readonly AntigravityMcpToolDefinition[]): boolean => {
			if (toolListsEqual(currentDefs, nextTools)) return false;
			currentDefs = [...nextTools];
			mcpTools = toMcpTools(currentDefs);
			toolMap = indexTools(currentDefs);
			broadcastNotification("notifications/tools/list_changed");
			return true;
		},
		hasTool: (name: string) => toolMap.has(name),
		getToolAnnotations: (name: string) => toolMap.get(name)?.annotations,
		close: () => {
			for (const controller of inFlightCalls.values()) controller.abort();
			inFlightCalls.clear();
			for (const client of sseClients.keys()) {
				if (!client.destroyed && !client.writableEnded) client.end();
			}
			sseClients.clear();
			server.close();
			server.closeAllConnections();
		},
	};
}

function toMcpTools(defs: readonly AntigravityMcpToolDefinition[]): McpTool[] {
	return defs.map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters as Record<string, unknown>,
		...(tool.annotations ? { annotations: tool.annotations } : {}),
	}));
}

function indexTools(defs: readonly AntigravityMcpToolDefinition[]): Map<string, AntigravityMcpToolDefinition> {
	const map = new Map<string, AntigravityMcpToolDefinition>();
	for (const def of defs) map.set(def.name, def);
	return map;
}

function toolListsEqual(
	left: readonly AntigravityMcpToolDefinition[],
	right: readonly AntigravityMcpToolDefinition[],
): boolean {
	if (left === right) return true;
	if (left.length !== right.length) return false;
	for (let i = 0; i < left.length; i++) {
		const a = left[i];
		const b = right[i];
		if (a === b) continue;
		if (a.name !== b.name || a.description !== b.description) return false;
		if (!valuesEqual(a.parameters, b.parameters)) return false;
		if (!valuesEqual(a.annotations, b.annotations)) return false;
	}
	return true;
}

function valuesEqual(left: unknown, right: unknown): boolean {
	if (Object.is(left, right)) return true;
	if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false;
	if (Array.isArray(left) || Array.isArray(right)) {
		if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (!valuesEqual(left[i], right[i])) return false;
		}
		return true;
	}
	const a = left as Record<string, unknown>;
	const b = right as Record<string, unknown>;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	let countA = 0;
	for (const key of keysA) {
		if (a[key] === undefined) continue;
		countA++;
		if (!Object.hasOwn(b, key) || !valuesEqual(a[key], b[key])) return false;
	}
	let countB = 0;
	for (const key of keysB) {
		if (b[key] !== undefined) countB++;
	}
	return countA === countB;
}

async function dispatch(
	id: JsonRpcId,
	method: string,
	params: unknown,
	tools: McpTool[],
	toolMap: ReadonlyMap<string, AntigravityMcpToolDefinition>,
	execute: AntigravityToolExecutor | undefined,
	runtime: {
		inFlightCalls: Map<JsonRpcId, AbortController>;
		broadcastNotification: (method: string, params?: object) => void;
		beginProgressStream?: () => (method: string, params: object) => void;
	},
): Promise<unknown> {
	switch (method) {
		case "server/discover": {
			return {
				supportedVersions: [STATELESS_PROTOCOL_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS],
				capabilities: { tools: { listChanged: true } },
				_meta: {
					"io.modelcontextprotocol/serverInfo": { name: ANTIGRAVITY_CLIENT_NAME, version: "1.0.0" },
				},
			};
		}
		case "initialize": {
			const { protocolVersion } = params as { protocolVersion: (typeof SUPPORTED_PROTOCOL_VERSIONS)[number] };
			return {
				protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(protocolVersion)
					? protocolVersion
					: LATEST_PROTOCOL_VERSION,
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: ANTIGRAVITY_CLIENT_NAME, version: "1.0.0" },
			};
		}
		case "ping":
			return {};
		case "tools/list":
			return { tools };
		case "tools/call": {
			const {
				name,
				arguments: args = {},
				_meta,
			} = params as { name: string; arguments?: JsonObject; _meta?: { progressToken?: unknown } };
			if (!toolMap.has(name)) throw new McpError(-32602, `Unknown ${ANTIGRAVITY_CLIENT_NAME} tool ${name}`);
			if (!execute) throw new McpError(-32000, "No active Antigravity turn");
			const progressToken =
				typeof _meta?.progressToken === "string" || typeof _meta?.progressToken === "number"
					? _meta.progressToken
					: undefined;
			const controller = new AbortController();
			runtime.inFlightCalls.set(id, controller);
			try {
				let sendProgress: ((method: string, params: object) => void) | undefined;
				const onProgress =
					progressToken !== undefined
						? (progress: number, total?: number, message?: string) => {
								const progressParams = {
									progressToken,
									progress,
									...(total !== undefined ? { total } : {}),
									...(message !== undefined ? { message } : {}),
								};
								if (runtime.beginProgressStream) {
									sendProgress ??= runtime.beginProgressStream();
									sendProgress("notifications/progress", progressParams);
								} else {
									runtime.broadcastNotification("notifications/progress", progressParams);
								}
							}
						: undefined;
				const { result, isError } = await execute(
					{ type: "toolCall", id: randomUUID(), name, arguments: args },
					{ signal: controller.signal, ...(onProgress ? { onProgress } : {}) },
				);
				return {
					content: result.content,
					structuredContent: result.structuredContent,
					isError,
				};
			} finally {
				runtime.inFlightCalls.delete(id);
			}
		}
		default:
			throw new McpError(-32601, `Unsupported MCP method ${method}`);
	}
}
