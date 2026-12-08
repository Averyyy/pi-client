# @averyyy/pi-server

Server for `@averyyy/pi-client`. It stores session state and forwards client requests to upstream model providers.

## Install

```bash
npm i -g --ignore-scripts --legacy-peer-deps @averyyy/pi-server
```

## Start

```bash
pi-server
```

By default it listens on `http://127.0.0.1:4217` and stores sessions under `.pi/pi-server/sessions` in the current directory.

## Configure

Set provider keys in the server environment, then start the server:

```bash
OPENAI_API_KEY=your-key pi-server
```

Useful server settings:

```bash
PI_SERVER_HOST=127.0.0.1
PI_SERVER_PORT=4217
PI_SERVER_AUTH_TOKEN=your-token
PI_SERVER_SESSION_STORE_DIR=/path/to/sessions
PI_SERVER_UPLOAD_DIR=/path/to/upload_files
PI_SERVER_ACCOUNT_STORE_DIR=/path/to/accounts
```

Received files default to `~/.pi/upload_files`.

## Account Providers

PiServer owns Devin account login, credential persistence, token refresh, and model discovery. Connect with `pi-client`, run `/login devin`, and complete the browser authorization and redirect prompt. The client receives account status and model metadata.

Account files default to `~/.pi/pi-server/accounts`. Set `PI_SERVER_ACCOUNT_STORE_DIR` to choose another directory. The server restores saved account catalogs on startup, refreshes them in the background, after successful login, and every four hours. Expiring OAuth tokens refresh when needed. Failed discovery keeps the saved catalog and reports the error. `/logout` cancels the selected account's pending work and deletes its credentials and catalog.

The authenticated `/api/accounts` endpoint exposes the Devin account snapshot. Its inference and compaction requests use `options.authSource: "server-account"`, which selects the exact saved account model and server credentials.

## Google Antigravity

Install `agy` on the PiServer host and sign in as the OS user running PiServer. PiServer uses the CLI on its `PATH` or the executable at `PI_ANTIGRAVITY_CLI`. The CLI provides both the account's model catalog and inference through ACP; PiServer launches it as `agy acp` and uses only standard ACP. PiServer discovers the catalog the first time a client reads `/api/accounts` and again on account refresh, never in the background.

Each `agy` session runs on the PiServer host in the isolated `~/.pi/antigravity-workspace` directory (never in a server host project directory) without `--dangerously-skip-permissions`, keeping `agy` in `default` mode so host file/search/shell tool permissions are hard-denied while client `mcp_avery-ui_*` tools auto-approve without popups. Each session receives the client's `AGENTS.md`, model-invocable skills (`<available_skills>`), and custom prompt extensions via ACP's `_meta.antigravity.systemPrompt.append` without mutating `~/.gemini/` on the server host. Client workspace and extension tools run on the client through per-conversation MCP callbacks so `agy` reads live client files and skills directly. After each completed turn PiServer saves the `agy` session ID next to the session store and resumes that session after a restart or idle release.

In Pi Client, `/login google-antigravity` checks the existing CLI sign-in and reloads the catalog. Use `/model` to select a model. Continuing turns send `agy` only the new user input (with compact handoff context on new sessions or after another model replied), and custom prompt extensions travel through ACP's `_meta.antigravity.systemPrompt.append`. The client handles exposed extension tool calls, file and terminal requests, and approval prompts in the client session. PiServer runs at most one active Antigravity turn per session at a time (rejecting overlapping turns on the same session with HTTP 409) while allowing different sessions to run concurrently.

## Public Model Catalogs

The authenticated `/api/model-catalog?providers=...&pi-version=<version>` endpoint serves batched shared public catalogs from pi.dev alongside `/api/model-catalog/providers/:provider?pi-version=<version>`. Clients request only providers with configured authentication. The server fetches providers on demand and shares cached responses across clients using the same Pi version. Catalog requests include chat, image, and classifier metadata without provider credentials; clients determine model availability from their own credentials and configuration.

Catalogs are stored under `.model-catalog` inside the session store directory and remain fresh for four hours. Expired entries use ETag revalidation; concurrent requests share one upstream fetch. `force=true` requests revalidation immediately. Server startup does not fetch public catalogs. Failed refreshes report an error and retain the saved catalog for the next attempt. OpenRouter's credential-specific filtering remains on the client.

