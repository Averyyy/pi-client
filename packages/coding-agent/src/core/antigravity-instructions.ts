// Pi's context files and skills, translated into ACP systemPrompt.append text for agy.
import { dirname } from "node:path";
import { pathsEqual } from "../utils/paths.ts";
import { ANTIGRAVITY_CLIENT_NAME } from "./antigravity-acp.ts";
import type { ResourceLoader } from "./resource-loader.ts";

/**
 * The user's own Pi instructions forwarded to agy per session: context files (`AGENTS.md`) and
 * model-invocable skills whose paths live in the client workspace.
 */
export interface AntigravityInstructions {
	/** Pi's global context file (`AGENTS.md` in the agent directory), when there is one. */
	agentsFile?: { path: string; content: string };
	/** Additional context files (such as project `AGENTS.md`) when agy runs on another host. */
	contextFiles?: { path: string; content: string }[];
	/** Model-invocable skills. Paths live in the client workspace. */
	skills: { name: string; description: string; filePath: string; baseDir: string }[];
}

export interface FormatAntigravityInstructionsOptions {
	/** Client workspace working directory, when agy runs on PiServer instead of the client host. */
	clientCwd?: string;
	/** Whether agy runs on PiServer (potentially a different machine from the client workspace). */
	remoteWorkspace?: boolean;
	/** Tool names exposed to agy over Pi's MCP server (`mcp_${ANTIGRAVITY_CLIENT_NAME}_<name>`). */
	exposedTools?: ReadonlySet<string>;
	/** Additional client directories configured for Antigravity access. */
	additionalDirectories?: readonly string[];
}

/** Read the session's context files and model-invocable skills for Antigravity. */
export function readAntigravityInstructions(
	resources: ResourceLoader,
	agentDir: string,
	options?: { includeProjectFiles?: boolean },
): AntigravityInstructions {
	const allAgentsFiles = resources.getAgentsFiles().agentsFiles;
	const agentsFile = allAgentsFiles.find((file) => pathsEqual(dirname(file.path), agentDir));
	const contextFiles = options?.includeProjectFiles
		? allAgentsFiles
				.filter((file) => !agentsFile || !pathsEqual(file.path, agentsFile.path))
				.map(({ path, content }) => ({ path, content }))
		: [];
	const skills = resources
		.getSkills()
		.skills.filter((skill) => !skill.disableModelInvocation)
		.map(({ name, description, filePath, baseDir }) => ({ name, description, filePath, baseDir }));
	return {
		...(agentsFile ? { agentsFile: { path: agentsFile.path, content: agentsFile.content } } : {}),
		...(contextFiles.length > 0 ? { contextFiles } : {}),
		skills,
	};
}

const CLIENT_WORKSPACE_TOOLS = ["read", "edit", "write", "bash", "ls", "find", "grep"] as const;

const formattedInstructionsCache = new WeakMap<AntigravityInstructions, Map<string, string | undefined>>();

function formatCacheKey(options: FormatAntigravityInstructionsOptions): string {
	const exposed = options.exposedTools ? [...options.exposedTools].sort().join(",") : "";
	const dirs = options.additionalDirectories ? options.additionalDirectories.join("|") : "";
	return `${options.remoteWorkspace ? "1" : "0"}|${options.clientCwd ?? ""}|${exposed}|${dirs}`;
}

/** Translate Pi instructions and skills into ACP `systemPrompt.append` text. */
export function formatAntigravityInstructions(
	instructions: AntigravityInstructions | undefined,
	options: FormatAntigravityInstructionsOptions = {},
): string | undefined {
	if (instructions) {
		const cache = formattedInstructionsCache.get(instructions);
		const key = formatCacheKey(options);
		if (cache?.has(key)) return cache.get(key);
		const rendered = renderAntigravityInstructions(instructions, options);
		const bucket = cache ?? new Map<string, string | undefined>();
		if (bucket.size >= 8) bucket.clear();
		bucket.set(key, rendered);
		if (!cache) formattedInstructionsCache.set(instructions, bucket);
		return rendered;
	}
	return renderAntigravityInstructions(undefined, options);
}

function renderAntigravityInstructions(
	instructions: AntigravityInstructions | undefined,
	options: FormatAntigravityInstructionsOptions,
): string | undefined {
	const parts: string[] = [];
	const exposedTools = options.exposedTools ?? new Set<string>();
	const mcpPrefix = `mcp_${ANTIGRAVITY_CLIENT_NAME}_`;
	const mcpReadTool = exposedTools.has("read") ? `${mcpPrefix}read` : undefined;

	if (options.remoteWorkspace) {
		const workspaceTools = CLIENT_WORKSPACE_TOOLS.filter((name) => exposedTools.has(name)).map(
			(name) => `\`${mcpPrefix}${name}\``,
		);
		if (workspaceTools.length > 0) {
			const cwdNote = options.clientCwd ? ` (working directory: \`${options.clientCwd}\`)` : "";
			parts.push(
				`The user's workspace and skill files live on the client machine${cwdNote}, not on the server host running agy. In ${ANTIGRAVITY_CLIENT_NAME} remote mode, NEVER call local host file, directory, search, or shell tools (such as \`read_file\`, \`write_to_file\`, \`edit_file\`, \`list_dir\`, \`find_by_name\`, \`grep_search\`, or \`run_command\`). ALWAYS use the client MCP tools (${workspaceTools.join(", ")}) for reading skills, inspecting or editing files, and running commands in the client workspace.`,
			);
		}
		if (options.additionalDirectories && options.additionalDirectories.length > 0) {
			const dirLines = options.additionalDirectories.map((dir) => `  <directory>${escapeXml(dir)}</directory>`);
			parts.push(
				[
					"Additional client directories are also accessible through the client MCP workspace tools:",
					"<additional_directories>",
					...dirLines,
					"</additional_directories>",
				].join("\n"),
			);
		}
	}

	if (instructions) {
		const files: { path: string; content: string }[] = [];
		const seenPaths = new Set<string>();
		for (const file of [instructions.agentsFile, ...(instructions.contextFiles ?? [])]) {
			if (!file || !file.content.trim()) continue;
			if (seenPaths.has(file.path)) continue;
			seenPaths.add(file.path);
			files.push(file);
		}
		if (files.length > 0) {
			parts.push(
				[
					"User and project instructions:",
					...files.map(
						({ path, content }) =>
							`<project_instructions path="${escapeXml(path)}">\n${content}\n</project_instructions>`,
					),
				].join("\n\n"),
			);
		}

		if (instructions.skills.length > 0) {
			const readInstruction = mcpReadTool
				? `Use the \`${mcpReadTool}\` MCP tool to load a skill's file when the task matches its description.`
				: "Load a skill's file when the task matches its description.";
			const lines = [
				"The following skills provide specialized instructions for specific tasks.",
				readInstruction,
				"Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
				"",
				"<available_skills>",
			];
			for (const skill of instructions.skills) {
				lines.push("  <skill>");
				lines.push(`    <name>${escapeXml(skill.name)}</name>`);
				lines.push(`    <description>${escapeXml(skill.description)}</description>`);
				lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
				lines.push("  </skill>");
			}
			lines.push("</available_skills>");
			parts.push(lines.join("\n"));
		}
	}

	return parts.length > 0 ? parts.join("\n\n") : undefined;
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}
