import { describe, expect, it } from "vitest";
import { formatAntigravityInstructions, readAntigravityInstructions } from "../src/core/antigravity-instructions.ts";
import type { Skill } from "../src/core/skills.ts";
import { createSyntheticSourceInfo } from "../src/core/source-info.ts";
import { createTestResourceLoader } from "./utilities.ts";

describe("formatAntigravityInstructions", () => {
	it("translates context files and skills into prompt sections with XML escaping", () => {
		const text = formatAntigravityInstructions({
			agentsFile: { path: "/pi/agent/AGENTS.md", content: "Answer in English." },
			contextFiles: [{ path: "/work/project/AGENTS.md", content: "Run tests before pushing." }],
			skills: [
				{
					name: "review",
					description: 'Review "diffs" & <tests>',
					filePath: "/pi/skills/review/SKILL.md",
					baseDir: "/pi/skills/review",
				},
			],
		});
		expect(text).toContain(
			'<project_instructions path="/pi/agent/AGENTS.md">\nAnswer in English.\n</project_instructions>',
		);
		expect(text).toContain(
			'<project_instructions path="/work/project/AGENTS.md">\nRun tests before pushing.\n</project_instructions>',
		);
		expect(text).toContain("Load a skill's file when the task matches its description.");
		expect(text).toContain("<name>review</name>");
		expect(text).toContain("<description>Review &quot;diffs&quot; &amp; &lt;tests&gt;</description>");
		expect(text).toContain("<location>/pi/skills/review/SKILL.md</location>");
	});

	it("instructs agy to use client MCP tools on PiServer when workspace tools are exposed", () => {
		const text = formatAntigravityInstructions(
			{
				skills: [
					{
						name: "kms-project",
						description: "KMS tasks",
						filePath: "C:\\Users\\client\\.pi\\agent\\skills\\kms-project\\SKILL.md",
						baseDir: "C:\\Users\\client\\.pi\\agent\\skills\\kms-project",
					},
				],
			},
			{
				clientCwd: "C:\\Users\\client\\repo",
				remoteWorkspace: true,
				exposedTools: new Set(["read", "edit", "write", "bash", "ssh_exec"]),
			},
		);
		expect(text).toContain("working directory: `C:\\Users\\client\\repo`");
		expect(text).toContain("NEVER call local host file, directory, search, or shell tools");
		expect(text).toContain("`mcp_avery-ui_read`, `mcp_avery-ui_edit`, `mcp_avery-ui_write`, `mcp_avery-ui_bash`");
		expect(text).toContain("Use the `mcp_avery-ui_read` MCP tool to load a skill's file");
		expect(text).toContain("<location>C:\\Users\\client\\.pi\\agent\\skills\\kms-project\\SKILL.md</location>");
	});

	it("returns undefined when there are no instructions, skills, or remote workspace tools", () => {
		expect(formatAntigravityInstructions({ skills: [] })).toBeUndefined();
		expect(
			formatAntigravityInstructions(undefined, { remoteWorkspace: true, exposedTools: new Set(["lookup"]) }),
		).toBeUndefined();
	});
});

describe("readAntigravityInstructions", () => {
	const skill = (name: string, disableModelInvocation: boolean): Skill => ({
		name,
		description: `Use ${name}`,
		filePath: `/pi/agent/skills/${name}/SKILL.md`,
		baseDir: `/pi/agent/skills/${name}`,
		sourceInfo: createSyntheticSourceInfo(`/pi/agent/skills/${name}/SKILL.md`, { source: "user" }),
		disableModelInvocation,
	});

	it("reads global context file and model-invocable skills by default, and includes project files when requested", () => {
		const resources = {
			...createTestResourceLoader(),
			getAgentsFiles: () => ({
				agentsFiles: [
					{ path: "/pi/agent/AGENTS.md", content: "global" },
					{ path: "/work/project/AGENTS.md", content: "project" },
				],
			}),
			getSkills: () => ({ skills: [skill("visible", false), skill("manual", true)], diagnostics: [] }),
		};
		expect(readAntigravityInstructions(resources, "/pi/agent")).toEqual({
			agentsFile: { path: "/pi/agent/AGENTS.md", content: "global" },
			skills: [
				{
					name: "visible",
					description: "Use visible",
					filePath: "/pi/agent/skills/visible/SKILL.md",
					baseDir: "/pi/agent/skills/visible",
				},
			],
		});
		expect(readAntigravityInstructions(resources, "/pi/agent", { includeProjectFiles: true })).toEqual({
			agentsFile: { path: "/pi/agent/AGENTS.md", content: "global" },
			contextFiles: [{ path: "/work/project/AGENTS.md", content: "project" }],
			skills: [
				{
					name: "visible",
					description: "Use visible",
					filePath: "/pi/agent/skills/visible/SKILL.md",
					baseDir: "/pi/agent/skills/visible",
				},
			],
		});
		expect(readAntigravityInstructions(resources, "/elsewhere")).toEqual({ skills: expect.any(Array) });
	});
});
