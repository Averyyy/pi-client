import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(__dirname, "..");
const repoRoot = join(pkgRoot, "..", "..");
const publishedCodingAgentSpecifier = /^npm:@averyyy\/pi-coding-agent@(\d+\.\d+\.\d+-piclient\.\d+)$/;

describe("pi-client package", () => {
	it("exposes only pi-client bin, not pi", () => {
		const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
		expect(pkg.bin).toBeDefined();
		expect(pkg.bin["pi-client"]).toBeDefined();
		expect(pkg.bin.pi).toBeUndefined();
		expect(Object.keys(pkg.bin)).toHaveLength(1);
	});

	it("bin entry point file exists", () => {
		const binContent = readFileSync(join(pkgRoot, "bin", "pi-client.js"), "utf-8");
		expect(binContent).toContain('import.meta.resolve("@earendil-works/pi-coding-agent")');
		expect(binContent).toContain('PI_SERVER_MODE: "true"');
		expect(binContent).toContain("PI_CLIENT_RELOAD_STATE_PATH");
		expect(binContent).toContain("result.status !== 75");
	});

	it("does not expose the legacy web subcommand", () => {
		const binContent = readFileSync(join(pkgRoot, "bin", "pi-client.js"), "utf-8");
		expect(binContent).not.toContain('args[0] === "web"');
		expect(existsSync(join(pkgRoot, "bin", "web.js"))).toBe(false);
	});

	it("routes the send subcommand through the chunked pi-server request", () => {
		const binContent = readFileSync(join(pkgRoot, "bin", "pi-client.js"), "utf-8");
		const sendContent = readFileSync(join(pkgRoot, "bin", "send.js"), "utf-8");
		expect(binContent).toContain('args[0] === "send"');
		expect(sendContent).toContain('request.postJson("/api/receive"');
		expect(sendContent).toContain("ChunkRequest");
	});

	it("publishes under the averyyy pi-client scope", () => {
		const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
		expect(pkg.name).toBe("@averyyy/pi-client");
		expect(pkg.publishConfig.access).toBe("public");
	});

	it("depends on the published pi-coding-agent package", () => {
		const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
		expect(pkg.dependencies["@earendil-works/pi-coding-agent"]).toMatch(publishedCodingAgentSpecifier);
	});

	it("does not bundle a separate web UI dependency", () => {
		const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
		expect(pkg.dependencies["@jmfederico/pi-web"]).toBeUndefined();
		expect(pkg.dependencies["tau-mirror"]).toBeUndefined();
		expect(pkg.dependencies["@averyyy/pi-tau-codex"]).toBeUndefined();
	});

	it("keeps the root lockfile aligned to published runtime dependencies", () => {
		const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf-8"));
		const lock = JSON.parse(readFileSync(join(repoRoot, "package-lock.json"), "utf-8"));
		const specifier = pkg.dependencies["@earendil-works/pi-coding-agent"];
		const match = publishedCodingAgentSpecifier.exec(specifier);
		expect(lock.packages["packages/pi-client"].name).toBe("@averyyy/pi-client");
		expect(match).not.toBeNull();
		expect(lock.packages["packages/pi-client"].dependencies["@earendil-works/pi-coding-agent"]).toBe(specifier);
		expect(lock.packages["packages/pi-client/node_modules/@earendil-works/pi-coding-agent"].version).toBe(match?.[1]);
		expect(lock.packages["packages/pi-client"].dependencies["@jmfederico/pi-web"]).toBeUndefined();
		expect(lock.packages["node_modules/@jmfederico/pi-web"]).toBeUndefined();
	});

	it("documents Google Antigravity personal agy sign-in terms and boundaries in README.md", () => {
		const readme = readFileSync(join(pkgRoot, "README.md"), "utf-8");
		expect(readme).toContain("https://antigravity.google/terms");
		expect(readme).toContain("section 6");
		expect(readme).toContain("https://antigravity.google/docs/faq");
		expect(readme).toContain("https://antigravity.google/docs/ide/extensions/acp");
		expect(readme).toMatch(/unmodified `agy`/i);
		expect(readme).toMatch(/credential/i);
		expect(readme).toMatch(/raw model proxy/i);
	});
});
