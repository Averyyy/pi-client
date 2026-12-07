import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionTreeEntry } from "@earendil-works/pi-agent-core";
import { createAssistantMessageEventStream, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { registerApiProvider, resetApiProviders } from "@earendil-works/pi-ai/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPiServer } from "../src/server.ts";
import * as persistence from "../src/session-persistence.ts";
import {
	appendSessionEntries,
	clearAllSessions,
	getSession,
	replaceSessionTree,
	setStaticContext,
	switchSessionLeaf,
} from "../src/session-store.ts";
import { ViewerStore } from "../src/viewer-store.ts";
import type { ViewerCatalog, ViewerProject, ViewerRound, ViewerThread, ViewerUpdate } from "../src/viewer-types.ts";

class Events {
	private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
	private readonly decoder = new TextDecoder();
	private text = "";

	constructor(response: Response) {
		if (!response.body) throw new Error("Missing event stream");
		this.reader = response.body.getReader();
	}

	async next(): Promise<{ event: string; data: Record<string, unknown> } | null> {
		while (!this.text.includes("\n\n")) {
			const chunk = await this.reader.read();
			if (chunk.done) return null;
			this.text += this.decoder.decode(chunk.value, { stream: true });
		}
		const end = this.text.indexOf("\n\n");
		const frame = this.text.slice(0, end);
		this.text = this.text.slice(end + 2);
		const event = /^event: (.+)$/m.exec(frame)?.[1];
		const data = /^data: (.+)$/m.exec(frame)?.[1];
		return event && data ? { event, data: JSON.parse(data) as Record<string, unknown> } : this.next();
	}

	async nextMatching(predicate: (item: { event: string; data: Record<string, unknown> }) => boolean) {
		for (;;) {
			const item = await this.next();
			if (!item) throw new Error("Event stream ended before matching event");
			if (predicate(item)) return item;
		}
	}
}

function user(id: string, parentId: string | null): Extract<SessionTreeEntry, { type: "message" }> {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2026-10-24T03:00:00.000Z",
		message: { role: "user", content: `Remote ${id}`, timestamp: 1000 },
	};
}

