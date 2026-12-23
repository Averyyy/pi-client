import { AsyncLocalStorage } from "node:async_hooks";
import {
	type AnyModel,
	getModelType,
	isModelType,
	type ModelsStoreEntry,
	type ModelType,
	type Provider,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import { VERSION } from "../config.ts";
import { fetchWithRetry } from "../utils/management-http.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import { ChunkRequest } from "./pi-server-request.ts";

const DEFAULT_CATALOG_BASE_URL = "https://pi.dev";
const REMOTE_CATALOG_ATTEMPT_TIMEOUT_MS = 4_000;
export const REMOTE_CATALOG_REFRESH_INTERVAL_MS = 4 * 60 * 60 * 1000;
/**
 * Model types this client can consume. Sent as `?types=` so the catalog server
 * returns the full-type shard instead of the chat-only one served to clients
 * that predate model types. A server that ignores the parameter still returns
 * the chat-only shard, which this client handles unchanged.
 */
export const REMOTE_CATALOG_MODEL_TYPES: readonly ModelType[] = ["chat", "image", "classifier"];

function isSupportedModelType(model: { type?: unknown }): boolean {
	return (
		model.type === undefined ||
		(typeof model.type === "string" && REMOTE_CATALOG_MODEL_TYPES.includes(model.type as ModelType))
	);
}

function mergeModels<TModel extends AnyModel>(baseline: readonly TModel[], dynamic: readonly TModel[]): TModel[] {
	const merged = new Map<string, TModel>();
	for (const model of [...baseline, ...dynamic]) merged.set(`${getModelType(model)}\0${model.id}`, model);
	return [...merged.values()];
}

function parseCatalog(providerId: string, value: unknown): AnyModel[] {
	const entries = Array.isArray(value)
		? value
		: typeof value === "object" && value !== null && "models" in value && Array.isArray(value.models)
			? value.models
			: typeof value === "object" && value !== null
				? Object.values(value)
				: undefined;
	if (!entries) throw new Error(`Invalid model catalog for provider "${providerId}"`);
	return entries
		.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && "id" in entry)
		.filter(isSupportedModelType)
		.map((model) => ({ ...model, provider: providerId }) as AnyModel);
}

/** Read a successful pi.dev catalog response. A missing or invalid Last-Modified header is 0. */
async function readCatalog(
	providerId: string,
	response: Response,
): Promise<{ models: AnyModel[]; lastModified: number; etag: string | undefined }> {
	const lastModified = Date.parse(response.headers.get("last-modified") ?? "");
	return {
		models: parseCatalog(providerId, await response.json()),
		lastModified: Number.isNaN(lastModified) ? 0 : lastModified,
		etag: response.headers.get("etag") ?? undefined,
	};
}

/** Whether a pi.dev catalog is newer than the model data shipped with pi. */
function isNewer(lastModified: number | undefined, localGeneratedAt: number | undefined): boolean {
	return localGeneratedAt === undefined || (lastModified !== undefined && lastModified > localGeneratedAt);
}

function remoteModels(entry: ModelsStoreEntry | undefined, localGeneratedAt: number | undefined): readonly AnyModel[] {
	return entry && isNewer(entry.lastModified, localGeneratedAt) ? entry.models : [];
}

/**
 * Request one provider's catalog from pi.dev. The User-Agent carries this pi's version, and pi.dev
 * serves the newest catalog published for a minimum version at or below it (see
 * `scripts/model-catalog-minimum-version.mjs` and `selectModelCatalog()` in
 * `scripts/model-catalog-protocol.ts`). So a client receives catalogs published after its release,
 * and those catalogs must work with this client's code.
 */
interface CatalogBatchRequest {
	providerId: string;
	validator: string | undefined;
	force: boolean | undefined;
	signal: AbortSignal;
	resolve: (response: Response) => void;
	reject: (error: unknown) => void;
}

interface ServerCatalogBatch {
	pending: CatalogBatchRequest[];
	scheduled: boolean;
}

interface BatchCatalogEntryResponse {
	status: number;
	body?: unknown;
	etag?: string;
	lastModified?: string;
	error?: string;
}

const catalogBatchStorage = new AsyncLocalStorage<ServerCatalogBatch>();

