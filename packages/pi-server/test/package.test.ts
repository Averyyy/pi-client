import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import vitestBase from "../../../vitest.base.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, "..");

describe("pi-server package", () => {
	it("publishes under the averyyy pi-server scope", () => {
		const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
		expect(pkg.name).toBe("@averyyy/pi-server");
	});

	it("routes the bin through the pi-server wrapper", () => {
		const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
		const binContent = readFileSync(join(pkgRoot, "bin", "pi-server.js"), "utf-8");

		expect(pkg.bin["pi-server"]).toBe("bin/pi-server.js");
		expect(pkg.files).toContain("bin");
		expect(binContent).toContain('args[0] === "update"');
		expect(binContent).toContain('join(packageRoot, "dist", "cli.js")');
	});

	it("depends on published runtime packages", () => {
		const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
		const piAi = pkg.dependencies["@earendil-works/pi-ai"];
		const piAgentCore = pkg.dependencies["@earendil-works/pi-agent-core"];
		const aliasPattern = /^npm:@averyyy\/(pi-ai|pi-agent-core)@(\d+\.\d+\.\d+-piclient\.\d+)$/;

		expect(piAi).toMatch(aliasPattern);
		expect(piAgentCore).toMatch(aliasPattern);
		expect(piAi).not.toMatch(/^(?:workspace:|file:)/);
		expect(piAgentCore).not.toMatch(/^(?:workspace:|file:)/);

		const piAiMatch = aliasPattern.exec(piAi);
		const piAgentCoreMatch = aliasPattern.exec(piAgentCore);
		if (!piAiMatch || !piAgentCoreMatch) throw new Error("Expected published pi runtime aliases");
		expect(piAiMatch[1]).toBe("pi-ai");
		expect(piAgentCoreMatch[1]).toBe("pi-agent-core");
		expect(piAgentCoreMatch[2]).toBe(piAiMatch[2]);
	});

	it("maps workspace dependencies in tsconfig.build.json and vitest.base.ts to existing workspace packages", () => {
		const tsconfig = JSON.parse(readFileSync(join(pkgRoot, "tsconfig.build.json"), "utf-8")) as {
			compilerOptions?: { paths?: Record<string, string[]> };
		};
		const paths = tsconfig.compilerOptions?.paths ?? {};
		const requiredBuildPaths = [
			"@earendil-works/pi-ai",
			"@earendil-works/pi-agent-core",
			"@earendil-works/pi-coding-agent",
			"@earendil-works/pi-coding-agent/antigravity",
			"@earendil-works/pi-coding-agent/pi-server-protocol",
			"@earendil-works/pi-coding-agent/pi-server-request",
		];
		for (const key of requiredBuildPaths) {
			expect(paths[key]?.length).toBeGreaterThan(0);
			for (const target of paths[key] ?? []) {
				expect(target.startsWith("../")).toBe(true);
			}
		}

		const aliases = vitestBase.resolve?.alias;
		expect(Array.isArray(aliases)).toBe(true);
		const aliasList = Array.isArray(aliases) ? aliases : [];
		const requiredSpecs = [
			"@earendil-works/pi-ai",
			"@earendil-works/pi-agent-core",
			"@earendil-works/pi-coding-agent/antigravity",
			"@earendil-works/pi-coding-agent/pi-server-protocol",
			"@earendil-works/pi-coding-agent/pi-server-request",
		];
		const repoRoot = resolve(pkgRoot, "../..");
		for (const spec of requiredSpecs) {
			const match = aliasList.find((entry) =>
				entry.find instanceof RegExp ? entry.find.test(spec) : entry.find === spec,
			);
			expect(match, `Missing vitest.base.ts alias for ${spec}`).toBeDefined();
			expect(match!.replacement.startsWith(repoRoot)).toBe(true);
			expect(existsSync(match!.replacement)).toBe(true);
		}
	});
});