const testModel: Model<"viewer-session-http"> = {
	id: "viewer-session-http-model",
	name: "Viewer Session HTTP",
	api: "viewer-session-http",
	provider: "viewer-session-http",
	baseUrl: "http://fixture.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 1000,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

describe("viewer updates from persisted remote HTTP sessions", () => {
	let directory: string;
	let server: Server;
	let base: string;
	let cookie: string;
	let controllers: AbortController[];
	const bearer = { Authorization: "Bearer remote-viewer-secret", "Content-Type": "application/json" };

	async function start(): Promise<void> {
		const provide = () => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("ok") });
			stream.end();
			return stream;
		};
		registerApiProvider({ api: testModel.api, stream: provide, streamSimple: provide });
		server = createPiServer({ sessionStoreDir: directory, authToken: "remote-viewer-secret" });
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing test address");
		base = `http://127.0.0.1:${address.port}`;
		const login = await fetch(`${base}/viewer/login`, { method: "POST", headers: { ...bearer, Origin: base } });
		expect(login.status).toBe(200);
		const header = login.headers.get("set-cookie");
		if (!header) throw new Error("Missing viewer cookie");
		cookie = header.split(";")[0];
	}

	async function stop(): Promise<void> {
		for (const controller of controllers) controller.abort();
		controllers = [];
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}

	async function streamStaticContext(sessionId: string, systemPrompt?: string): Promise<Response> {
		const res = await fetch(`${base}/api/stream`, {
			method: "POST",
			headers: bearer,
			body: JSON.stringify({
				sessionId,
				model: testModel,
				staticContext: { systemPrompt },
				contextOverlay: [],
			}),
		});
		if (res.status === 200) await res.text();
		return res;
	}

	async function persistAndRefresh(store: ViewerStore, sessionId: string): Promise<void> {
		const session = getSession(sessionId);
		if (!session) throw new Error(`Missing session ${sessionId}`);
		const changed = session.persistenceChange !== undefined;
		await persistence.savePersistedSession(directory, session);
		if (changed) await store.refreshSession(sessionId);
	}

	async function viewer(path: string): Promise<Response> {
		return fetch(`${base}/viewer/api/${path}`, { headers: { Cookie: cookie } });
	}

	async function events(path: string): Promise<Events> {
		const controller = new AbortController();
		controllers.push(controller);
		const response = await fetch(`${base}/viewer/api/${path}`, {
			headers: { Cookie: cookie },
			signal: controller.signal,
		});
		expect(response.status).toBe(200);
		return new Events(response);
	}

	beforeEach(async () => {
		clearAllSessions();
		directory = mkdtempSync(join(tmpdir(), "pi-viewer-session-http-"));
		controllers = [];
		await start();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		resetApiProviders();
		await stop();
		clearAllSessions();
		rmSync(directory, { recursive: true, force: true });
	});

	it("uses the same catalog revision for GET and initial SSE and invalidates only changed projects", async () => {
		const promptA = "Instructions\nCurrent working directory: D:/a";
		const refresh = vi.spyOn(ViewerStore.prototype, "refreshSession");
		expect((await streamStaticContext("a", promptA)).status).toBe(200);
		const store = refresh.mock.contexts[0] as ViewerStore;
		const initial = (await (await viewer("projects")).json()) as ViewerCatalog;
		const catalog = await events("events");
		expect(await catalog.next()).toEqual({ event: "catalog", data: { revision: initial.revision } });
		setStaticContext("a", { systemPrompt: promptA });
		await persistAndRefresh(store, "a");
		expect(((await (await viewer("projects")).json()) as ViewerCatalog).revision).toBe(initial.revision);
		expect((await streamStaticContext("b", "Instructions\nCurrent working directory: D:/b")).status).toBe(200);
		const updated = (await (await viewer("projects")).json()) as ViewerCatalog;
		expect(updated.revision).not.toBe(initial.revision);
		expect(await catalog.nextMatching((item) => item.data.revision === updated.revision)).toEqual({
			event: "catalog",
			data: { revision: updated.revision },
		});
		expect(updated.projects.find((project) => project.id === "D:/a")?.revision).toBe(initial.projects[0].revision);
	});

	it("publishes catalog and branch snapshots for persisted stream and tree updates without an observer", async () => {
		const refresh = vi.spyOn(ViewerStore.prototype, "refreshSession");
		const catalog = await events("events");
		expect((await catalog.next())?.event).toBe("catalog");
		expect(
			(await streamStaticContext("remote", "Pi instructions\nCurrent working directory: D:/remote")).status,
		).toBe(200);
		const remoteRevision = ((await (await viewer("projects")).json()) as ViewerCatalog).revision;
		const store = refresh.mock.contexts[0] as ViewerStore;
		await catalog.nextMatching((item) => item.data.revision === remoteRevision);
		const initial = (await (await viewer("threads/remote")).json()) as { thread: ViewerThread };
		expect(initial.thread).toMatchObject({ id: "remote", cwd: "D:/remote", status: "unknown" });
		const history = await events("threads/remote/events");
		expect((await history.next())?.event).toBe("snapshot");
		const entries = Array.from({ length: 7 }, (_, index) => user(`u${index}`, index ? `u${index - 1}` : null));
		replaceSessionTree("remote", entries, "u6");
		await persistAndRefresh(store, "remote");
		await catalog.nextMatching((item) => item.data.revision !== remoteRevision);
		const snapshot = await history.next();
		expect(snapshot?.event).toBe("snapshot");
		expect(snapshot?.data.replace).toBe(true);
		expect((snapshot?.data.rounds as ViewerRound[]).map((round) => round.id)).toEqual(["u2", "u3", "u4", "u5", "u6"]);
		const before = String(snapshot?.data.nextCursor);
		appendSessionEntries("remote", [{ ...user("u7", "u6"), timestamp: "2026-10-24T03:00:01.000Z" }], "u7");
		await persistAndRefresh(store, "remote");
		expect((await history.next())?.data.replace).toBe(true);
		const oldPage = (await (await viewer(`threads/remote/rounds?before=${encodeURIComponent(before)}`)).json()) as {
			rounds: ViewerRound[];
		};
		expect(oldPage.rounds.map((round) => round.id)).toEqual(["u0", "u1"]);
		appendSessionEntries("remote", [user("branch", null)], "branch");
		await persistAndRefresh(store, "remote");
		await history.next();
		expect((await viewer(`threads/remote/rounds?before=${encodeURIComponent(before)}`)).status).toBe(400);
		switchSessionLeaf("remote", "u7");
		await persistAndRefresh(store, "remote");
		const switched = await history.nextMatching(
			(item) => item.data.replace === true && (item.data.rounds as ViewerRound[])?.at(-1)?.id === "u7",
		);
		expect((switched.data.rounds as ViewerRound[]).map((round) => round.id)).toEqual(["u3", "u4", "u5", "u6", "u7"]);
		const beforeChange = ((await (await viewer("projects")).json()) as ViewerCatalog).revision;
		expect(
			(await streamStaticContext("remote", "Pi instructions\nCurrent working directory: D:/changed")).status,
		).toBe(200);
		await catalog.nextMatching((item) => item.data.revision !== beforeChange);
		await history.nextMatching((item) => (item.data.thread as ViewerThread | undefined)?.cwd === "D:/changed");
		const projects = (await (await viewer("projects")).json()) as { projects: ViewerProject[] };
		expect(projects.projects).toMatchObject([
			{ id: "D:/changed", path: "D:/changed", name: "changed", threadCount: 1 },
		]);
		await stop();
		clearAllSessions();
		await start();
		const restored = (await (await viewer("threads/remote")).json()) as { thread: ViewerThread };
		expect(restored.thread).toMatchObject({ cwd: "D:/changed", status: "unknown" });
		const rounds = (await (await viewer("threads/remote/rounds")).json()) as { rounds: ViewerRound[] };
		expect(rounds.rounds.map((round) => round.id)).toEqual(["u3", "u4", "u5", "u6", "u7"]);
	});

	it("skips unchanged persisted history and publishes revisions with unchanged catalog summaries", async () => {
		vi.spyOn(Date, "now").mockReturnValue(1000);
		const refresh = vi.spyOn(ViewerStore.prototype, "refreshSession");
		expect((await streamStaticContext("dedup")).status).toBe(200);
		expect(refresh).toHaveBeenCalledTimes(1);
		expect(refresh).toHaveBeenCalledWith("dedup");
		const store = refresh.mock.contexts[0] as ViewerStore;
		expect(store.projects().projects[0]).toMatchObject({ id: "unassigned", threadCount: 1 });
		const staticContext = { systemPrompt: "Instructions\nCurrent working directory: D:/dedup" };
		expect((await streamStaticContext("dedup", staticContext.systemPrompt)).status).toBe(200);
		const entries = Array.from(
			{ length: 5 },
			(_, index): SessionTreeEntry => ({
				...user(`u${index}`, index ? `u${index - 1}` : null),
				message: { role: "user", content: "x".repeat(1024 * 1024), timestamp: 1000 },
			}),
		);
		const syncedSession = replaceSessionTree("dedup", entries, "u4");
		const initialRevision = syncedSession.revision;
		await persistAndRefresh(store, "dedup");
		const catalog = store.projects();
		const updates: ViewerUpdate[] = [];
		const unsubscribe = store.subscribe("dedup", (update) => updates.push(update));
		refresh.mockClear();

		setStaticContext("dedup", staticContext);
		await persistAndRefresh(store, "dedup");
		appendSessionEntries("dedup", [entries[4]], "u4");
		await persistAndRefresh(store, "dedup");
		expect(syncedSession.revision).toBe(initialRevision);
		const repeatedBytes = updates.reduce((bytes, update) => bytes + Buffer.byteLength(JSON.stringify(update)), 0);
		expect(repeatedBytes).toBe(0);

		const branch = {
			...user("branch", "u0"),
			message: { role: "user" as const, content: "Branch", timestamp: 1000 },
		};
		appendSessionEntries("dedup", [branch], "branch");
		await persistAndRefresh(store, "dedup");
		expect(store.projects()).toBe(catalog);
		expect(updates.at(-1)).toMatchObject({ refresh: true, rounds: [{ id: "u0" }, { id: "branch" }] });

		switchSessionLeaf("dedup", "u4");
		await persistAndRefresh(store, "dedup");
		expect(store.projects()).toBe(catalog);
		expect(updates.at(-1)).toMatchObject({
			rounds: [{ id: "u0" }, { id: "u1" }, { id: "u2" }, { id: "u3" }, { id: "u4" }],
		});
		expect(updates).toHaveLength(2);
		unsubscribe();
	});

	it("keeps observer history and live updates independent of unchanged archive requests", async () => {
		const refresh = vi.spyOn(ViewerStore.prototype, "refreshSession");
		const entry = user("archive", null);
		expect((await streamStaticContext("observed")).status).toBe(200);
		const store = refresh.mock.contexts[0] as ViewerStore;
		replaceSessionTree("observed", [entry], entry.id);
		await persistAndRefresh(store, "observed");
		const connection = { observerId: "publisher" };
		const updates: ViewerUpdate[] = [];
		const unsubscribe = store.subscribe("observed", (update) => updates.push(update));
		const first = { id: "observer", role: "user", content: "Observer history", timestamp: 1000 };
		await store.update({
			sessionId: "observed",
			observerId: connection.observerId,
			sequence: 1,
			create: true,
			cwd: "D:/observer",
			replace: [first],
		});
		refresh.mockClear();
		setStaticContext("observed", {});
		await persistAndRefresh(store, "observed");
		const second = { id: "next", role: "user", content: "Next observer round", timestamp: 2000 };
		await store.update({
			sessionId: "observed",
			observerId: connection.observerId,
			sequence: 2,
			create: false,
			append: [second],
		});
		appendSessionEntries("observed", [entry], entry.id);
		await persistence.savePersistedSession(directory, getSession("observed")!);
		const live = { message: { id: "live", role: "assistant", content: "Streaming", timestamp: 3000 }, tools: [] };
		await store.update({
			sessionId: "observed",
			observerId: connection.observerId,
			sequence: 3,
			create: false,
			live,
		});
		await store.update({
			sessionId: "observed",
			observerId: connection.observerId,
			sequence: 4,
			create: false,
			replace: [second],
		});
		expect(updates).toHaveLength(4);
		expect(updates[0]).toMatchObject({ replace: true, rounds: [{ id: "observer" }] });
		expect(updates[1]).toMatchObject({ append: [second] });
		expect(updates[2]).toMatchObject({ thread: { live } });
		expect(updates[3]).toMatchObject({ replace: true, rounds: [{ id: "next" }] });
		unsubscribe();
	});

	it("reports a viewer projection failure while preserving the successful persisted session result", async () => {
		const refresh = vi
			.spyOn(ViewerStore.prototype, "refreshSession")
			.mockRejectedValueOnce(new Error("Viewer projection unavailable"));
		const diagnostic = vi.spyOn(console, "error").mockImplementation(() => {});
		const response = await streamStaticContext(
			"projection-failure",
			"Pi instructions\nCurrent working directory: D:/projection",
		);
		expect(response.status).toBe(200);
		expect(refresh).toHaveBeenCalledWith("projection-failure");
		expect(diagnostic).toHaveBeenCalledWith(
			"Failed to refresh viewer session projection-failure:",
			expect.objectContaining({ message: "Viewer projection unavailable" }),
		);
		await stop();
		clearAllSessions();
		await start();
		const restored = (await (await viewer("threads/projection-failure")).json()) as { thread: ViewerThread };
		expect(restored.thread.cwd).toBe("D:/projection");
	});

	it("does not notify the viewer when session persistence fails", async () => {
		const refresh = vi.spyOn(ViewerStore.prototype, "refreshSession");
		vi.spyOn(persistence, "savePersistedSession").mockImplementationOnce(() => {
			throw new Error("Session storage unavailable");
		});
		vi.spyOn(console, "error").mockImplementation(() => {});
		expect((await streamStaticContext("storage-failure", "Pi instructions")).status).toBe(500);
		expect(refresh).not.toHaveBeenCalled();
	});
});