/** Coalesce concurrent PI_SERVER_MODE catalog refreshes into one GET /api/model-catalog request. */
export async function runWithServerCatalogBatch<T>(fn: () => Promise<T>): Promise<T> {
	if (process.env.PI_SERVER_MODE !== "true") return fn();
	if (catalogBatchStorage.getStore()) return fn();
	return catalogBatchStorage.run({ pending: [], scheduled: false }, fn);
}

function fetchServerProviderCatalog(
	providerId: string,
	validator: string | undefined,
	force: boolean | undefined,
	signal: AbortSignal,
): Promise<Response> {
	return new ChunkRequest({
		serverUrl: process.env.PI_SERVER_URL ?? "http://127.0.0.1:4217",
		authToken: process.env.PI_SERVER_AUTH_TOKEN ?? "",
		signal,
	}).getJson(
		`/api/model-catalog/providers/${encodeURIComponent(providerId)}?pi-version=${encodeURIComponent(VERSION)}${force ? "&force=true" : ""}`,
		validator ? { "if-none-match": validator } : undefined,
	);
}

async function flushCatalogBatch(batch: ServerCatalogBatch): Promise<void> {
	const items = batch.pending.splice(0, batch.pending.length);
	batch.scheduled = false;
	const active: CatalogBatchRequest[] = [];
	for (const item of items) {
		if (item.signal.aborted) item.reject(item.signal.reason);
		else active.push(item);
	}
	if (active.length === 0) return;
	if (active.length === 1) {
		const single = active[0];
		try {
			single.resolve(
				await fetchServerProviderCatalog(single.providerId, single.validator, single.force, single.signal),
			);
		} catch (error) {
			single.reject(error);
		}
		return;
	}

	const combinedController = new AbortController();
	let remaining = active.length;
	const cleanupListeners: (() => void)[] = [];
	for (const item of active) {
		const onAbort = () => {
			remaining--;
			if (remaining === 0) combinedController.abort(item.signal.reason);
		};
		item.signal.addEventListener("abort", onAbort, { once: true });
		cleanupListeners.push(() => item.signal.removeEventListener("abort", onAbort));
	}

	try {
		const providerIds = [...new Set(active.map((item) => item.providerId))];
		const anyForce = active.some((item) => item.force);
		const response = await new ChunkRequest({
			serverUrl: process.env.PI_SERVER_URL ?? "http://127.0.0.1:4217",
			authToken: process.env.PI_SERVER_AUTH_TOKEN ?? "",
			signal: combinedController.signal,
		}).getJson(
			`/api/model-catalog?pi-version=${encodeURIComponent(VERSION)}&providers=${encodeURIComponent(providerIds.join(","))}${anyForce ? "&force=true" : ""}`,
		);
		if (!response.ok) {
			const errorText = await response.text();
			for (const item of active) {
				if (item.signal.aborted) item.reject(item.signal.reason);
				else item.resolve(new Response(errorText, { status: response.status, headers: response.headers }));
			}
			return;
		}
		const payload = (await response.json()) as { providers?: Record<string, BatchCatalogEntryResponse> };
		for (const item of active) {
			if (item.signal.aborted) {
				item.reject(item.signal.reason);
				continue;
			}
			const entry = payload.providers?.[item.providerId];
			if (!entry) {
				item.resolve(new Response(null, { status: 404 }));
				continue;
			}
			if (entry.error !== undefined || entry.status !== 200) {
				item.resolve(new Response(entry.error ?? "", { status: entry.status }));
				continue;
			}
			const headers = new Headers({ "Content-Type": "application/json" });
			if (entry.etag) headers.set("ETag", entry.etag);
			if (entry.lastModified) headers.set("Last-Modified", entry.lastModified);
			const normalizedEtag = entry.etag?.replace(/^W\//, "");
			const normalizedValidator = item.validator?.replace(/^W\//, "");
			if (normalizedValidator && normalizedEtag && normalizedValidator === normalizedEtag) {
				item.resolve(new Response(null, { status: 304, headers }));
			} else {
				item.resolve(new Response(JSON.stringify(entry.body), { status: 200, headers }));
			}
		}
	} catch (error) {
		for (const item of active) item.reject(error);
	} finally {
		for (const remove of cleanupListeners) remove();
	}
}

function requestCatalog(
	providerId: string,
	catalogBaseUrl: string,
	signal: AbortSignal,
	validator?: string,
	force?: boolean,
): Promise<Response> {
	if (process.env.PI_SERVER_MODE === "true") {
		const batch = catalogBatchStorage.getStore();
		if (batch) {
			return new Promise<Response>((resolve, reject) => {
				batch.pending.push({ providerId, validator, force, signal, resolve, reject });
				if (!batch.scheduled) {
					batch.scheduled = true;
					queueMicrotask(() => {
						void flushCatalogBatch(batch);
					});
				}
			});
		}
		return fetchServerProviderCatalog(providerId, validator, force, signal);
	}
	const url = new URL(`/api/models/providers/${encodeURIComponent(providerId)}`, catalogBaseUrl);
	url.searchParams.set("types", REMOTE_CATALOG_MODEL_TYPES.join(","));
	return fetchWithRetry(
		url,
		{
			headers: {
				accept: "application/json",
				"User-Agent": getPiUserAgent(VERSION),
				...(validator ? { "if-none-match": validator } : {}),
			},
			signal,
		},
		{ attemptTimeoutMs: REMOTE_CATALOG_ATTEMPT_TIMEOUT_MS },
	);
}

/** Replaces the catalog with a credential-specific model list. */
export type PersonalizeCatalog = (
	catalog: readonly AnyModel[],
	context: RefreshModelsContext,
) => Promise<readonly AnyModel[]>;

/** Add a persisted pi.dev catalog overlay to a static built-in provider. */
export function withRemoteCatalog(
	provider: Provider,
	catalogBaseUrl: string = DEFAULT_CATALOG_BASE_URL,
	localGeneratedAt?: number,
): Provider {
	const catalogGeneratedAt = process.env.PI_SERVER_MODE === "true" ? undefined : localGeneratedAt;
	let dynamicModels: readonly AnyModel[] = [];

	return {
		...provider,
		modelCatalogAuth: "none",
		getModels: () =>
			mergeModels(
				provider.getModels(),
				dynamicModels.filter((model) => isModelType(model, "chat")),
			),
		getAllModels: () => mergeModels(provider.getAllModels?.() ?? provider.getModels(), dynamicModels),
		getDefaultModelId: provider.getDefaultModelId?.bind(provider),
		// pi.dev serves the catalog, so a stale provider login must not block or fail its refresh.
		refreshModelsAuth: "configured",
		refreshModels: async (context) => {
			const stored = context.stored;
			const restored = remoteModels(stored, catalogGeneratedAt).filter((model) => model.provider === provider.id);
			if (
				!(await context.publish({
					update: () => {
						dynamicModels = restored;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;
			// Skip the request if pi.dev was checked less than REMOTE_CATALOG_REFRESH_INTERVAL_MS ago.
			// An entry without lastModified (saved by an older pi, or after a failed first request) is
			// always refetched: remoteModels() ignores it, so waiting would leave the overlay empty.
			if (
				process.env.PI_SERVER_MODE !== "true" &&
				!context.force &&
				stored?.checkedAt !== undefined &&
				stored.lastModified !== undefined &&
				Date.now() - stored.checkedAt < REMOTE_CATALOG_REFRESH_INTERVAL_MS
			) {
				return;
			}

			// Only revalidate when a cached body backs the validator, so a 304 can never
			// leave the overlay empty.
			const validator = stored && stored.models.length > 0 ? stored.etag : undefined;
			const response = await requestCatalog(provider.id, catalogBaseUrl, context.signal, validator, context.force);
			if (context.signal.aborted) return;
			const checkedAt = Date.now();
			// Unchanged: dynamicModels already holds the stored overlay, so only the
			// freshness window moves.
			if (response.status === 304 && stored) {
				await context.publish({ persist: { ...stored, checkedAt } });
				return;
			}
			if (process.env.PI_SERVER_MODE !== "true" && (response.status === 404 || response.status === 501)) {
				await context.publish({
					persist: {
						...(stored ?? { models: [] }),
						checkedAt,
						lastModified: 0,
						etag: undefined,
					},
				});
				return;
			}
			if (!response.ok || (process.env.PI_SERVER_MODE === "true" && response.status !== 200)) {
				// Transient failure: the cached body and its validator stay valid, so keep the
				// etag and let the next refresh revalidate instead of downloading the catalog.
				const source = process.env.PI_SERVER_MODE === "true" ? "pi-server model catalog" : "Model catalog";
				throw new Error(`${source} request failed for ${provider.id}: ${response.status}`);
			}
			const catalog = await readCatalog(provider.id, response);
			if (context.signal.aborted) return;
			const entry: ModelsStoreEntry = { ...catalog, checkedAt };
			const published = remoteModels(entry, catalogGeneratedAt);
			await context.publish({
				persist: entry,
				update: () => {
					dynamicModels = published;
				},
			});
		},
	};
}

/**
 * Rewrite a saved OpenRouter list from pi 1.7.0 or older, where `openrouter-images` meant the chat
 * completions image API, to `openrouter-chat-images`. `openrouter-images` now means `POST /images`,
 * so a stale list would send chat-only image models there until the next network refresh, which
 * print mode never runs. A list saved after the rename always holds `openrouter-chat-images` models,
 * so a list with image models but none of those is old. Remove once `MINIMUM_PI_VERSION` passes 1.7.x.
 */
function migrateOpenRouterChatImageApi(models: readonly AnyModel[]): readonly AnyModel[] {
	if (!models.some((model) => model.api === "openrouter-images")) return models;
	if (models.some((model) => model.api === "openrouter-chat-images")) return models;
	return models.map((model) =>
		model.api === "openrouter-images" ? { ...model, api: "openrouter-chat-images" } : model,
	);
}

/**
 * Like `withRemoteCatalog`, but on each network refresh the catalog is passed through `personalize`
 * and the result is saved. Server catalogs overlay built-in models regardless of generation time;
 * local Pi applies only newer pi.dev catalogs. The saved entry holds
 * the personalized list, not the pi.dev catalog, and replaces the catalog, including offline.
 * The refresh interval and etag revalidation are skipped. An empty list (nothing saved yet, or an
 * empty catalog saved by an older pi after a failed or missing pi.dev catalog) falls back to the
 * built-in models.
 */
export function withPersonalizedCatalog(
	provider: Provider,
	personalize: PersonalizeCatalog,
	catalogBaseUrl: string = DEFAULT_CATALOG_BASE_URL,
	localGeneratedAt?: number,
): Provider {
	const catalogGeneratedAt = process.env.PI_SERVER_MODE === "true" ? undefined : localGeneratedAt;
	let personalModels: readonly AnyModel[] = [];
	const builtinModels = (): readonly AnyModel[] => provider.getAllModels?.() ?? provider.getModels();
	const getAllModels = (): readonly AnyModel[] => (personalModels.length > 0 ? personalModels : builtinModels());

	return {
		...provider,
		modelCatalogAuth: "provider",
		getModels: () => getAllModels().filter((model) => isModelType(model, "chat")),
		getAllModels,
		getDefaultModelId: provider.getDefaultModelId?.bind(provider),
		refreshModels: async (context) => {
			const restored = migrateOpenRouterChatImageApi(
				(context.stored?.models ?? []).filter((model) => model.provider === provider.id),
			);
			if (
				!(await context.publish({
					update: () => {
						personalModels = restored;
					},
				}))
			) {
				return;
			}
			if (!context.allowNetwork || context.signal.aborted) return;

			const response = await requestCatalog(provider.id, catalogBaseUrl, context.signal, undefined, context.force);
			if (context.signal.aborted) return;
			let remote: readonly AnyModel[] = [];
			if (process.env.PI_SERVER_MODE === "true" || (response.status !== 404 && response.status !== 501)) {
				if (!response.ok || (process.env.PI_SERVER_MODE === "true" && response.status !== 200)) {
					const source = process.env.PI_SERVER_MODE === "true" ? "pi-server model catalog" : "Model catalog";
					throw new Error(`${source} request failed for ${provider.id}: ${response.status}`);
				}
				const catalog = await readCatalog(provider.id, response);
				if (isNewer(catalog.lastModified, catalogGeneratedAt))
					remote = migrateOpenRouterChatImageApi(catalog.models);
			}
			const personalized = await personalize(mergeModels(builtinModels(), remote), context);
			if (context.signal.aborted) return;
			await context.publish({
				persist: { models: personalized, checkedAt: Date.now() },
				update: () => {
					personalModels = personalized;
				},
			});
		},
	};
}
