# @averyyy/pi-client

Client CLI for connecting Pi to a `pi-server` instance.

## Install

```bash
npm i -g --ignore-scripts --legacy-peer-deps @averyyy/pi-client
```

`--legacy-peer-deps` avoids npm peer override warnings when upstream Pi is already installed globally.

## Use

Connect to your server:

```bash
PI_SERVER_URL=https://pi-server.example.com pi-client
```

Send one prompt and exit:

```bash
PI_SERVER_URL=https://pi-server.example.com pi-client -p "Say exactly: ok"
```

Send a file or folder to the server:

```bash
PI_SERVER_URL=https://pi-server.example.com pi-client send /path/to/file-or-folder
```

The server saves it under its configured upload directory, which defaults to `~/.pi/upload_files`.

## Server Auth

If your server uses an auth token, set it on the client:

```bash
PI_SERVER_AUTH_TOKEN=your-token PI_SERVER_URL=http://127.0.0.1:4217 pi-client
```

Use matching client and server releases. Ordinary provider credentials, environment overrides, and request headers are configured on the client and forwarded for inference. Devin accounts store and resolve their credentials on the server. Google Antigravity uses `agy` on the PiServer host.

Ordinary built-in model catalogs come from pi-server's shared pi.dev cache via batched `GET /api/model-catalog` requests for configured providers, and startup shares a single `/api/accounts` snapshot read. Server metadata takes precedence over bundled metadata for the same model type and ID, independently of the package build date. The client determines chat, image, and classifier availability from its own credentials and configuration. OpenRouter's credential-specific model filtering runs on the client. The Devin catalog comes from PiServer and the Antigravity catalog comes from `agy`. Extensions and codemode scripts use the normal model registry APIs. MCP connections, tools, and other provider logins remain in the client process.

`PI_CLIENT_MAX_REQUEST_KB` (default `512`, e.g. `64`) strictly bounds each client HTTP request body. Payloads of at least 512 bytes use level-1 gzip when smaller than raw UTF-8; requests whose wire payload still exceeds the limit stream parallel raw binary slices through `POST /api/request/chunk` (`202` empty acks).

## Read-only Server Viewer

Open the server URL in a browser and sign in with its Bearer token to browse saved threads by project. The client publishes committed conversation history and live thinking/tool activity through `/api/observer` when at least one viewer is watching; while no viewer is watching, transient mid-turn drafts are skipped and committed entries flush once turns settle. Active viewers wake observer live streaming through `/api/observer` responses and `viewer_watching` SSE events on `/api/stream`. Observer connection errors are reported in the terminal and do not interrupt prompts or tools.

The browser can view threads but cannot operate the client. Run and idle indicators follow the client lifecycle. Normal runtime shutdown waits up to ten seconds for the final observation update, and delivery failures are reported without changing the prompt result or exit status.

## Prompt Cache Warming

Cache warming replays eligible requests through pi-server with the original prompt, tools, model, and cache options, limiting output to one token. The default `streaming` mode warms during active agent runs. To also warm while waiting for input, set this in your global Pi settings:

```json
{
  "cacheWarming": "idle"
}
```

The server confirms the cache retention used by each request, and the client uses that policy for refresh timing and cost decisions. The model must declare a prompt-cache lifetime, and the expected savings must reach $0.05. `/session` shows the warming decision. Set `cacheWarming` to `"off"` to disable it. Refresh usage counts toward session totals without adding model messages; cancellation and changed model/context stop warming. Requests use the same 64 KiB transport limit.

## Devin Pro

Update both `@averyyy/pi-client` and `@averyyy/pi-server` to a version with native Devin support. Start `pi-client` with your server connection configured, then:

```text
/login devin
/model devin/swe-2-medium
```

Login displays Devin's browser authorization link. Complete sign-in and paste the full final redirect URL into the login prompt. PiServer exchanges the code and saves the session token in its account store. The account catalog loads after login; `pi-client --list-models swe-2` lists the discovered SWE-2 variants. Choose the exact variant (for example `swe-2-high` or `swe-2-max`) to change effort.

Authentication, account model discovery, and inference run on PiServer. The server restores the saved catalog on startup, refreshes it in the background and after login, and refreshes it every four hours. Discovery failures retain the saved catalog and report the error. Pi continues to own tools, agent loops, session history, and subagents. No Devin CLI installation or provider extension is needed. Remove conflicting Devin extensions before enabling the native provider.

The integration exposes concrete models, not Devin's Fusion/router harness. A revoked session requires `/login devin` again; no refresh endpoint or token lifetime is invented.

