// The live agy conversations PiServer runs for Pi sessions, and the records that resume them.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type AcpListedSession,
	type AntigravityAttachResult,
	AntigravityRuntime,
	type AntigravitySavedState,
	attachAntigravitySession,
	listAntigravitySessions,
	normalizeSavedState,
} from "@earendil-works/pi-coding-agent/antigravity";
import type { AntigravityStaticConfig } from "@earendil-works/pi-coding-agent/pi-server-protocol";
import { PiServerError, PiServerErrorCode } from "./error-codes.ts";

const IDLE_SESSION_MS = 60 * 60 * 1000;

/**
 * One agy process per Pi session; the context store, not this map, holds the transcript.
 * After each completed turn the agy session ID is saved, so a restarted or idle-released
 * process resumes the conversation instead of receiving the transcript again.
 */
export class AntigravitySessions {
	private readonly directory: string;
	private readonly closing = new Set<Promise<void>>();
	private readonly configs = new Map<string, { hash: string; config: AntigravityStaticConfig }>();
	private readonly sessions = new Map<
		string,
		{ runtime: AntigravityRuntime; idleTimer?: ReturnType<typeof setTimeout> }
	>();

	constructor(directory: string) {
		this.directory = directory;
	}

	/**
	 * The isolated working directory for agy on PiServer: always separate from host projects
	 * so client workspace reads, skills, and AGENTS.md never mix with the server host's files.
	 */
	cwd(): string {
		const workspace = join(homedir(), ".pi", "antigravity-workspace");
		mkdirSync(workspace, { recursive: true });
		return workspace;
	}

	/** Cache static per-session Antigravity config in memory and on disk when its hash changes. */
	setConfig(sessionId: string, hash: string, config: AntigravityStaticConfig): void {
		const existing = this.configs.get(sessionId);
		if (existing?.hash === hash) return;
		this.configs.set(sessionId, { hash, config });
		mkdirSync(this.directory, { recursive: true });
		writeFileSync(this.configPath(sessionId), JSON.stringify({ hash, config }), "utf-8");
	}

	/** Look up a cached static config by session and hash (memory first, then persisted file). */
	getConfig(sessionId: string, hash: string): AntigravityStaticConfig | undefined {
		const cached = this.configs.get(sessionId);
		if (cached) return cached.hash === hash ? cached.config : undefined;
		const path = this.configPath(sessionId);
		if (!existsSync(path)) return undefined;
		try {
			const parsed = JSON.parse(readFileSync(path, "utf-8")) as {
				hash?: unknown;
				config?: AntigravityStaticConfig;
			};
			if (typeof parsed.hash === "string" && parsed.hash === hash && parsed.config) {
				this.configs.set(sessionId, { hash: parsed.hash, config: parsed.config });
				return parsed.config;
			}
		} catch {
			return undefined;
		}
		return undefined;
	}

	begin(sessionId: string, cwd: string) {
		const previous = this.sessions.get(sessionId);
		if (previous && !previous.idleTimer) {
			throw new PiServerError(
				"An Antigravity turn is already running for this session",
				PiServerErrorCode.RUN_IN_PROGRESS,
			);
		}
		const state = previous ?? { runtime: new AntigravityRuntime(cwd, "PiServer", this.read(sessionId)) };
		clearTimeout(state.idleTimer);
		state.idleTimer = undefined;
		this.sessions.set(sessionId, state);
		return {
			runtime: state.runtime,
			complete: () => {
				this.write(sessionId, state.runtime.savedState);
				state.idleTimer = setTimeout(() => void this.release(sessionId), IDLE_SESSION_MS).unref();
			},
			fail: async () => {
				await this.release(sessionId);
				this.write(sessionId, state.runtime.savedState);
			},
		};
	}

