import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(scriptsDir, "..");
const publishScript = join(scriptsDir, "publish-averyyy-npm.mjs");
const dailyReleaseScript = join(scriptsDir, "resolve-averyyy-daily-release.mjs");

test("builds local workspace dependencies before Averyyy publish targets", () => {
	const result = spawnSync(process.execPath, [publishScript, "--self-test"], {
		encoding: "utf8",
	});

	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /self-test ok/);
});

test("resolve-averyyy-daily-release self-test passes", () => {
	const result = spawnSync(process.execPath, [dailyReleaseScript, "--self-test"], {
		encoding: "utf8",
	});

	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /self-test ok/);
});

test("publish-averyyy-npm enforces six-package scope, repository provenance URL, prerelease version format, and Node npm invocation", () => {
	const source = readFileSync(publishScript, "utf8");
	for (const pkgName of [
		"@averyyy/pi-ai",
		"@averyyy/pi-tui",
		"@averyyy/pi-agent-core",
		"@averyyy/pi-coding-agent",
		"@averyyy/pi-client",
		"@averyyy/pi-server",
	]) {
		assert.ok(source.includes(`name: "${pkgName}"`), `Missing package definition for ${pkgName}`);
	}
	assert.ok(
		source.includes('url: "https://github.com/Averyyy/pi-client"'),
		"publish-averyyy-npm must point repository.url at Averyyy/pi-client for npm provenance",
	);
	assert.ok(
		source.includes("npm-cli.js") && !source.includes('spawnSync("npm.cmd"'),
		"publish-averyyy-npm must invoke npm through process.execPath on Windows instead of npm.cmd",
	);

	const badVersion = spawnSync(process.execPath, [publishScript, "--self-test", "--version", "1.2.3.4"], {
		encoding: "utf8",
	});
	assert.notEqual(badVersion.status, 0, "Four-segment non-prerelease versions must be rejected");
});

test("GitHub workflows isolate fork piclient tags and create releases only after npm publish", () => {
	const buildBinaries = readFileSync(join(repoRoot, ".github/workflows/build-binaries.yml"), "utf8");
	assert.ok(
		buildBinaries.includes("'!v*-piclient.*'"),
		"build-binaries.yml must exclude v*-piclient.* tags from upstream release workflows",
	);

	const publishWorkflow = readFileSync(join(repoRoot, ".github/workflows/publish-averyyy-npm.yml"), "utf8");
	const publishStep = publishWorkflow.indexOf("npm run publish:averyyy");
	const releaseStep = publishWorkflow.indexOf("gh release create");
	assert.ok(publishStep > 0 && releaseStep > publishStep, "GitHub release creation must run after npm publish");
});
