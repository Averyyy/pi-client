import type { ToolCall } from "@earendil-works/pi-ai";
import type { AcpFormRequest } from "./core/antigravity-interactions.ts";
import type { AntigravityWorkspaceRequest } from "./core/antigravity-workspace.ts";

export {
	type AcpAntigravityTier,
	type AcpAvailableCommand,
	type AcpListedSession,
	type AcpUsageUpdate,
	ANTIGRAVITY_CLIENT_NAME,
	ANTIGRAVITY_PROVIDER,
	type AntigravityAttachResult,
	type AntigravityCatalogInfo,
	type AntigravityReplayedTurn,
	attachAntigravitySession,
	getAntigravityOsUser,
	listAntigravitySessions,
	logoutAntigravity,
	parseAntigravitySlashCommand,
	readAntigravityCatalog,
	readAntigravityModels,
} from "./core/antigravity-acp.ts";
export type {
	AntigravityNormalizedCall,
	AntigravityToolCategory,
} from "./core/antigravity-acp-protocol.ts";
export type { AntigravityInstructions } from "./core/antigravity-instructions.ts";
export {
	ANTIGRAVITY_NATIVE_TOOLS_CUSTOM_TYPE,
	type AntigravityNativeToolsEntryData,
	type AntigravityPlanSnapshot,
	type AntigravityPlanStep,
	type AntigravityPlanStepStatus,
	type AntigravityToolDisplay,
	isAntigravityNativeToolsEntryData,
} from "./core/antigravity-native-tools.ts";
export {
	type AcpCompactionUpdate,
	type AntigravityClient,
	type AntigravityCompactResult,
	AntigravityRuntime,
	type AntigravitySavedConversation,
	type AntigravitySavedState,
	latestAntigravityReplyDigest,
	normalizeSavedState,
} from "./core/antigravity-runtime.ts";
export {
	type AntigravitySubagentEvent,
	type AntigravitySubagentSnapshot,
	type AntigravitySubagentTreeNode,
	buildAntigravitySubagentTree,
} from "./core/antigravity-subagents.ts";
export type { AntigravityMcpToolDefinition, AntigravityToolCallContext } from "./core/antigravity-tools.ts";

export type AntigravityCallback =
	| { kind: "tool"; call: ToolCall }
	| { kind: "permission"; title: string; choices: string[] }
	| { kind: "question"; request: AcpFormRequest }
	| { kind: "workspace"; request: AntigravityWorkspaceRequest };
