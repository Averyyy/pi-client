import type { existsSync, readdirSync, readFileSync, truncateSync } from "node:fs";
import type { appendFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { savePersistedSession } from "../src/session-persistence.ts";
import { clearAllSessions, replaceSessionTree } from "../src/session-store.ts";

const fsSyncMock = vi.hoisted(() => ({
	existsSync: vi.fn<typeof existsSync>(),
	readdirSync: vi.fn<typeof readdirSync>(),
	readFileSync: vi.fn<typeof readFileSync>(),
	truncateSync: vi.fn<typeof truncateSync>(),
}));

const fsMock = vi.hoisted(() => ({
	appendFile: vi.fn<typeof appendFile>().mockResolvedValue(undefined),
	mkdir: vi.fn<typeof mkdir>().mockResolvedValue(undefined),
	rename: vi.fn<typeof rename>().mockResolvedValue(undefined),
	rm: vi.fn<typeof rm>().mockResolvedValue(undefined),
	writeFile: vi.fn<typeof writeFile>().mockResolvedValue(undefined),
}));

vi.mock("node:fs", () => ({
	existsSync: fsSyncMock.existsSync,
	readdirSync: fsSyncMock.readdirSync,
	readFileSync: fsSyncMock.readFileSync,
	truncateSync: fsSyncMock.truncateSync,
}));

vi.mock("node:fs/promises", () => ({
	appendFile: fsMock.appendFile,
	mkdir: fsMock.mkdir,
	rename: fsMock.rename,
	rm: fsMock.rm,
	writeFile: fsMock.writeFile,
}));

const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
	Object.defineProperty(process, "platform", { configurable: true, value: platform });
}

function errno(code: string): NodeJS.ErrnoException {
	const error = new Error(code) as NodeJS.ErrnoException;
	error.code = code;
	return error;
}

function persistedSession() {
	return replaceSessionTree(
		"persist-retry",
		[
			{
				type: "message",
				id: "u1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
				message: { role: "user", content: "one", timestamp: 1000 },
			},
		],
		"u1",
	);
}

describe("session-persistence rename retry", () => {
	beforeEach(() => {
		clearAllSessions();
		vi.clearAllMocks();
		fsMock.appendFile.mockResolvedValue(undefined);
		fsMock.mkdir.mockResolvedValue(undefined);
		fsMock.rename.mockResolvedValue(undefined);
		fsMock.rm.mockResolvedValue(undefined);
		fsMock.writeFile.mockResolvedValue(undefined);
		setPlatform(originalPlatform);
	});

	afterEach(() => {
		clearAllSessions();
		setPlatform(originalPlatform);
	});

	it("retries Windows rename EPERM without deleting the target file", async () => {
		setPlatform("win32");
		fsMock.rename.mockRejectedValueOnce(errno("EPERM")).mockResolvedValueOnce(undefined);

		await savePersistedSession("/sessions", persistedSession());

		expect(fsMock.rename).toHaveBeenCalledTimes(2);
		expect(fsMock.rm.mock.calls.every(([path]) => String(path).endsWith(".wal"))).toBe(true);
	});

	it("does not retry EPERM outside Windows", async () => {
		setPlatform("linux");
		const error = errno("EPERM");
		fsMock.rename.mockRejectedValueOnce(error);

		await expect(savePersistedSession("/sessions", persistedSession())).rejects.toBe(error);

		expect(fsMock.rename).toHaveBeenCalledTimes(1);
		expect(fsMock.rm).toHaveBeenCalledTimes(1);
	});

	it("does not retry non-EPERM rename errors on Windows", async () => {
		setPlatform("win32");
		const error = errno("EACCES");
		fsMock.rename.mockRejectedValueOnce(error);

		await expect(savePersistedSession("/sessions", persistedSession())).rejects.toBe(error);

		expect(fsMock.rename).toHaveBeenCalledTimes(1);
		expect(fsMock.rm).toHaveBeenCalledTimes(1);
	});
});
