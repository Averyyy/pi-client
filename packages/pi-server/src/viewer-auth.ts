import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

export const VIEWER_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const VIEWER_SESSION_TTL_MS = VIEWER_SESSION_TTL_SECONDS * 1000;
const MAX_VIEWER_SESSIONS = 64;

interface AuthState {
	failures: number;
	generation: number;
	sessions?: Record<string, number>;
}

function readStateSync(directory: string): AuthState {
	const path = join(directory, "auth.json");
	return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as AuthState) : { failures: 0, generation: 0 };
}

async function readState(directory: string): Promise<AuthState> {
	try {
		return JSON.parse(await readFile(join(directory, "auth.json"), "utf8")) as AuthState;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { failures: 0, generation: 0 };
		throw error;
	}
}

async function writeState(directory: string, state: AuthState): Promise<void> {
	await mkdir(directory, { recursive: true });
	const path = join(directory, "auth.json");
	await writeFile(`${path}.tmp`, JSON.stringify(state), { mode: 0o600 });
	await rename(`${path}.tmp`, path);
}

export async function unlockViewer(sessionStoreDir: string): Promise<void> {
	const directory = join(sessionStoreDir, ".viewer");
	const state = await readState(directory);
	await writeState(directory, { failures: 0, generation: state.generation + 1 });
}

export class ViewerAuth {
	private readonly directory: string;
	private readonly token: string | undefined;
	private readonly expectedTokenBuffer: Buffer | undefined;
	private state: AuthState;
	private pendingStateOperation: Promise<void> = Promise.resolve();
	private readonly cookies = new Map<string, number>();
	private readonly responses = new Map<ServerResponse, string | undefined>();
	private cookieTimer: ReturnType<typeof setTimeout> | undefined;
	private closed = false;

	constructor(sessionStoreDir: string, token: string | undefined) {
		this.directory = join(sessionStoreDir, ".viewer");
		this.token = token;
		this.expectedTokenBuffer = token ? Buffer.from(token) : undefined;
		this.state = readStateSync(this.directory);
		if (this.expectedTokenBuffer && this.state.failures < 10 && this.state.sessions) {
			const now = Date.now();
			for (const [key, expires] of Object.entries(this.state.sessions)) {
				if (typeof expires === "number" && Number.isFinite(expires) && expires > now) {
					this.cookies.set(key, expires);
				}
			}
			this.scheduleCookieExpiry();
		}
	}

	get configured(): boolean {
		return Boolean(this.token);
	}

	flush(): Promise<void> {
		return this.pendingStateOperation;
	}

	close(): void {
		this.closed = true;
		clearTimeout(this.cookieTimer);
		this.cookieTimer = undefined;
		this.cookies.clear();
	}

	private cookieKey(cookie: string): string | undefined {
		if (!this.expectedTokenBuffer) return undefined;
		return createHmac("sha256", this.expectedTokenBuffer)
			.update(`pi-viewer-session-v1:${cookie}`)
			.digest("base64url");
	}

	private snapshotState(): AuthState {
		return {
			failures: this.state.failures,
			generation: this.state.generation,
			...(this.cookies.size > 0 ? { sessions: Object.fromEntries(this.cookies) } : {}),
		};
	}

	private persistSessionsInBackground(): void {
		void this.withState(async () => {
			if (this.closed) return;
			const previousGeneration = this.state.generation;
			if (await this.refreshState()) return;
			if (this.closed || this.state.generation !== previousGeneration) return;
			await writeState(this.directory, this.snapshotState());
		}).catch((error: unknown) => {
			if (!this.closed) console.error("Failed to persist viewer auth state:", error);
		});
	}

	private scheduleCookieExpiry(persistExpired = false): void {
		clearTimeout(this.cookieTimer);
		this.cookieTimer = undefined;
		const now = Date.now();
		let next = Infinity;
		let expired = false;
		for (const [key, expiry] of this.cookies) {
			if (expiry <= now) {
				this.cookies.delete(key);
				expired = true;
				for (const [response, boundKey] of this.responses) {
					if (boundKey === key) response.end();
				}
			} else next = Math.min(next, expiry);
		}
		if (expired && persistExpired && !this.closed) {
			this.persistSessionsInBackground();
		}
		if (next === Infinity) return;
		this.cookieTimer = setTimeout(() => this.scheduleCookieExpiry(true), Math.max(0, next - now));
		this.cookieTimer.unref();
	}

	get remainingAttempts(): number {
		return Math.max(0, 10 - this.state.failures);
	}

	isLocked(): Promise<boolean> {
		return this.withState(() => this.refreshState());
	}

	private withState<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.pendingStateOperation.then(operation);
		this.pendingStateOperation = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	private async refreshState(): Promise<boolean> {
		const current = await readState(this.directory);
		if (current.generation !== this.state.generation || current.failures >= 10) {
			this.cookies.clear();
			this.scheduleCookieExpiry();
			for (const response of this.responses.keys()) response.end();
			this.responses.clear();
		}
		this.state = current;
		return current.failures >= 10;
	}

