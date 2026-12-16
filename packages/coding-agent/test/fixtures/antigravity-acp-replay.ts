// Real JSON-RPC `session/update` frames captured from `agy 1.5.18` (gemini-4-hydrogen, low) plus adversarial edge-case sequences.
import type { JsonObject } from "@earendil-works/pi-ai";

export interface AcpReplayEnvelope {
	sessionId: string;
	update: JsonObject;
}

export const REPLAY_ROOT_SESSION_ID = "11119ab6-00b2-46a2-9f90-1035299838ff";
export const REPLAY_WORKSPACE_ROOT = "C:\\Users\\Avery\\AppData\\Local\\Temp\\agy-probe-1";
export const REPLAY_CHILD_UUID = "688168cd-6c1f-4d66-ba04-50083848166e";
export const REPLAY_GRANDCHILD_UUID = "7a9211be-1234-4abc-9def-112233445566";

/** Captured `agy 1.5.18` workflow: update_steps, read_file, edit_file, run_command, cron schedule, manage_task, one-shot schedule. */
export const AGY_LIVE_CORE_WORKFLOW_FRAMES: AcpReplayEnvelope[] = [
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: { sessionUpdate: "current_mode_update", currentModeId: "auto" },
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: { sessionUpdate: "session_info_update", title: "File Inspection And Editing Workflow" },
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: { sessionUpdate: "usage_update", used: 12665, size: 1048576 },
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_15930399649714667309",
			name: "update_steps",
			args: {
				steps: [
					{ status: "in_progress", title: "Inspect file" },
					{ status: "pending", title: "Edit file" },
					{ status: "pending", title: "Schedule check" },
				],
			},
			status: "in_progress",
			kind: "other",
			title: "Run update_steps",
			rawInput: {
				steps: [
					{ status: "in_progress", title: "Inspect file" },
					{ status: "pending", title: "Edit file" },
					{ status: "pending", title: "Schedule check" },
				],
			},
		},
	},
	// Identical duplicate update_steps frame (must be idempotent, zero extra UI emissions)
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_15930399649714667309",
			name: "update_steps",
			args: {
				steps: [
					{ status: "in_progress", title: "Inspect file" },
					{ status: "pending", title: "Edit file" },
					{ status: "pending", title: "Schedule check" },
				],
			},
			status: "completed",
			kind: "other",
			title: "Run update_steps",
			rawInput: {
				steps: [
					{ status: "in_progress", title: "Inspect file" },
					{ status: "pending", title: "Edit file" },
					{ status: "pending", title: "Schedule check" },
				],
			},
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_15930399649714665408",
			name: "read_file",
			args: { Path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`, StartLine: 1, EndLine: 10 },
			status: "in_progress",
			kind: "read",
			title: "File sample.txt",
			locations: [{ path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`, line: 1 }],
			rawInput: { Path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`, StartLine: 1, EndLine: 10 },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_15930399649714665408",
			name: "read_file",
			args: { Path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`, StartLine: 1, EndLine: 10 },
			status: "completed",
			kind: "read",
			title: "File /C:/Users/Avery/AppData/Local/Temp/agy-probe-1/sample.txt",
			locations: [{ path: "/C:/Users/Avery/AppData/Local/Temp/agy-probe-1/sample.txt" }],
			rawInput: { Path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`, StartLine: 1, EndLine: 10 },
			rawOutput: { lines: 2 },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_15663984416386306860",
			name: "edit_file",
			args: {
				Path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`,
				Replacement: "line two",
				Target: "line 2",
			},
			status: "in_progress",
			kind: "edit",
			title: "File sample.txt",
			locations: [{ path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt` }],
			rawInput: {
				Path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`,
				Replacement: "line two",
				Target: "line 2",
			},
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_15663984416386306860",
			name: "edit_file",
			args: {
				Path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`,
				Replacement: "line two",
				Target: "line 2",
			},
			status: "completed",
			kind: "edit",
			title: "File /C:/Users/Avery/AppData/Local/Temp/agy-probe-1/sample.txt",
			locations: [{ path: "/C:/Users/Avery/AppData/Local/Temp/agy-probe-1/sample.txt" }],
			rawInput: {
				Path: `${REPLAY_WORKSPACE_ROOT}\\sample.txt`,
				Replacement: "line two",
				Target: "line 2",
			},
			rawOutput: {},
			content: [
				{
					type: "diff",
					path: "/C:/Users/Avery/AppData/Local/Temp/agy-probe-1/sample.txt",
					newText: "hello world\nline two\n",
					oldText: "hello world\nline 2\n",
				},
			],
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_15663984416386309663",
			name: "update_steps",
			args: {
				steps: [
					{ status: "done", title: "Inspect file" },
					{ status: "done", title: "Edit file" },
					{ status: "in_progress", title: "Schedule check" },
				],
			},
			status: "in_progress",
			kind: "other",
			title: "Run update_steps",
			rawInput: {
				steps: [
					{ status: "done", title: "Inspect file" },
					{ status: "done", title: "Edit file" },
					{ status: "in_progress", title: "Schedule check" },
				],
			},
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_15663984416386308370",
			name: "run_command",
			args: { CommandLine: "echo probe_ok", WaitMsBeforeAsync: 5000, toolSummary: "Echo probe_ok" },
			status: "in_progress",
			kind: "execute",
			title: "echo probe_ok",
			rawInput: { CommandLine: "echo probe_ok", WaitMsBeforeAsync: 5000, toolSummary: "Echo probe_ok" },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_15663984416386308370",
			name: "run_command",
			args: { CommandLine: "echo probe_ok", WaitMsBeforeAsync: 5000, toolSummary: "Echo probe_ok" },
			status: "completed",
			kind: "execute",
			title: "echo probe_ok",
			rawInput: { CommandLine: "echo probe_ok", WaitMsBeforeAsync: 5000, toolSummary: "Echo probe_ok" },
			rawOutput: {
				output:
					"Created At: 2026-12-16T17:07:41+08:00\nCompleted At: 2026-12-16T17:07:42+08:00\nCommand exited with code 0.\n\nCommand output:\nprobe_ok\r\n",
				exit_code: 0,
			},
			content: [
				{
					type: "content",
					content: {
						type: "text",
						text: "Created At: 2026-12-16T17:07:41+08:00\nCompleted At: 2026-12-16T17:07:42+08:00\nCommand exited with code 0.\n\nCommand output:\nprobe_ok\r\n",
					},
				},
			],
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_4227222518389417754",
			name: "schedule",
			args: {
				CronExpression: "*/5 * * * *",
				Prompt: "periodic check",
				IsDaemon: true,
				ExactTiming: true,
				MaxIterations: 3,
			},
			status: "in_progress",
			kind: "other",
			title: "Run schedule",
			rawInput: {
				CronExpression: "*/5 * * * *",
				Prompt: "periodic check",
				IsDaemon: true,
				ExactTiming: true,
				MaxIterations: 3,
			},
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_4227222518389416457",
			name: "manage_task",
			args: { Action: "list" },
			status: "in_progress",
			kind: "other",
			title: "Run manage_task",
			rawInput: { Action: "list" },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_4227222518389416457",
			name: "manage_task",
			args: { Action: "list" },
			status: "completed",
			kind: "other",
			title: "Run manage_task",
			rawInput: { Action: "list" },
			rawOutput: { tasks: [{ taskId: `${REPLAY_ROOT_SESSION_ID}/task-9`, status: "RUNNING" }] },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_2382322223961842368",
			name: "manage_task",
			args: { Action: "kill", TaskId: `${REPLAY_ROOT_SESSION_ID}/task-9` },
			status: "completed",
			kind: "other",
			title: "Run manage_task",
			rawInput: { Action: "kill", TaskId: `${REPLAY_ROOT_SESSION_ID}/task-9` },
			rawOutput: { killed: true },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_4227222518389417754",
			name: "schedule",
			status: "completed",
			kind: "other",
			title: "Run schedule",
			rawOutput: { taskId: `${REPLAY_ROOT_SESSION_ID}/task-9`, registered: true },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_2382322223961842589",
			name: "schedule",
			args: { DurationSeconds: 15, Prompt: "one-shot wake", TimerCondition: "any" },
			status: "in_progress",
			kind: "other",
			title: "Run schedule",
			rawInput: { DurationSeconds: 15, Prompt: "one-shot wake", TimerCondition: "any" },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_2382322223961842810",
			name: "update_steps",
			args: {
				steps: [
					{ status: "done", title: "Inspect file" },
					{ status: "done", title: "Edit file" },
					{ status: "done", title: "Schedule check" },
				],
			},
			status: "completed",
			kind: "other",
			title: "Run update_steps",
			rawInput: {
				steps: [
					{ status: "done", title: "Inspect file" },
					{ status: "done", title: "Edit file" },
					{ status: "done", title: "Schedule check" },
				],
			},
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_2382322223961842589",
			name: "schedule",
			status: "completed",
			kind: "other",
			title: "Run schedule",
			rawOutput: { fired: true, reason: "elapsed" },
		},
	},
];

/** Search, write_file, failed read_file, delayed rawInput, empty clobber, out-of-order terminal, and unknown future tool. */
export const AGY_DELAYED_AND_EDGE_FRAMES: AcpReplayEnvelope[] = [
	// 1. search_web captured shape
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_1309569788121629201",
			name: "search_web",
			args: { query: "ACP Agent Client Protocol spec" },
			status: "in_progress",
			kind: "search",
			title: '"ACP Agent Client Protocol spec" on Web',
			rawInput: { query: "ACP Agent Client Protocol spec" },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_1309569788121629201",
			status: "completed",
			rawOutput: { urls: ["https://agentclientprotocol.com"], hits: 1 },
		},
	},
	// 2. write_file + failed read_file
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_6449384745159835998",
			name: "write_file",
			args: { Content: "created", Path: `${REPLAY_WORKSPACE_ROOT}\\bar.txt` },
			status: "completed",
			kind: "edit",
			title: "File /C:/Users/Avery/AppData/Local/Temp/agy-probe-1/bar.txt",
			locations: [{ path: "/C:/Users/Avery/AppData/Local/Temp/agy-probe-1/bar.txt" }],
			rawInput: { Content: "created", Path: `${REPLAY_WORKSPACE_ROOT}\\bar.txt` },
			content: [
				{ type: "diff", path: "/C:/Users/Avery/AppData/Local/Temp/agy-probe-1/bar.txt", newText: "created" },
			],
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_9000699149357267192",
			name: "read_file",
			args: { Path: `${REPLAY_WORKSPACE_ROOT}\\does-not-exist-xyz.txt` },
			status: "failed",
			kind: "read",
			title: "File /C:/Users/Avery/AppData/Local/Temp/agy-probe-1/does-not-exist-xyz.txt",
			locations: [{ path: "/C:/Users/Avery/AppData/Local/Temp/agy-probe-1/does-not-exist-xyz.txt" }],
			rawInput: { Path: `${REPLAY_WORKSPACE_ROOT}\\does-not-exist-xyz.txt` },
			rawOutput: "file does not exist",
			content: [{ type: "content", content: { type: "text", text: "file does not exist" } }],
		},
	},
	// 3. Delayed rawInput + fragmented arrival + empty-field clobber + out-of-order late update
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_delayed_sched",
			name: "schedule",
			title: "Run schedule",
			kind: "other",
			status: "pending",
			rawInput: {},
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_delayed_sched",
			status: "in_progress",
			rawInput: { DurationSeconds: 30, nested: { mode: "fast", retries: 2 } },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_delayed_sched",
			status: "in_progress",
			rawInput: { Prompt: "check build", nested: { region: "us-east" } },
		},
	},
	// Empty clobber attempt must preserve DurationSeconds, Prompt, and nested fields
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_delayed_sched",
			status: "completed",
			rawInput: { Prompt: "", nested: {} },
			rawOutput: { scheduled: true, exit_code: 0 },
		},
	},
	// Out-of-order stale frame after completion must NOT revert status back to in_progress
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_delayed_sched",
			status: "in_progress",
			rawInput: { extraNote: "arrived-late" },
			rawOutput: {},
		},
	},
	// 4. Unknown future tool with _meta and extra top-level protocol field
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_future_deploy",
			name: "deploy_preview",
			kind: "other",
			title: "Deploy Preview Environment",
			status: "in_progress",
			rawInput: { environment: "staging", flags: ["canary", "edge"], dryRun: false },
			_meta: { vendor: "antigravity", traceId: "tr-99" },
			protocolTag: "v2-preview",
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_future_deploy",
			status: "completed",
			rawOutput: { url: "https://preview.example.com", healthy: true, instances: 2 },
		},
	},
];

/** Captured parallel invoke_subagent + `<childUuid>:<callId>` child tool + multi-level grandchild nesting. */
export const AGY_SUBAGENT_TREE_FRAMES: AcpReplayEnvelope[] = [
	// Child 1 launched via real `invoke_subagent` (status=completed means async launch succeeded)
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "call_invoke_alpha",
			name: "invoke_subagent",
			args: {
				Model: "flash_lite",
				Prompt: "Inspect alpha.ts and launch grandchild verifier.",
				Role: "Alpha Reader",
				TypeName: "research",
			},
			status: "in_progress",
			kind: "other",
			title: "Run invoke_subagent",
			rawInput: {
				Model: "flash_lite",
				Prompt: "Inspect alpha.ts and launch grandchild verifier.",
				Role: "Alpha Reader",
				TypeName: "research",
			},
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: "call_invoke_alpha",
			name: "invoke_subagent",
			status: "completed",
			content: [{ type: "session", sessionId: REPLAY_CHILD_UUID, title: "Alpha Reader" }],
		},
	},
	// Real agy 1.5.18 `<childUuid>:<innerCallId>` routed on the root session
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: `${REPLAY_CHILD_UUID}:call_16111326774710352376`,
			name: "run_command",
			args: { CommandLine: "echo child_ok", NotificationTimeoutSeconds: 30, WaitMsBeforeAsync: 5000 },
			status: "pending",
			kind: "execute",
			title: "echo child_ok",
			rawInput: { CommandLine: "echo child_ok", NotificationTimeoutSeconds: 30, WaitMsBeforeAsync: 5000 },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId: `${REPLAY_CHILD_UUID}:call_16111326774710352376`,
			status: "completed",
			rawOutput: { output: "child_ok\r\n", exit_code: 0 },
		},
	},
	// Child 1 spawns Grandchild via child session update
	{
		sessionId: REPLAY_CHILD_UUID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "child-spawn-gc",
			name: "invoke_subagent",
			title: "Grandchild Verifier",
			kind: "other",
			status: "in_progress",
			rawInput: { Role: "Verifier", TypeName: "research", Model: "flash_lite" },
			content: [{ type: "session", sessionId: REPLAY_GRANDCHILD_UUID }],
		},
	},
	{
		sessionId: REPLAY_CHILD_UUID,
		update: {
			sessionUpdate: "subagent_update",
			subagentSessionId: REPLAY_GRANDCHILD_UUID,
			title: "Grandchild Verifier",
			status: "running",
		},
	},
	{
		sessionId: REPLAY_GRANDCHILD_UUID,
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "gc-read-1",
			name: "read_file",
			kind: "read",
			title: "Read alpha.ts",
			status: "completed",
			rawInput: { Path: "alpha.ts", StartLine: 1, EndLine: 20 },
			rawOutput: { content: "export const alpha = 42;" },
		},
	},
	{
		sessionId: REPLAY_CHILD_UUID,
		update: {
			sessionUpdate: "subagent_update",
			subagentSessionId: REPLAY_GRANDCHILD_UUID,
			status: "completed",
			finalText: "alpha=42 verified",
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "subagent_update",
			subagentSessionId: REPLAY_CHILD_UUID,
			status: "completed",
			finalText: "Alpha Reader finished with child_ok",
		},
	},
	// Concurrent second child via subagent_update directly
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "subagent_update",
			subagentSessionId: "child-beta",
			title: "Beta Reader",
			role: "Beta Reader",
			typeName: "research",
			model: "flash_lite",
			status: "running",
		},
	},
	{
		sessionId: "child-beta",
		update: {
			sessionUpdate: "tool_call",
			toolCallId: "beta-read-1",
			name: "read_file",
			kind: "read",
			title: "Read beta.ts",
			status: "completed",
			rawInput: { Path: "beta.ts" },
			rawOutput: { content: "export const beta = 99;" },
		},
	},
	{
		sessionId: REPLAY_ROOT_SESSION_ID,
		update: {
			sessionUpdate: "subagent_update",
			subagentSessionId: "child-beta",
			status: "completed",
			finalText: "beta=99",
		},
	},
];
