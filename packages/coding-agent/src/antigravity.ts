import type { ToolCall } from "@earendil-works/pi-ai";
import type { AcpFormRequest } from "./core/antigravity-interactions.ts";
import type { AntigravityWorkspaceRequest } from "./core/antigravity-workspace.ts";

export {
	ANTIGRAVITY_CLIENT_NAME,
	ANTIGRAVITY_PROVIDER,
	getAntigravityOsUser,
	logoutAntigravity,
	readAntigravityModels,
} from "./core/antigravity-acp.ts";
export type { AntigravityInstructions } from "./core/antigravity-instructions.ts";
export {
	type AntigravityClient,
	type AntigravityCompactResult,
	AntigravityRuntime,
	type AntigravitySavedConversation,
	latestAntigravityReplyDigest,
} from "./core/antigravity-runtime.ts";

export type AntigravityCallback =
	| { kind: "tool"; call: ToolCall }
	| { kind: "permission"; title: string; choices: string[] }
	| { kind: "question"; request: AcpFormRequest }
	| { kind: "workspace"; request: AntigravityWorkspaceRequest };
