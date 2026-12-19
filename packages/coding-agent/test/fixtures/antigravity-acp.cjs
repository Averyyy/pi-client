const assert = require("node:assert/strict");
const { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { join } = require("node:path");
const { createInterface } = require("node:readline");

const lines = createInterface({ input: process.stdin });
assert.ok(!process.argv.includes("--login"));
// Every agy process of a test shares one trace and sign-in state, whatever its working directory.
const dir = process.env.PI_ACP_FIXTURE_DIR ?? process.cwd();
const extraArgs = process.argv.slice(2);
appendFileSync(join(dir, "argv.jsonl"), `${JSON.stringify(extraArgs)}\n`);
startAcp();

function startAcp() {
	let sessionId = process.env.PI_ACP_FIXTURE_SESSION_ID ?? "mock-agy-session";
	const models = [
		{ value: "gemini-test", name: "Gemini Test" },
		{ options: [{ value: "orchestrator-test", name: "Orchestrator (Argon)" }] },
	];
	const availableModels = [
		{ modelId: "gemini-test-off", name: "Gemini Test (Off)" },
		{ modelId: "gemini-test-medium", name: "Gemini Test (Medium)" },
		{ modelId: "gemini-test-high", name: "Gemini Test (High)" },
		{ modelId: "orchestrator-test", name: "Orchestrator (Argon)" },
	];
	let model = models[0].value;
	let effort = "medium";
	let mode = "default";
	let mcp;
	let mcpSubscribeAbort;
	let cancelId;
	let permission;
	let elicitation;
	let supportsForm;
	let clientCapabilities;
	let sessionCwd;
	let appendedSystemPrompt;
	let inFlightSteer;
	let nextClientRequest = 0;
	const clientRequests = new Map();
	const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
	const trace = (message) => appendFileSync(join(dir, "trace.jsonl"), `${JSON.stringify(message)}\n`);
	const sessionsPath = join(dir, "sessions.json");
	const readSessions = () => {
		if (!existsSync(sessionsPath)) return [];
		try {
			return JSON.parse(readFileSync(sessionsPath, "utf8"));
		} catch {
			return [];
		}
	};
	const recordSession = (id, cwd) => {
		const list = readSessions().filter((entry) => entry.sessionId !== id);
		list.unshift({
			sessionId: id,
			cwd,
			title: process.env.PI_ACP_FIXTURE_SESSION_TITLE ?? `Session ${id}`,
			updatedAt: new Date().toISOString(),
		});
		writeFileSync(sessionsPath, JSON.stringify(list));
	};
	const nextSessionId = () => {
		if (process.env.PI_ACP_FIXTURE_UNIQUE_SESSIONS !== "true") {
			return process.env.PI_ACP_FIXTURE_SESSION_ID ?? "mock-agy-session";
		}
		const counterPath = join(dir, "session-counter.txt");
		const next = existsSync(counterPath) ? Number(readFileSync(counterPath, "utf8")) + 1 : 1;
		writeFileSync(counterPath, String(next));
		return `mock-agy-session-${next}`;
	};
	const clientRequest = (method, params) =>
		new Promise((resolve) => {
			const id = `client-${++nextClientRequest}`;
			clientRequests.set(id, resolve);
			send({ id, method, params: { sessionId, ...params } });
		});
	const update = (sessionUpdate, text) =>
		send({ method: "session/update", params: { sessionId, update: { sessionUpdate, content: { type: "text", text } } } });
	const updateNative = (updatePayload, targetSessionId = sessionId) =>
		send({ method: "session/update", params: { sessionId: targetSessionId, update: updatePayload } });
	const emitInitUpdates = () => {
		updateNative({
			sessionUpdate: "available_commands_update",
			availableCommands: [
				{ name: "goal", description: "Run goal", input: { hint: "<objective>" } },
				{ name: "compact", description: "Compact Antigravity conversation" },
				{ name: "plan", description: "Plan mode workflow" },
				{ name: "swarm", description: "Swarm orchestration" },
			],
		});
		updateNative({ sessionUpdate: "usage_update", used: 0, size: 1048576 });
	};
	const stopMcpSubscription = () => {
		mcpSubscribeAbort?.abort();
		mcpSubscribeAbort = undefined;
	};
	const startMcpSubscription = async () => {
		if (!mcp || process.env.PI_ACP_FIXTURE_MCP_SUBSCRIBE !== "true" || mcpSubscribeAbort) return;
		const controller = new AbortController();
		mcpSubscribeAbort = controller;
		const response = await fetch(mcp.url, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: "sub-tools",
				method: "subscriptions/listen",
				params: { notifications: { toolsListChanged: true } },
			}),
			signal: controller.signal,
		});
		if (!response.ok || !response.body) return;
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		void (async () => {
			try {
				while (true) {
					const { done, value } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					const linesChunk = buffer.split(/\r?\n/);
					buffer = linesChunk.pop() ?? "";
					for (const lineChunk of linesChunk) {
						if (!lineChunk.startsWith("data: ")) continue;
						try {
							const payload = JSON.parse(lineChunk.slice(6));
							if (payload.method === "notifications/tools/list_changed") {
								await callMcp("tools/list");
							}
						} catch {}
					}
				}
			} catch {}
		})();
	};
	lines.on("close", stopMcpSubscription);
	const configs = () => [
		{ id: "model", type: "select", currentValue: model, options: models },
		{ id: "mode", category: "mode", type: "select", currentValue: mode,
			options: ["default", "auto"].map((value) => ({ value, name: value })) },
		...(model === "gemini-test" ? [{
			id: "effort", category: "thought_level", type: "select", currentValue: effort,
			options: ["off", "medium", "high"].map((value) => ({ value, name: value })),
		}] : []),
	];
	const callMcp = async (method, params) => {
		const response = await fetch(mcp.url, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		});
		assert.equal(response.status, 200);
		const message = await response.json();
		assert.equal(message.error, undefined);
		trace({ method: `mock/${method}`, result: message.result });
		return message.result;
	};
	lines.on("line", async (line) => {
		const message = JSON.parse(line);
		const { id, method, params } = message;
		assert.equal(message.jsonrpc, "2.0");
		trace(message);
		const reply = (result) => send({ id, result });
		switch (method) {
			case "initialize":
				assert.equal(params.protocolVersion, 1);
				clientCapabilities = params.clientCapabilities;
				supportsForm = clientCapabilities.elicitation?.form;
				const mcpHttp = process.env.PI_ACP_FIXTURE_MCP_HTTP;
				const allowResume = process.env.PI_ACP_FIXTURE_RESUME === "true";
				const allowEmbeddedContext = process.env.PI_ACP_FIXTURE_EMBEDDED_CONTEXT === "true";
				reply({
					protocolVersion: 1, agentInfo: { name: "antigravity-acp", version: "1.5.18" },
					agentCapabilities: {
						auth: { logout: {} },
						loadSession: true,
						...(mcpHttp !== undefined ? { mcpCapabilities: { http: mcpHttp === "true" } } : {}),
						promptCapabilities: { image: true, ...(allowEmbeddedContext ? { embeddedContext: true } : {}) },
						sessionCapabilities: {
							close: {},
							list: {},
							additionalDirectories: {},
							...(allowResume ? { resume: {} } : {}),
						},
						_meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
					},
				});
				break;
			case "session/new":
				if (!existsSync(join(dir, "signed-in"))) {
					send({ id, error: { code: -32000, message: "Authentication required" } });
					break;
				}
				sessionId = nextSessionId();
				[mcp] = params.mcpServers;
				assert.ok(
					extraArgs.length === 0 ||
					(extraArgs.length === 1 && extraArgs[0] === "--dangerously-skip-permissions"),
				);
				sessionCwd = params.cwd;
				appendedSystemPrompt = params._meta?.antigravity?.systemPrompt?.append;
				writeFileSync(join(dir, `session-${sessionId}`), "");
				recordSession(sessionId, sessionCwd);
				emitInitUpdates();
				await startMcpSubscription();
				reply({
					sessionId,
					configOptions: configs(),
					models: { availableModels, currentModelId: "gemini-test-medium" },
					_meta: { antigravity: { tier: { id: "g1-pro-tier", name: "Google AI Pro" } } },
				});
				break;
			case "session/close":
				assert.equal(params.sessionId, sessionId);
				stopMcpSubscription();
				reply({});
				break;
			case "session/list": {
				const all = readSessions();
				const filtered = params?.cwd ? all.filter((entry) => entry.cwd === params.cwd) : all;
				reply({ sessions: filtered.slice(0, params?.limit ?? 50) });
				break;
			}
			case "session/load":
				if (
					process.env.PI_ACP_FIXTURE_LOAD_NOT_FOUND === "true" ||
					!existsSync(join(dir, `session-${params.sessionId}`))
				) {
					send({ id, error: { code: -32002, message: "Session not found" } });
					break;
				}
				sessionId = params.sessionId;
				[mcp] = params.mcpServers;
				assert.ok(
					extraArgs.length === 0 ||
					(extraArgs.length === 1 && extraArgs[0] === "--dangerously-skip-permissions"),
				);
				sessionCwd = params.cwd;
				emitInitUpdates();
				await startMcpSubscription();
				send({ method: "session/update", params: { sessionId, update: {
					sessionUpdate: "user_message_chunk", content: { type: "text", text: "replayed" } } } });
				reply({
					configOptions: configs(),
					modes: null,
					_meta: { antigravity: { tier: { id: "g1-pro-tier", name: "Google AI Pro" } } },
				});
				break;
			case "session/resume":
				if (!existsSync(join(dir, `session-${params.sessionId}`))) {
					send({ id, error: { code: -32002, message: "Session not found" } });
					break;
				}
				sessionId = params.sessionId;
				[mcp] = params.mcpServers;
				sessionCwd = params.cwd;
				emitInitUpdates();
				await startMcpSubscription();
				reply({
					configOptions: configs(),
					modes: null,
					_meta: { antigravity: { tier: { id: "g1-pro-tier", name: "Google AI Pro" } } },
				});
				break;
			case "session/set_config_option":
				assert.equal(params.sessionId, sessionId);
				if (params.configId === "model") model = params.value;
				else if (params.configId === "effort") effort = params.value;
				else if (params.configId === "mode") mode = params.value;
				else throw new Error(`Unexpected ACP configuration ${params.configId}`);
				reply({ configOptions: configs() });
				break;
			case "session/prompt": {
				assert.equal(params.sessionId, sessionId);
				const text = params.prompt.filter((part) => part.type === "text").at(-1)?.text;
				const steerText = params.prompt
					.filter((part) => part.type === "text")
					.map((part) => part.text)
					.join("\n");
				if (inFlightSteer) {
					const previousReplyId = inFlightSteer.steered ? inFlightSteer.replyId : inFlightSteer.turnId;
					inFlightSteer.steered = true;
					inFlightSteer.texts.push(steerText);
					inFlightSteer.replyId = id;
					send({ id: previousReplyId, result: { stopReason: "end_turn" } });
					break;
				}
				if (text === "cancel") {
					cancelId = id;
					break;
				}
				if (text === "/compact") {
					if (process.env.PI_ACP_FIXTURE_COMPACT_USED !== undefined) {
						const used = Number(process.env.PI_ACP_FIXTURE_COMPACT_USED);
						if (Number.isFinite(used) && used >= 0) {
							updateNative({ sessionUpdate: "usage_update", used, size: 1048576 });
						}
					}
					// Real agy 1.5.18 compacts with no agent_message_chunk output.
					reply({ stopReason: "end_turn" });
					break;
				}
				if (text === "/compact cancel") {
					cancelId = id;
					break;
				}
				if (text === "/compact fail") {
					updateNative({ sessionUpdate: "compaction_update", compactionId: "compact-fail", status: "in_progress" });
					updateNative({
						sessionUpdate: "compaction_update",
						compactionId: "compact-fail",
						status: "failed",
						error: "Antigravity compaction failed",
					});
					reply({ stopReason: "end_turn" });
					break;
				}
				if (text === "/compact updates") {
					updateNative({ sessionUpdate: "compaction_update", compactionId: "compact-updates", status: "in_progress" });
					updateNative({
						sessionUpdate: "compaction_summary_chunk",
						compactionId: "compact-updates",
						content: { type: "text", text: "agy manual summary" },
					});
					updateNative({ sessionUpdate: "compaction_update", compactionId: "compact-updates", status: "completed" });
					reply({ stopReason: "end_turn" });
					break;
				}
				if (text?.startsWith("/compact ")) {
					update("agent_message_chunk", `Compacted: ${text.slice("/compact ".length)}`);
					reply({ stopReason: "end_turn" });
					break;
				}
				update("agent_thought_chunk", "Planning");
				if (text === "steer-tools") {
					const active = { turnId: id, replyId: id, steered: false, texts: [] };
					inFlightSteer = active;
					try {
						await callMcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agy", version: "1.5.18" } });
						await callMcp("tools/call", { name: "lookup", arguments: { key: "step1" } });
						if (active.steered) {
							await new Promise((resolve) => setTimeout(resolve, 40));
							update("agent_message_chunk", `steered: ${active.texts.join(" + ")}`);
							send({ id: active.replyId, result: { stopReason: "end_turn" } });
						} else {
							await callMcp("tools/call", { name: "lookup", arguments: { key: "step2" } });
							update("agent_message_chunk", "all-steps");
							reply({ stopReason: "end_turn" });
						}
					} finally {
						if (inFlightSteer === active) inFlightSteer = undefined;
					}
					break;
				}
				if (text === "steer-native") {
					const active = { turnId: id, replyId: id, steered: false, texts: [] };
					inFlightSteer = active;
					try {
						updateNative({
							sessionUpdate: "tool_call",
							toolCallId: "native-slow",
							title: "Slow native read",
							kind: "read",
							status: "in_progress",
							locations: [{ path: `${sessionCwd}/notes.txt`, line: 1 }],
						});
						while (!active.steered) {
							await new Promise((resolve) => setTimeout(resolve, 10));
						}
						await new Promise((resolve) => setTimeout(resolve, 30));
						updateNative({
							sessionUpdate: "tool_call_update",
							toolCallId: "native-slow",
							status: "completed",
							rawOutput: { lines: 1 },
						});
						update("agent_message_chunk", `steered-native: ${active.texts.join(" + ")}`);
						send({ id: active.replyId, result: { stopReason: "end_turn" } });
					} finally {
						if (inFlightSteer === active) inFlightSteer = undefined;
					}
					break;
				}
				if (text === "custom" || text === "custom-error" || text === "custom-cancel" || text === "interactions") {
					await callMcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agy", version: "1.5.9" } });
					const { tools } = await callMcp("tools/list");
					assert.ok(tools.some((tool) => tool.name === "lookup"));
					assert.ok(tools.every(({ name }) => name !== "todo" && name !== "ask_user_question"));
					updateNative({ sessionUpdate: "tool_call", toolCallId: "mcp-lookup-1", name: "mcp_avery-ui_lookup",
						title: "Run mcp_avery-ui_lookup", kind: "other", status: "in_progress" });
					const tool = await callMcp("tools/call", { name: "lookup", arguments: { key: text === "custom-error" ? "fail" : "答案" } });
					updateNative({ sessionUpdate: "tool_call_update", toolCallId: "mcp-lookup-1", name: "mcp_avery-ui_lookup",
						title: "Run mcp_avery-ui_lookup", kind: "other", status: tool.isError ? "failed" : "completed" });
					if (text === "custom-error") {
						assert.equal(tool.isError, true);
						send({ id, error: { code: -32603, message: "Antigravity prompt failed" } });
						break;
					}
					if (text === "custom-cancel") {
						cancelId = id;
						break;
					}
					if (text === "interactions") {
						assert.ok(supportsForm);
						updateNative({ sessionUpdate: "plan", entries: [{ content: "Review choices", priority: "high", status: "in_progress" }] });
						updateNative({ sessionUpdate: "tool_call", toolCallId: "native-1", title: "Read a file", kind: "read",
							status: "in_progress", locations: [{ path: `${sessionCwd}/notes.txt`, line: 1 }] });
						updateNative({ sessionUpdate: "tool_call_update", toolCallId: "native-1",
							content: [{ type: "content", content: { type: "text", text: "first chunk" } }] });
						updateNative({ sessionUpdate: "tool_call_update", toolCallId: "native-1", status: "completed", rawOutput: { lines: 2 } });
						updateNative({ sessionUpdate: "tool_call", toolCallId: "native-2", title: "Search for TODO", kind: "search",
							status: "completed", rawOutput: { hits: 1 } });
						const answer = new Promise((resolve) => { elicitation = resolve; });
						send({ id: "elicitation", method: "elicitation/create", params: {
							sessionId, mode: "form", message: "Pick a strategy", requestedSchema: {
								type: "object", properties: {
									choice: { type: "string", oneOf: [{ const: "balanced", title: "Balanced" }, { const: "fast", title: "Fast" }] },
									features: { type: "array", items: { enum: ["Audit", "Metrics"] }, minItems: 1 },
									note: { type: "string" },
								}, required: ["choice", "features"],
							},
						} });
						update("agent_message_chunk", JSON.stringify(await answer));
						updateNative({ sessionUpdate: "plan", entries: [] });
						updateNative({ sessionUpdate: "plan_update", plan: { type: "items", planId: "steps",
							entries: [{ content: "Review choices", priority: "high", status: "completed" }] } });
					} else {
						update("agent_message_chunk", tool.content[0].text);
					}
				} else if (text === "native-choice") {
					const toolCallId = "named-question";
					updateNative({ sessionUpdate: "tool_call", toolCallId, name: "ask_question", title: "Pick the scope" });
					const outcome = new Promise((resolve) => { permission = resolve; });
					send({ id: "permission", method: "session/request_permission", params: {
						sessionId, toolCall: { toolCallId, title: "Pick the scope" },
						options: [{ optionId: "repo", name: "Repo" }, { optionId: "file", name: "File" }],
					} });
					update("agent_message_chunk", (await outcome).optionId);
				} else if (text === "compact" || text === "compact-with-usage") {
					assert.ok(clientCapabilities.session?.compaction);
					if (text === "compact-with-usage") {
						updateNative({ sessionUpdate: "usage_update", used: 52428, size: 1048576 });
					}
					updateNative({ sessionUpdate: "compaction_update", compactionId: "compaction-1", status: "in_progress" });
					updateNative({ sessionUpdate: "compaction_summary_chunk", compactionId: "compaction-1",
						content: { type: "text", text: "agy summary" } });
					updateNative({ sessionUpdate: "compaction_update", compactionId: "compaction-1", status: "completed" });
					update("agent_message_chunk", "compacted");
				} else if (text === "parallel") {
					await callMcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agy", version: "1.5.17" } });
					const [first, second] = await Promise.all(
						["first", "second"].map((key) => callMcp("tools/call", { name: "lookup", arguments: { key } })),
					);
					update("agent_message_chunk", `${first.content[0].text}+${second.content[0].text}`);
				} else if (text?.startsWith("codemode ")) {
					const code = text.slice("codemode ".length);
					await callMcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agy", version: "1.5.18" } });
					await callMcp("tools/list");
					const tool = await callMcp("tools/call", { name: "codemode", arguments: { code } });
					update("agent_message_chunk", tool.content.map((block) => block.text ?? "").join(""));
				} else if (text?.startsWith("read-skill ")) {
					const name = text.slice("read-skill ".length);
					const pattern = new RegExp(`<skill>\\s*<name>${name}</name>[\\s\\S]*?<location>([^<]+)</location>`);
					const match = (appendedSystemPrompt ?? "").match(pattern);
					assert.ok(match, `Skill ${name} missing from appended system prompt`);
					const filePath = match[1].replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
					if (mcp) {
						await callMcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agy", version: "1.5.18" } });
						const tool = await callMcp("tools/call", { name: "read", arguments: { path: filePath } });
						update("agent_message_chunk", tool.content[0].text);
					} else {
						const content = readFileSync(filePath, "utf8");
						update("agent_message_chunk", content);
					}
				} else if (text === "workspace") {
					assert.ok(clientCapabilities.fs.readTextFile && clientCapabilities.fs.writeTextFile && clientCapabilities.terminal);
					const read = await clientRequest("fs/read_text_file", { path: `${sessionCwd}/notes.txt`, line: 2, limit: 1 });
					await clientRequest("fs/write_text_file", { path: `${sessionCwd}/out/result.txt`, content: "written" });
					updateNative({ sessionUpdate: "tool_call", toolCallId: "command", title: "Run node", kind: "execute", status: "in_progress" });
					const { terminalId } = await clientRequest("terminal/create", {
						command: process.execPath, args: ["-e", "process.stdout.write('terminal ok')"], outputByteLimit: 8,
					});
					updateNative({ sessionUpdate: "tool_call_update", toolCallId: "command", content: [{ type: "terminal", terminalId }] });
					const exit = await clientRequest("terminal/wait_for_exit", { terminalId });
					const output = await clientRequest("terminal/output", { terminalId });
					updateNative({ sessionUpdate: "tool_call_update", toolCallId: "command", status: "completed" });
					await clientRequest("terminal/release", { terminalId });
					update("agent_message_chunk", JSON.stringify({ read: read.content, exit, output }));
				} else if (text === "permission") {
					const outcome = new Promise((resolve) => { permission = resolve; });
					send({ id: "permission", method: "session/request_permission", params: {
						sessionId, toolCall: { title: "Run native tool" }, options: [{ optionId: "allow", name: "Allow once" }],
					} });
					update("agent_message_chunk", (await outcome).outcome);
				} else if (text === "subagents") {
					assert.ok(clientCapabilities.subagents);
					updateNative({
						sessionUpdate: "tool_call",
						toolCallId: "spawn-1",
						title: "Explore repo",
						kind: "other",
						status: "in_progress",
						content: [{ type: "session", sessionId: "child-1" }],
					});
					updateNative({
						sessionUpdate: "subagent_update",
						subagentSessionId: "child-1",
						title: "Explore repo",
						status: "running",
					});
					updateNative({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Checking files" } }, "child-1");
					updateNative({
						sessionUpdate: "tool_call",
						toolCallId: "child-tool-1",
						title: "Read main.ts",
						kind: "read",
						status: "in_progress",
					}, "child-1");
					updateNative({
						sessionUpdate: "tool_call_update",
						toolCallId: "child-tool-1",
						status: "completed",
						rawOutput: "ok",
					}, "child-1");
					const childPerm = new Promise((resolve) => { permission = resolve; });
					send({
						id: "permission",
						method: "session/request_permission",
						params: {
							sessionId: "child-1",
							toolCall: { toolCallId: "child-perm-1", title: "Inspect config" },
							options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
						},
					});
					const outcome = await childPerm;
					updateNative({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `Subagent perm: ${outcome.outcome}` } }, "child-1");
					updateNative({
						sessionUpdate: "subagent_update",
						subagentSessionId: "child-1",
						status: "completed",
						finalText: `Subagent perm: ${outcome.outcome}`,
					});
					updateNative({ sessionUpdate: "tool_call_update", toolCallId: "spawn-1", status: "completed" });
					updateNative({ sessionUpdate: "usage_update", used: 4096, size: 1048576 });
					update("agent_message_chunk", `subagents-done:${outcome.outcome}`);
				} else if (text === "usage-turn" || text?.startsWith("usage-turn:")) {
					const rawUsed = text === "usage-turn" ? 52428 : Number(text.slice("usage-turn:".length));
					const used = Number.isFinite(rawUsed) && rawUsed >= 0 ? rawUsed : 52428;
					updateNative({ sessionUpdate: "usage_update", used, size: 1048576 });
					update("agent_message_chunk", "usage-updated");
				} else if (text === "deferred-call") {
					await callMcp("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "agy", version: "1.5.18" } });
					await callMcp("tools/list");
					const tool = await callMcp("tools/call", { name: "deferred_tool", arguments: { key: "alpha" } });
					update("agent_message_chunk", tool.content[0].text);
				} else if (text === "auto-approve-check") {
					const readOutcome = new Promise((resolve) => { permission = resolve; });
					send({
						id: "permission",
						method: "session/request_permission",
						params: {
							sessionId,
							toolCall: { toolCallId: "mcp-read-1", name: "mcp_avery-ui_read", kind: "other", title: "Run mcp_avery-ui_read" },
							options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
						},
					});
					const readDecision = await readOutcome;
					const bashOutcome = new Promise((resolve) => { permission = resolve; });
					send({
						id: "permission",
						method: "session/request_permission",
						params: {
							sessionId,
							toolCall: { toolCallId: "mcp-bash-1", name: "mcp_avery-ui_bash", kind: "other", title: "Run mcp_avery-ui_bash" },
							options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
						},
					});
					const bashDecision = await bashOutcome;
					update("agent_message_chunk", JSON.stringify({ read: readDecision, bash: bashDecision }));
				} else if (text?.startsWith("/goal ")) {
					update("agent_message_chunk", `agy-cmd:${text}`);
				} else if (text === "server-gate") {
					const hostOutcome = new Promise((resolve) => { permission = resolve; });
					send({ id: "permission", method: "session/request_permission", params: {
						sessionId,
						toolCall: { toolCallId: "host-read", name: "read_file", kind: "read", title: "Read host file" },
						options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
					} });
					const hostDecision = await hostOutcome;
					const mcpOutcome = new Promise((resolve) => { permission = resolve; });
					send({ id: "permission", method: "session/request_permission", params: {
						sessionId,
						toolCall: { toolCallId: "mcp-read", name: "mcp_avery-ui_read", kind: "other", title: "Run mcp_avery-ui_read" },
						options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
					} });
					const mcpDecision = await mcpOutcome;
					update("agent_message_chunk", JSON.stringify({ host: hostDecision, mcp: mcpDecision }));
				} else {
					update("agent_message_chunk", `${model}: `);
					update("agent_message_chunk", text);
				}
				reply({ stopReason: "end_turn" });
				break;
			}
			case "session/cancel":
				assert.equal(params.sessionId, sessionId);
				if (cancelId !== undefined) {
					const targetId = cancelId;
					cancelId = undefined;
					send({ id: targetId, result: { stopReason: "cancelled" } });
				} else if (inFlightSteer) {
					const targetId = inFlightSteer.steered ? inFlightSteer.replyId : inFlightSteer.turnId;
					inFlightSteer = undefined;
					send({ id: targetId, result: { stopReason: "cancelled" } });
				}
				break;
			case "logout":
				if (existsSync(join(dir, "signed-in"))) unlinkSync(join(dir, "signed-in"));
				reply({});
				break;
			case undefined:
				if (clientRequests.has(id)) {
					clientRequests.get(id)(message.result ?? { error: message.error });
					clientRequests.delete(id);
				} else if (id === "elicitation") elicitation(message.result ?? message.error);
				else {
					assert.equal(id, "permission");
					permission(message.result.outcome);
				}
				break;
			default:
				throw new Error(`Unexpected ACP method ${method}`);
		}
	});
}