Protocol references: [pi-devin](https://github.com/mizorewww/pi-devin), [pi-devin-provider](https://github.com/fadlee/pi-devin-provider), and the [Devin protocol descriptors](https://github.com/can1357/oh-my-pi/tree/main/packages/ai/src/providers/devin/proto).

## Google Antigravity

Install [Antigravity CLI](https://antigravity.google/docs/cli/tutorial/) on the PiServer host and sign in to `agy` as the OS user running PiServer. In Pi Client, use `/model` to select a model from the server CLI's catalog. `/login google-antigravity` checks the existing `agy` sign-in and reloads that catalog. PiServer also runs the ACP conversation with `agy`.

`agy` is the agent: it owns the account catalog, its native harness instructions, context, inference, and native tools. When continuing an `agy` session, Pi sends only the new user input and caches static per-session configuration on PiServer by SHA-256 hash across turns and restarts. When starting a new `agy` session mid-thread (such as switching models or after an expired session) or after another model replied, Pi includes a bounded multimodal handoff (preserving recent images, workspace state, embedded file links locally, and a 48k-character budget with optional `compaction.model` summarization for overflow heads). An 8-branch LRU keeps multiple `/tree` branches natively resumable via `session/resume`. Your client `AGENTS.md` context files, model-invocable skill declarations (`<available_skills>` pointing to your live client `SKILL.md` paths), `antigravity.additionalDirectories` workspaces, and custom prompt extensions (such as `--append-system-prompt`, custom prompts, and extension prompt sections/guidelines) are translated per session into ACP without writing files to the PiServer host or replacing `agy`'s native prompt. Models advertised by the CLI, including available Orchestrator variants, as well as the live subscription tier and slash commands come from the single discovery handshake and `/api/accounts` snapshot.

In pi-server mode, Pi exposes your active client workspace and extension/SDK tools (excluding `todo` and `ask_user_question`, which map to `agy`'s native plan and elicitation, plus any patterns in `antigravity.excludeTools`) over standard Streamable HTTP MCP (with MCP `2026-07-28` `notifications/tools/list_changed` hot-reload, tool annotations, progress notifications, and cancellation without restarting `agy`) so `agy` reads live client skills and runs file/shell operations on your client machine rather than the server host; in standalone mode only non-builtin extension/SDK tools are exposed over MCP. Those exclusions apply across both MCP and `codemode` (`ALL_TOOLS`, `ctx.tools`, and prompt declarations). Set `antigravity.tools` in `settings.json` to a list of tool names or `*` patterns (for example `["read", "ssh_*"]`) to allowlist them (including matched deferred tools), `antigravity.excludeTools` to deny specific tool names or `*` patterns in addition to the built-in exclusions, `antigravity.exposeDeferredTools: true` to expose all deferred tools, or `antigravity.tools: []` to disable MCP tool exposure. Set `antigravity.autoApproveTools` in pi-server mode to restrict which client MCP tools auto-approve (non-empty allowlists also auto-approve `readOnlyHint: true` tools while prompting for mutating tools). Interactive TUI sessions surface live ACP `usage_update` context utilization and tier in the footer and `/session`, expose `agy` native slash commands via `/agy-<cmd>` (or `/agy:<cmd>`), provide `/agy-compact` to compact only `agy` while keeping `/compact` for double compaction (`agy` + `compaction.model`), show live subagent progress with `/agy-agents` (and mirror subagents into the PiServer viewer while watched), and list/attach persisted `agy` conversations with `/agy-sessions`. Mid-turn steering injects into the active `agy` turn over ACP, and follow-ups run once the turn settles.

Pi records the tool calls `agy` makes with its own tools as Pi's `read`, `edit`, `write`, and `bash` calls when ACP's standard fields say exactly what ran: a read of one file, a change to one file, or a command in a terminal Pi ran for `agy`. Other calls, such as searches and web fetches, become notes in `agy`'s reply. Another model can then continue the session without being shown tools it cannot call.

### Rules for a personal `agy` sign-in

Your `agy` account is governed by Google's [Antigravity Terms](https://antigravity.google/terms) (section 6), [FAQ](https://antigravity.google/docs/faq), and [ACP documentation](https://antigravity.google/docs/ide/extensions/acp). Under section 6, running the unmodified `agy` harness through supported interfaces—including third-party UIs via ACP, calling it as a tool or subagent from another harness, headless mode, and supported extensions (MCP servers, skills, rules, hooks, plugins, and supported prompt extensions)—is permitted. Violations are scoped to Antigravity access with an appeal path and do not affect the broader Google account. Account-level compliance remains your responsibility:

- Keep `agy` unmodified. Pi launches official `agy acp` (with `--dangerously-skip-permissions` in standalone mode, or permission-gated `default` mode on PiServer to isolate the server host while auto-approving client MCP tools) and never extracts or reuses `agy` OAuth credentials outside the official runtime.
- Do not repurpose `agy` as a raw model proxy for an external inference loop; Pi refuses standalone/one-off completion requests (compaction summaries, branch summaries, session naming) on Antigravity models.
- One person per sign-in: do not share, pool, or resell your PiServer `agy` sign-in across multiple users.
- To keep Pi's global rule and skills out of `agy`, start the session with `--no-context-files` and `--no-skills`. To restrict or disable extension MCP tools, set `antigravity.tools` in `settings.json`.
- For raw API inference outside the Antigravity harness, use Pi's `google` provider with a Gemini API key.

## Update

`pi-client update` installs the latest client and server packages without stopping active client sessions. Existing sessions block new prompts until you run `/reload`; `/reload` restarts that session on the new runtime and resumes its persisted history.

## Related Package

Install the server separately:

```bash
npm i -g --ignore-scripts @averyyy/pi-server
```