	authenticate(req: IncomingMessage, login = false): Promise<200 | 401 | 423> {
		if (!login && this.state.failures < 10 && this.cookies.size === 0) {
			if (!this.expectedTokenBuffer) return Promise.resolve(200);
			const header = req.headers.authorization;
			if (header) {
				const raw = header.startsWith("Bearer ") ? header.slice(7) : header;
				const received = Buffer.from(raw);
				if (
					received.length === this.expectedTokenBuffer.length &&
					timingSafeEqual(received, this.expectedTokenBuffer)
				) {
					return Promise.resolve(200);
				}
			}
		}
		return this.withState(async () => {
			if (await this.refreshState()) return 423;
			if (!this.expectedTokenBuffer) return login ? 401 : 200;
			const header = req.headers.authorization;
			if (!header && !login) return 401;
			const received = Buffer.from(header?.startsWith("Bearer ") ? header.slice(7) : login ? "" : (header ?? ""));
			if (
				received.length === this.expectedTokenBuffer.length &&
				timingSafeEqual(received, this.expectedTokenBuffer)
			) {
				if (login && this.state.failures) {
					this.state.failures = 0;
					await writeState(this.directory, this.snapshotState());
				}
				return 200;
			}
			this.state.failures++;
			if (this.state.failures < 10) {
				await writeState(this.directory, this.snapshotState());
				return 401;
			}
			this.cookies.clear();
			this.scheduleCookieExpiry();
			for (const response of this.responses.keys()) response.end();
			this.responses.clear();
			await writeState(this.directory, this.snapshotState());
			return 423;
		});
	}

	async createCookie(req: IncomingMessage): Promise<string> {
		if (!this.expectedTokenBuffer) throw new Error("Viewer token is not configured");
		const cookie = await this.withState(async () => {
			if (await this.refreshState()) throw new Error("Viewer locked");
			const now = Date.now();
			for (const [key, expiry] of this.cookies) {
				if (expiry <= now) this.cookies.delete(key);
			}
			const rawCookie = randomBytes(32).toString("base64url");
			const key = this.cookieKey(rawCookie)!;
			this.cookies.set(key, now + VIEWER_SESSION_TTL_MS);
			while (this.cookies.size > MAX_VIEWER_SESSIONS) {
				let oldestKey: string | undefined;
				let oldestExpiry = Infinity;
				for (const [existingKey, expiry] of this.cookies) {
					if (expiry < oldestExpiry) {
						oldestExpiry = expiry;
						oldestKey = existingKey;
					}
				}
				if (!oldestKey) break;
				this.cookies.delete(oldestKey);
				for (const [response, boundKey] of this.responses) {
					if (boundKey === oldestKey) response.end();
				}
			}
			this.scheduleCookieExpiry();
			await writeState(this.directory, this.snapshotState());
			return rawCookie;
		});
		return `pi_viewer=${cookie}; Path=/viewer; HttpOnly; SameSite=Strict; Max-Age=${VIEWER_SESSION_TTL_SECONDS}${this.secure(req) ? "; Secure" : ""}`;
	}

	async clearCookie(req: IncomingMessage): Promise<string> {
		const rawCookie = this.cookie(req);
		const key = rawCookie ? this.cookieKey(rawCookie) : undefined;
		if (key) {
			await this.withState(async () => {
				if (await this.refreshState()) return;
				const existed = this.cookies.delete(key);
				this.scheduleCookieExpiry();
				for (const [response, boundKey] of this.responses) {
					if (boundKey === key) response.end();
				}
				if (existed) await writeState(this.directory, this.snapshotState());
			});
		}
		return `pi_viewer=; Path=/viewer; HttpOnly; SameSite=Strict; Max-Age=0${this.secure(req) ? "; Secure" : ""}`;
	}

	hasCookie(req: IncomingMessage): boolean {
		const rawCookie = this.cookie(req);
		const key = rawCookie ? this.cookieKey(rawCookie) : undefined;
		const expires = key ? this.cookies.get(key) : undefined;
		if (!key || expires === undefined) return false;
		if (expires <= Date.now()) {
			this.cookies.delete(key);
			this.scheduleCookieExpiry(true);
			return false;
		}
		return true;
	}

	track(response: ServerResponse, req?: IncomingMessage): void {
		const rawCookie = req ? this.cookie(req) : undefined;
		this.responses.set(response, rawCookie ? this.cookieKey(rawCookie) : undefined);
		response.once("close", () => this.responses.delete(response));
	}

	private cookie(req: IncomingMessage): string | undefined {
		return req.headers.cookie
			?.split(";")
			.map((part) => part.trim())
			.find((part) => part.startsWith("pi_viewer="))
			?.slice(10);
	}

	private secure(req: IncomingMessage): boolean {
		return (
			"encrypted" in req.socket ||
			req.headers["x-forwarded-proto"] === "https" ||
			req.headers.origin?.startsWith("https://") === true
		);
	}
}