	/** Attach an existing native agy session to this Pi session so the next turn resumes it. */
	attachSession(sessionId: string, targetSessionId: string): void {
		const existing = this.sessions.get(sessionId);
		if (existing && !existing.idleTimer) {
			throw new PiServerError(
				"An Antigravity turn is already running for this session",
				PiServerErrorCode.RUN_IN_PROGRESS,
			);
		}
		if (existing) {
			existing.runtime.attachSession(targetSessionId);
			this.write(sessionId, existing.runtime.savedState);
			return;
		}
		const prev = this.read(sessionId);
		this.write(sessionId, {
			...(prev?.active ? { active: prev.active } : {}),
			branches: prev?.branches ?? [],
			attachedSessionId: targetSessionId,
		});
	}

	/** List persisted native agy sessions on this host. */
	async listSessions(options?: {
		filterCwd?: string;
		limit?: number;
		signal?: AbortSignal;
	}): Promise<AcpListedSession[]> {
		return listAntigravitySessions(this.cwd(), options);
	}

	/** Validate/replay a native agy session on this host and attach it to `sessionId`. */
	async attachRemoteSession(
		sessionId: string,
		targetSessionId: string,
		options?: { targetCwd?: string; signal?: AbortSignal },
	): Promise<AntigravityAttachResult> {
		const active = this.sessions.get(sessionId);
		if (active && !active.idleTimer) {
			throw new PiServerError(
				"An Antigravity turn is already running for this session",
				PiServerErrorCode.RUN_IN_PROGRESS,
			);
		}
		const result = await attachAntigravitySession(this.cwd(), targetSessionId, options);
		this.attachSession(sessionId, result.sessionId);
		return result;
	}

	/** Stop the session's agy process; its saved conversation stays resumable. */
	async release(sessionId: string): Promise<void> {
		const state = this.sessions.get(sessionId);
		if (!state) return;
		this.sessions.delete(sessionId);
		clearTimeout(state.idleTimer);
		const closing = state.runtime.close();
		this.closing.add(closing);
		try {
			await closing;
		} finally {
			this.closing.delete(closing);
		}
	}

	/** Stop the process and drop the saved conversation and config, after a failed turn or deleted session. */
	async forget(sessionId: string): Promise<void> {
		this.configs.delete(sessionId);
		rmSync(this.path(sessionId), { force: true });
		rmSync(this.configPath(sessionId), { force: true });
		await this.release(sessionId);
	}

	/** Stop an idle agy process early; a running turn keeps it. */
	async releaseIdle(sessionId: string): Promise<boolean> {
		if (!this.sessions.get(sessionId)?.idleTimer) return false;
		await this.release(sessionId);
		return true;
	}

	/** The runtime currently executing a turn for `sessionId`, or undefined when idle. */
	active(sessionId: string): AntigravityRuntime | undefined {
		const state = this.sessions.get(sessionId);
		return state && !state.idleTimer ? state.runtime : undefined;
	}

	async close(): Promise<void> {
		this.configs.clear();
		await Promise.all([...this.closing, ...[...this.sessions.keys()].map((sessionId) => this.release(sessionId))]);
	}

	private path(sessionId: string): string {
		return join(this.directory, `${createHash("sha256").update(sessionId).digest("hex")}.agy.json`);
	}

	private configPath(sessionId: string): string {
		return join(this.directory, `${createHash("sha256").update(sessionId).digest("hex")}.agy-config.json`);
	}

	private read(sessionId: string): AntigravitySavedState | undefined {
		const path = this.path(sessionId);
		if (!existsSync(path)) return undefined;
		try {
			return normalizeSavedState(JSON.parse(readFileSync(path, "utf-8")));
		} catch {
			// A torn record only costs a transcript replay into a new agy session.
			return undefined;
		}
	}

	private write(sessionId: string, state: AntigravitySavedState | undefined): void {
		const path = this.path(sessionId);
		if (!state) {
			rmSync(path, { force: true });
			return;
		}
		mkdirSync(this.directory, { recursive: true });
		writeFileSync(path, JSON.stringify(state), "utf-8");
	}
}