## Anthropic Subscriptions

Anthropic OAuth requests use Claude Code subscription request shaping on the server, based on [pi-anthropic-auth](https://github.com/gotgenes/pi-anthropic-auth). Continue using the client's existing `/login anthropic`; the client stores and refreshes its credentials and supplies the access token for each request. The server applies the same shaping to raw and simple chat streams, compaction, and cache warming.

The server adds the billing system block using the native request's Claude Code version and shapes Pi's default prompt sections after client payload callbacks. Project instructions, custom prompts, tool definitions, and signed assistant content are preserved. This applies to the `anthropic` provider's OAuth requests; API keys and other providers retain their existing behavior. The first user message must contain text. Pi's client-side extra usage warning reflects OAuth login status rather than the server's request shaping; verify actual consumption in Claude's usage page.

## Connect A Client

```bash
PI_SERVER_URL=http://127.0.0.1:4217 pi-client
```

With auth:

```bash
PI_SERVER_AUTH_TOKEN=your-token PI_SERVER_URL=http://127.0.0.1:4217 pi-client
```

Use the same release version for client and server. Client model selection uses the server's batched public catalog cache, `/api/accounts`, and client authentication. `/api/stream` (with inline `staticContext`), SSE-only `/api/session/compact` (with inline `staticContext` and `tree`), `/api/generate-images`, and `/api/classify` resolve server-side provider credentials or use credentials explicitly supplied by the client.

Image generation and classification stream heartbeat responses and journal completed results for recovery without repeating the provider operation. Cancellation is acknowledged after provider cleanup finishes. Request bodies of at least 512 bytes use level-1 gzip when smaller than raw UTF-8, and payloads that still exceed the configured byte limit upload raw binary chunks through `/api/request/chunk` (`202` empty acks).

## Request Timing

Set `PI_TIMING=1` on the client to print request latency diagnostics. The client requests an opt-in `event: timing` SSE frame from `/api/stream`; ordinary requests do not include that frame.

Client `clientPrepareMs` starts at the boundary named by `clientPrepareFrom`: an accepted run, the agent's tool-completion event, or a user-message start. The tool boundary includes subsequent extension handlers and request preparation, while excluding tool execution itself. `sessionInitMs` measures session initialization, and client `firstContentMs` measures the interval from starting the stream POST to receiving content.

Server fields are cumulative milliseconds from receipt of the HTTP request: `bodyReadyMs` marks parsed request data, `providerDispatchMs` marks the provider call, `upstreamRequestMs` marks the prepared upstream payload, `upstreamHeadersMs` marks the first upstream HTTP response, and `firstContentMs` marks the first nonempty text, thinking, or tool-call output. Final-only content also counts. Adapters without a lifecycle callback omit its field. For chunked uploads, server timing starts with the completing HTTP chunk. The client's `requestToHeadersMs` includes serialization, all upload chunks, server processing, and the response headers.

`providerDispatchMs` to `upstreamRequestMs` covers provider authentication, loading, and payload preparation on the server. `upstreamRequestMs` to `firstContentMs` includes HTTP setup, network transit, upstream queueing, retries, and model processing. `upstreamHeadersMs` separates the first upstream HTTP response from the remaining wait for content. These intervals do not measure model prefill separately. HTTP headers, heartbeat bytes, and empty stream events do not count as model content.

## Provider Failure Logs

PiServer writes a JSON `provider_failure` event to stderr when a chat stream, compaction, image generation, classification, or deferred operation fails. Search the service log by `sessionId`, `runId`, or model ID. The event shows the operation, failure phase, elapsed time, and available upstream status and error codes. Chat failures also report request shape, including message and tool counts and the requested reasoning level when supplied.


## Thread Viewer

Open the server's root URL and sign in with `PI_SERVER_AUTH_TOKEN`. The home page groups threads by their client working directory and lists running threads first. Threads are ordered by their latest activity; projects use their most recently active thread. The server records activity when it starts and finishes inference, compaction, image, classifier, and deferred operations. Reading history, reconnecting, synchronizing existing history, renaming, and replaying completed results do not advance that time. Archived sessions use their saved conversation timestamps until the server records a new operation. Cache warming uses the same provider request protocol and counts as activity. Sessions without activity appear last.

Project folders expand five threads at a time. Thread pages show the latest five conversation rounds; scrolling to the top loads five earlier rounds while keeping the current passage in place. Completed rounds expose the final answer; thinking and tool activity can be expanded separately, including while they stream.

Right-click a project to collapse or expand it, or to delete all its server conversations. Right-click a thread to delete that server conversation. The same menus are available through the context-menu key or Shift+F10. Deletion requires confirmation and includes saved history and observer records. Project deletion includes conversations beyond the currently loaded pages.

The server indexes projects once per process and updates only affected sessions as they change. Pagination reads the project's index without scanning every session. The browser loads visible expanded folders and keeps their pages in memory while the page remains open; unchanged folders reuse those pages. Offscreen changes are fetched when the folder becomes visible. JavaScript and CSS use build-versioned URLs and immutable browser caching, including across server restarts; HTML, authentication, and conversation responses remain `no-store`.

Viewer reads, writes, and notifications run asynchronously in order for each thread. Activity updates do not wait for viewer storage or notifications before dispatching inference. Observer updates publish their content index after storage commits; deletion waits for preceding operations, and server shutdown drains pending operations. Asset loading and authentication state I/O are also asynchronous.

Opening a thread reads its initial history and live updates through one event-stream request. A direct thread URL starts that stream alongside the project catalog. Unchanged session initialization and idempotent history writes do not resend the viewer's history snapshot.

The browser receives a separate, 7-day (`Max-Age=604800`) `HttpOnly`, `SameSite=Strict` session cookie scoped to `/viewer`. That cookie authorizes only viewer reads and same-origin session deletion. Active viewer session records are keyed by an HMAC derived from `PI_SERVER_AUTH_TOKEN` and persisted in `.viewer/auth.json` so the same browser stays signed in across closes and server restarts for seven days, while logging out, locking out, running `pi-server viewer unlock`, or changing `PI_SERVER_AUTH_TOKEN` invalidates them. Provider requests and ordinary session APIs retain bearer authentication. Configure HTTPS at the reverse proxy for public access; the proxy must preserve the request host and HTTPS protocol. The viewer requires a configured server token.

Ten failed token checks lock authenticated access, including correct tokens. The count persists across restarts and is shared by viewer login and requests that supply an incorrect API authorization header. Requests without API credentials do not consume attempts. A successful viewer login resets the count; ordinary client traffic does not. Unlock on the server, using the same configuration and session directory as the running process:

```bash
PI_SERVER_SESSION_STORE_DIR=/path/to/sessions pi-server viewer unlock
```

Unlocking takes effect without restarting the server. There is no HTTP unlock endpoint.

Matching `pi-client` releases publish event-triggered updates through `/api/observer` containing the current branch's committed messages, project directory, title, and explicit run/tool state. Transient mid-turn updates and live drafts are sent while an active browser viewer is watching (`watching: true` in observer responses or `viewer_watching` SSE events on `/api/stream`), and committed entries flush once turns settle. Running and idle reports share the TUI working indicator's session lifecycle, including tools, compaction, asynchronous completion handlers, and cancellation acknowledgement; parent threads report running status while any linked subagent is running. Completed idle reports persist across server restarts; unfinished running reports restore as unknown. The browser receives server updates through its own event stream. The observer does not modify the server's inference tree or provider context. Its history and authentication state live under `.viewer` inside the session directory.

Existing server sessions are read from the recovered snapshots and WAL records. Projects use the remote working directory declared in the effective system message or Pi's standard system-prompt directory field; only sessions without that metadata appear as unassigned archives. Saved branch history is available without a connected client, and successful session writes update open viewer pages.

The viewer displays history saved by the server or published by a connected client. A session containing only initialization metadata has no saved conversation body. System instructions are used for project metadata and excluded from the conversation display. Images are represented as attachment labels. Transcript Markdown does not execute HTML or load external images.

The frontend is maintained in `viewer/` and ships as static assets in `dist/viewer/`. Build it with `npm run build:viewer`; `npm run build` includes that step.
