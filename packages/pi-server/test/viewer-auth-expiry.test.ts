import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { unlockViewer, VIEWER_SESSION_TTL_SECONDS, ViewerAuth } from "../src/viewer-auth.ts";

describe("viewer cookie lifetime", () => {
	let directory: string;
	let auth: ViewerAuth;
	let request: IncomingMessage;
	beforeEach(() => {
		vi.useFakeTimers();
		directory = mkdtempSync(join(tmpdir(), "pi-auth-expiry-"));
		auth = new ViewerAuth(directory, "fixture");
		request = new IncomingMessage(new Socket());
	});
	afterEach(async () => {
		auth.close();
		await auth.flush();
		request.destroy();
		vi.useRealTimers();
		rmSync(directory, { recursive: true, force: true });
	});

	it("reclaims abandoned cookies while idle and schedules only the next expiry", async () => {
		const first = (await auth.createCookie(request)).split(";")[0];
		vi.advanceTimersByTime(1000);
		const second = (await auth.createCookie(request)).split(";")[0];
		const cookies = Reflect.get(auth, "cookies") as Map<string, number>;
		expect(cookies.size).toBe(2);
		expect(vi.getTimerCount()).toBe(1);
		expect((Reflect.get(auth, "cookieTimer") as NodeJS.Timeout).hasRef()).toBe(false);
		vi.advanceTimersByTime(VIEWER_SESSION_TTL_SECONDS * 1000 - 1000);
		expect(cookies.size).toBe(1);
		request.headers.cookie = first;
		expect(auth.hasCookie(request)).toBe(false);
		request.headers.cookie = second;
		expect(auth.hasCookie(request)).toBe(true);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(1000);
		expect(cookies.size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("releases the timer when logging out the last cookie or closing authentication", async () => {
		request.headers.cookie = (await auth.createCookie(request)).split(";")[0];
		await auth.clearCookie(request);
		expect(vi.getTimerCount()).toBe(0);
		await auth.createCookie(request);
		auth.close();
		expect((Reflect.get(auth, "cookies") as Map<string, number>).size).toBe(0);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("releases cookie timers on lockout and external generation changes", async () => {
		await auth.createCookie(request);
		request.headers.authorization = "Bearer wrong";
		for (let attempt = 0; attempt < 10; attempt++) await auth.authenticate(request);
		expect(vi.getTimerCount()).toBe(0);
		expect((Reflect.get(auth, "cookies") as Map<string, number>).size).toBe(0);
		await unlockViewer(directory);
		await auth.isLocked();
		await auth.createCookie(request);
		expect(vi.getTimerCount()).toBe(1);
		await unlockViewer(directory);
		await auth.isLocked();
		expect(vi.getTimerCount()).toBe(0);
		expect((Reflect.get(auth, "cookies") as Map<string, number>).size).toBe(0);
	});

	it("persists sessions across restarts for seven days without storing raw cookies or tokens", async () => {
		const header = await auth.createCookie(request);
		expect(header).toContain(`Max-Age=${VIEWER_SESSION_TTL_SECONDS}`);
		const rawCookie = header.split(";")[0];
		const persisted = readFileSync(join(directory, ".viewer", "auth.json"), "utf8");
		expect(persisted).not.toContain("fixture");
		expect(persisted).not.toContain(rawCookie.slice(10));
		auth.close();
		await auth.flush();
		vi.advanceTimersByTime(6 * 24 * 60 * 60 * 1000);
		const restarted = new ViewerAuth(directory, "fixture");
		try {
			request.headers.cookie = rawCookie;
			expect(restarted.hasCookie(request)).toBe(true);
			vi.advanceTimersByTime(24 * 60 * 60 * 1000);
			expect(restarted.hasCookie(request)).toBe(false);
		} finally {
			restarted.close();
			await restarted.flush();
		}
	});

	it("invalidates persisted sessions on logout, lockout, unlock, and token rotation", async () => {
		const cookieA = (await auth.createCookie(request)).split(";")[0];
		const cookieB = (await auth.createCookie(request)).split(";")[0];
		request.headers.cookie = cookieA;
		await auth.clearCookie(request);
		auth.close();
		await auth.flush();

		const rotated = new ViewerAuth(directory, "rotated-secret");
		try {
			request.headers.cookie = cookieB;
			expect(rotated.hasCookie(request)).toBe(false);
		} finally {
			rotated.close();
			await rotated.flush();
		}

		const restarted = new ViewerAuth(directory, "fixture");
		try {
			request.headers.cookie = cookieA;
			expect(restarted.hasCookie(request)).toBe(false);
			request.headers.cookie = cookieB;
			expect(restarted.hasCookie(request)).toBe(true);
			await unlockViewer(directory);
			expect(await restarted.isLocked()).toBe(false);
			expect(restarted.hasCookie(request)).toBe(false);
		} finally {
			restarted.close();
			await restarted.flush();
		}

		const afterUnlock = new ViewerAuth(directory, "fixture");
		try {
			request.headers.cookie = cookieB;
			expect(afterUnlock.hasCookie(request)).toBe(false);
			const cookieC = (await afterUnlock.createCookie(request)).split(";")[0];
			const wrong = new IncomingMessage(new Socket());
			wrong.headers.authorization = "Bearer wrong";
			try {
				for (let attempt = 0; attempt < 10; attempt++) await afterUnlock.authenticate(wrong);
			} finally {
				wrong.destroy();
			}
			expect(JSON.parse(readFileSync(join(directory, ".viewer", "auth.json"), "utf8"))).toEqual({
				failures: 10,
				generation: 1,
			});
			await unlockViewer(directory);
			const postLockout = new ViewerAuth(directory, "fixture");
			try {
				request.headers.cookie = cookieC;
				expect(postLockout.hasCookie(request)).toBe(false);
			} finally {
				postLockout.close();
				await postLockout.flush();
			}
		} finally {
			afterUnlock.close();
			await afterUnlock.flush();
		}
	});
});
