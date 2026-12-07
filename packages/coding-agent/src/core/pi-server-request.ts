import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

const DEFAULT_MAX_REQUEST_KB = 512;
const CHUNK_ENDPOINT = "/api/request/chunk";
const CHUNK_UPLOAD_CONCURRENCY = 4;
const GZIP_THRESHOLD_BYTES = 512;
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

export interface PiServerRequestOptions {
	serverUrl: string;
	authToken: string;
	signal?: AbortSignal;
}

export function getMaxRequestBytes(): number {
	const raw = process.env.PI_CLIENT_MAX_REQUEST_KB;
	if (raw === undefined || raw === "") return DEFAULT_MAX_REQUEST_KB * 1024;

	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) {
		throw new Error("PI_CLIENT_MAX_REQUEST_KB must be a positive number");
	}
	return Math.floor(value * 1024);
}

/** Compress JSON bodies with fast level-1 gzip when smaller than raw UTF-8. */
export function encodePiServerBody(body: unknown): { payload: Uint8Array<ArrayBuffer>; contentType: string } {
	const raw = Buffer.from(JSON.stringify(body), "utf-8");
	if (raw.length >= GZIP_THRESHOLD_BYTES) {
		const compressed = gzipSync(raw, { level: 1 });
		if (compressed.length < raw.length) {
			return {
				payload: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
				contentType: "application/octet-stream",
			};
		}
	}
	return { payload: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), contentType: "application/json" };
}

/** Decode either raw UTF-8 JSON bytes or gzip-compressed JSON bytes by magic header. */
export function decodePiServerBody(body: Buffer): string {
	if (body.length >= 2 && body[0] === GZIP_MAGIC_0 && body[1] === GZIP_MAGIC_1) {
		return gunzipSync(body).toString("utf-8");
	}
	return body.toString("utf-8");
}

function makeHeaders(authToken: string, contentType: string): Record<string, string> {
	return {
		"Content-Type": contentType,
		...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
	};
}

export class ChunkRequest {
	options: PiServerRequestOptions;

	constructor(options: PiServerRequestOptions) {
		this.options = options;
	}

	async getJson(endpoint: string, headers?: Record<string, string>): Promise<Response> {
		return fetch(`${this.options.serverUrl}${endpoint}`, {
			method: "GET",
			headers: { ...makeHeaders(this.options.authToken, "application/json"), ...headers },
			signal: this.options.signal,
		});
	}

	async postJson(endpoint: string, body: unknown): Promise<Response> {
		const { payload, contentType } = encodePiServerBody(body);
		const maxBytes = getMaxRequestBytes();
		if (payload.byteLength <= maxBytes) {
			return this.#postBytes(endpoint, contentType, payload);
		}

		const totalChunks = Math.ceil(payload.byteLength / maxBytes);
		const requestId = randomUUID();
		const chunkPrefix = `${CHUNK_ENDPOINT}?id=${requestId}&t=${encodeURIComponent(endpoint)}&n=${totalChunks}&i=`;
		let nextIndex = 0;
		let finalResponse: Response | undefined;
		let failureResponse: Response | undefined;

		const uploadWorker = async (): Promise<void> => {
			while (nextIndex < totalChunks && finalResponse === undefined && failureResponse === undefined) {
				const index = nextIndex;
				nextIndex++;
				const chunk = payload.subarray(index * maxBytes, (index + 1) * maxBytes);
				const response = await this.#postBytes(`${chunkPrefix}${index}`, "application/octet-stream", chunk);
				if (finalResponse !== undefined || failureResponse !== undefined) return;
				if (!response.ok) {
					failureResponse = response;
					return;
				}
				if (response.status !== 202) {
					finalResponse = response;
					return;
				}
			}
		};

		await Promise.all(Array.from({ length: Math.min(CHUNK_UPLOAD_CONCURRENCY, totalChunks) }, () => uploadWorker()));

		if (failureResponse) return failureResponse;
		if (finalResponse) return finalResponse;

		throw new Error("No final chunk response received from pi-server");
	}

	async #postBytes(endpoint: string, contentType: string, payload: Uint8Array<ArrayBuffer>): Promise<Response> {
		return fetch(`${this.options.serverUrl}${endpoint}`, {
			method: "POST",
			headers: makeHeaders(this.options.authToken, contentType),
			body: payload,
			signal: this.options.signal,
		});
	}
}
