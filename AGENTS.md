# Development Rules

## Conversational Style

- Keep answers short and concise
- No emojis in commits, issues, PR comments, or code
- No fluff or cheerful filler text (e.g., "Thanks @user" not "Thanks so much @user!")
- Technical prose only, be direct
- Use concise, clear, simple language. Define unavoidable jargon before using it.
- Explain non-trivial designs and problems as: problem, concrete example or short trace, then solution. State why the solution is necessary and distinguish it from optional complexity.
- Prefer concrete behavior and small illustrations over abstract summaries, dense terminology, or unexplained lists of changes.
- When the user asks a question, answer it first before making edits or running implementation commands.
- When responding to user feedback or an analysis, explicitly say whether you agree or disagree before saying what you changed.

## Code Quality

- Read files in full before wide-ranging changes, before editing files you have not fully inspected, and when asked to investigate or audit. Do not rely on search snippets for broad changes.
- After completing implementation work, add any reusable lessons from the task to this `AGENTS.md` so future agents do not rediscover the same rule.
- Before recommending a fix design, check how sibling implementations (other adapters, providers, commands) handle the same concern, and follow that pattern. If you deviate, say why.
- No `any` unless absolutely necessary.
- Never tell the members of a typed union apart with `in` (`"report" in entry`): make it a tagged union (a `kind` field) and switch on the tag. `in` is only for values of unknown type at a trust boundary (wire input, files, Node errors), for feature detection, and for stored or frozen wire formats that a version bump would have to change (say so in a comment).
- No runtime checks of values whose types TypeScript already guarantees (no `typeof`/`instanceof`/`Array.isArray`/shape guards on typed parameters, typed callback results or typed declarations). Validate only at decided trust boundaries (wire input, schema-checked arguments and params).
- Never compare values by serializing them (`JSON.stringify`, canonical JSON, a joined text key): it allocates on every comparison, also when nothing changed. Compare by identity where the value is shared, else field by field (a set of names: same size and each name in the other). Where a text key is unavoidable (a `Map` key), build it once and keep it.
- Inline single-line helpers that have only one call site.
- Check node_modules for external API types; don't guess.
- **No inline imports** (`await import()`, `import("pkg").Type`, dynamic type imports). Top-level imports only.
- In `packages/coding-agent`, resolve package assets through helpers in `src/config.ts`. Do not use `__dirname` directly; the helpers account for source checkouts, npm installations, and standalone binaries.
- Never remove or downgrade code to fix type errors from outdated deps; upgrade the dep instead.
- Use only erasable TypeScript syntax (Node strip-only mode) in code checked by the root config (`packages/*/src`, `packages/*/test`, `packages/coding-agent/examples`): no parameter properties, `enum`, `namespace`/`module`, `import =`, `export =`, or other constructs needing JS emit. Use explicit fields with constructor assignments.
- Always ask before removing functionality or code that appears intentional.
- Do not preserve backward compatibility unless the user asks for it.
- Never hardcode key checks (e.g. `matchesKey(keyData, "ctrl+x")`). Add defaults to `TUI_KEYBINDINGS` (`packages/tui`) or `APP_KEYBINDINGS` (`packages/coding-agent`) so they stay configurable.
- Never modify `packages/ai/src/models.generated.ts` directly; update the catalog definitions in `packages/ai/catalog/` instead (see its README), then regenerate. Including the resulting `models.generated.ts` diff is always OK, even if regeneration includes unrelated upstream model metadata changes. The generated model data in `packages/ai/src/providers/data/` is gitignored: never stage it, and don't look for it in git history.

## Chord v2 Code Style

Binding for Chord v2 (`packages/chord/src/`) and its tests, when writing and when reviewing. The model is pi-durable's source.

- Files: one concept per file, named after it; no one-helper files, no grab-bag files. First line: a comment saying what the file is for. Order: imports, exported types, then the public entry point first and its helpers below it in the order they are used; constants right above their first user. A blank line between top-level declarations. Split files by concept, never by size: one concept may take a long file (up to about 1,000 lines is fine); a second concept in a file is the reason to split.
- Functions: every export has a one-line doc comment saying what it does or guarantees. Inline comments explain a non-obvious why (cost, race, decided rule), never what the next line does. Short functions with one job (about 40 lines needs a reason; one `switch` over a tagged union is fine). No boolean flag parameters that switch behaviour: two functions or a tagged value. Never write the same lines twice. Context last: required args, then `context`/`ctx` (always required, as in Durable; optional only on error-reporting paths), then optional args.
- Types and checks: tagged unions for every state and result. Casts only where TypeScript cannot express a decided invariant, each with a short why. Every remaining runtime check names the trust boundary it serves (wire input, schema-checked params and arguments, declaration policy the types cannot express). Same-host values are plain data, immutable by convention: never copied, frozen or walked to enforce it; freeze only Chord-owned metadata when a decision says so. No defensive code against broken adapters, callers or our own modules.
- Cost and memory: no hot-path work a decision did not ask for (walks, copies, compilations, per-call allocations). The function doing counted work counts it through its context; call sites never count for others. Caches are `WeakMap`s keyed by their owner, each with a GC test; no module-level strong caches.
- Names and API: the design's vocabulary (`params`, `binding`, `principal key`), no invented synonyms; decided `ChordError` codes and reasons. Export only what a later layer or app needs. No dev or test modes, no unrequested options.
- Tests: one test file per source file, one `describe` per mechanism, the layer spec's test list case by case; cost guards through the in-memory telemetry adapter; GC tests for every cache and binding. Every slice also adds one or more runnable examples in `packages/chord/test/examples/NN-topic.ts`, one topic each, numbered across slices, written as references for Chord's users (Durable's `test/examples/` format: header with what it shows and how to run it, commented steps, printed results).
- Slices: Chord v2 is built in vertical slices (`packages/chord/docs/slices.md`). Implementers and reviewers read the slice spec, the feature map in `slices.md` and the whole of `packages/chord/docs/design.md` in full, and check the work against all three; slice specs cite design sections for orientation, not as a reading limit.
- Deferred work: anything left to a later slice goes into the section "Carry-over" of `packages/chord/docs/slices.md` under that slice, in the same change; a slice's spec and build include every entry of its section.
- Before reporting: re-read every changed file top to bottom as a stranger would; each file must be understandable without jumping around. Then `npm run check` and the layer's tests.

## Agent Core Tool Scheduling

- In parallel tool mode, do not downgrade an entire tool batch to sequential just because one tool has `executionMode: "sequential"`. Treat sequential tools as source-order barriers: run the parallel segment before them concurrently, run the sequential tool alone, then continue with the next parallel segment. Same-file edit/write ordering belongs in `withFileMutationQueue()`, and bash stays sequential so validation commands do not overlap sibling tool calls.
- After a tool batch is cancelled, keep a result for each call in source order. Skip preparation and hooks for calls reached after cancellation and record an abort result for each.
- Coalesce tool progress updates at the shared `executePreparedToolCall()` callback path, not inside individual tools or UI renderers. `tool_execution_update` may drop intermediate same-tick partials, but must flush the latest partial before `tool_execution_end`; the final tool result remains authoritative.
- Keep hot-path message/context transforms single-pass in shared code such as `convertToLlm()` and `buildSessionContext()`. Benchmark before keeping perf changes, and revert candidates that only move cost or improve one path while measurably regressing the common path.
- Keep cancellation state in `AgentSession`: show `Aborting...` and ignore repeated interrupts until the old operation finishes. New steering/follow-up messages submitted during cancellation must queue immediately and resume through the shared session run lifecycle only after cancellation ends; do not await cancellation inside queueing callbacks or make the old abort promise wait for the new run. Clearing/dequeueing those messages must prevent their automatic continuation. A pi-server disconnect is not cancellation: await explicit remote cancellation acknowledgement before continuing, and retain unconfirmed cancellations and queued intent for an explicit retry on failure.
- `AgentSession` marks a run active before `before_agent_start` so concurrent input queues into it. Model switches that abort an active run must skip that abort while the run is still being prepared (`_isPreparingRun`); otherwise `setModel()` from a `before_agent_start` handler waits on its own run.
- Keep validation evidence in ordinary tool results; do not cache failed commands or modified paths for repeated next-turn reminders. Corrected commands can differ in arguments or working directory, and unrelated success cannot prove a failure resolved.
- Keep TUI transcript rendering separate from model context projection: preserve the full active branch in the durable session tree, keep the conversation above the latest compaction visible in the TUI, fold entries earlier than the second-most-recent compaction (`type: "compaction"` or `antigravity_compaction` `CustomEntry`), and lazy-load earlier active-branch entries in bounded batches on scroll-up or `app.session.loadEarlier`; render persisted compaction entries only once. Record pure Antigravity compactions (without a non-`agy` `compaction.model`) as `antigravity_compaction` `CustomEntry` markers so switching away from `agy` keeps model context untouched while the UI honestly shows the Antigravity `[compaction]` card without a summary result (`compaction.model` compactions still record and render full `CompactionEntry` summaries and cost notices). Drive working indicators from `session.isWorking` and `working_state_changed`, including restoration after transient compaction or retry indicators. Intra-turn compaction emits `willRetry: false` and does not fire another `turn_start`; its retry flag does not determine session activity.
- When replaying OpenAI Responses history after a tool changes representation, keep `call_id` as the tool-call/output pairing key and omit the optional item `id` unless its prefix matches the serialized item type: `fc_*` for `function_call`, `ctc_*` for `custom_tool_call`.

## pi-client / pi-server Request Sync

- Public catalog refreshes use `Provider.modelCatalogAuth: "none"` and check client authentication configuration before network access. Unconfigured providers restore cached metadata without requesting catalogs. Public requests omit provider credentials and do not refresh OAuth tokens; account discovery and extension catalog hooks retain provider authentication.
- In `PI_SERVER_MODE`, public catalog requests use `/api/model-catalog/providers/:provider` with the client's exact Pi version. Pi-server fetches pi.dev on demand, shares concurrent requests, and persists version-specific catalogs. The server owns the four-hour freshness interval; client refreshes read that cache without a second freshness interval. An unavailable server catalog endpoint is an explicit error.
- In `PI_SERVER_MODE`, apply server catalog metadata during cache restoration, network refresh, and OpenRouter personalization regardless of the bundled catalog's generation time. For matching model type and ID, server metadata takes precedence. Package build timestamps do not establish model-data freshness; verify newly listed models through the installed client and running server.
- Transient public catalog HTTP failures must not advance `checkedAt`; retain the cached catalog and ETag so the next ordinary refresh retries. Server catalog requests must not forward provider credentials or determine client model availability.

- In `PI_SERVER_MODE`, ordinary model operations use pi-server transport and built-in public catalogs come from pi-server's pi.dev cache. The client owns their availability and configuration. Devin uses server-owned credentials and model discovery through `/api/accounts`. Antigravity model discovery and inference use the official `agy acp` runtime under the PiServer OS user. PiServer discovers the agy catalog on its first read and on explicit refresh (`/model`, `/login`) and serves it inside the `/api/accounts` snapshot; no timer and no client startup starts agy. Standalone Pi uses its own host's CLI. `/login google-antigravity` asks the host to rediscover and loads its models.
- Devin account requests carry `options.authSource: "server-account"` through chat, compaction, and cache warming. Resolve the exact account model and credentials on the server. Local Pi sessions retain native Devin account login and discovery.
- Apply client `models.json` `modelOverrides` to the matching account models. Reapply Devin metadata overrides at server dispatch. Antigravity model IDs and effort choices come from the single `session/new` response (`configOptions` model selector + `models.availableModels`), followed by `session/close` without looping `session/set_config_option`. Native Orchestrator choices use the same model config request as other models.
- To stay within Google's Antigravity Terms (section 6), agy runs as the unmodified agent harness over standard ACP v1 (`@agentclientprotocol/sdk`, `protocolVersion: 1`): Pi never reads or exports agy credentials and never uses agy as a raw model proxy for Pi's one-off requests (summaries, session naming, standalone `streamSimple` completions). Continuing an active or resumed agy session sends only the new user input (plus compact handoff context when another model replied or Pi summarized the branch since agy's last reply); starting a new agy session mid-thread includes compact prior-thread handoff context before the current user turn. Custom prompt extensions (custom prompt, `--append-system-prompt`, extension prompt sections and exposed tool guidelines, never Pi's built-in harness prompt) pass via ACP's `_meta.antigravity.systemPrompt.append`. Launch `agy acp` for catalog discovery/logout and `agy acp --dangerously-skip-permissions` (with `mode: "auto"` on new sessions) for session turns across interactive TUI, `-p`, JSON, RPC, and subagent sessions. Include the OS user running Pi/PiServer in agy sign-in errors (`getAntigravityOsUser()`, `AntigravityCatalogSnapshot.user`) because Windows Credential Manager isolates keyrings per OS user SID.
- Pi's context files (`AGENTS.md`) and model-invocable skills reach agy via per-session ACP `_meta.antigravity.systemPrompt.append` translation (`antigravity-instructions.ts`), never by syncing files or junctions into `~/.gemini/` or `~/.avery-ui/skills` on the host. Standalone Pi forwards global `AGENTS.md` and skills (agy reads project `AGENTS.md` from the local workspace); `PI_SERVER_MODE` forwards global + project `AGENTS.md`, skills, and client `cwd` so every session reads live client files directly.
- The ACP display client is `avery-ui`. Use `ANTIGRAVITY_CLIENT_NAME` for ACP client identity (including `version: VERSION` in `clientInfo`) and MCP server identity. Preserve user-authored instructions, skill contents, tool definitions, and messages verbatim.
- For standalone session turns, launch `agy acp --dangerously-skip-permissions` and set the ACP `mode` config option to `auto` after `session/new` (resumed conversations keep their own mode). For PiServer session turns, launch `agy acp` in `default` mode without `--dangerously-skip-permissions` in `~/.pi/antigravity-workspace`: auto-approve `mcp_${ANTIGRAVITY_CLIENT_NAME}_*` client MCP tools (`allow_once`), hard-deny host workspace tools (`read`/`edit`/`delete`/`move`/`execute`/`search`, `reject_once`), and inject a remote-mode prohibition against local host file/shell tools into `_meta.antigravity.systemPrompt.append`.
- Keep the personal `agy` sign-in rules (unmodified `agy`, no credential extraction, no raw model proxying, one person per sign-in) in `packages/pi-client/README.md`, citing Google's Terms (section 6), FAQ, and ACP docs.
- Expose non-builtin extension and SDK tools to agy over a per-conversation loopback standard MCP server (without `_meta["antigravity/alwaysLoad"]`) in standalone mode, and expose client workspace tools (`read`, `edit`, `write`, `bash`) alongside extension/SDK tools in `PI_SERVER_MODE` (because real `agy` runs on the PiServer host and does not delegate ACP `fs/*` or `terminal/*` callbacks to the client), filtered by `antigravity.tools` (`createToolNameMatcher`) when configured (setting `[]` disables MCP tools), and never expose `todo`/`ask_user_question`, which map to agy's native plan and questions. Real `agy` ACP servers accept HTTP `mcpServers` even when `initialize` omits `agentCapabilities.mcpCapabilities`; reject only when `mcpCapabilities.http === false`. Ignore agy's duplicate `tool_call`/`tool_call_update` updates for Pi's own MCP server (`mcp_${ANTIGRAVITY_CLIENT_NAME}_*`) because Pi already displays and records those executions on `tools/call`. In PiServer mode serialize turns per session in `AntigravitySessions.begin()` while allowing concurrent turns across different sessions, send tool and UI callbacks to the client, and return their results through ChunkRequest. Await ACP cancellation and running Pi tools before settling the turn. Keep Antigravity out of cache warming and do not replay failed ACP turns automatically.
- Advertise `fs` and `terminal` client capabilities and serve them in the Pi workspace (`antigravity-workspace.ts`), so any ACP workspace requests land in the user's workspace. PiServer always starts agy in the isolated `~/.pi/antigravity-workspace` directory on its host (never in a host project path matching client `cwd`), so all file reads, skills, and `AGENTS.md` come strictly from the client.
- The client answers Antigravity callbacks concurrently: agy runs tools in parallel and `terminal/wait_for_exit` can wait on a terminal a later request kills. Payload and response callbacks stay ordered, and a stream without agy callbacks must not gain an extra await before cleanup.
- PiServer saves the agy session ID with a digest of agy's latest reply (and prompt-extension digest when set) after each completed turn. A Pi branch whose latest agy reply and prompt extension match continues the session, in memory or in a new process with `session/resume`, else `session/load` (ignore the replayed updates); any other branch or changed prompt extension starts a new agy session with prior conversation handoff context. A failed or cancelled turn and a deleted session drop the record.
- An Antigravity session's context travels through the shared PiServer context store; `AntigravitySessions` only owns the agy process lifecycle. PiServer stores the relayed tool results and names client-produced ones by `toolCallId` and `timestamp`: `createToolResultMessage()` stamps `Date.now()`, so a result rebuilt from the client's outcome must take PiServer's timestamp to hash the same.
- Automatic session naming and other requests that reuse the session ID run as turns in the live agy conversation and replace it. Skip session naming for Antigravity models.
- Persist ACP-executed Pi tools as paired assistant calls and tool-result messages through the agent loop, including when the ACP prompt fails or is cancelled. Close any active text/thinking block before a mid-turn tool runs, and render interleaved assistant `thinking`, `text`, and `toolCall` blocks in chronological order in both live TUI streaming, session reload (`renderSessionItems`), and HTML export rather than grouping all assistant text above all tool rows. Record agy's own `tool_call`/`tool_call_update` calls as Pi's `read`, `edit`/`write`, or `bash` only when ACP's standard fields say exactly what ran (`kind: read` with one location, `kind: edit` with one diff, `kind: execute` with a terminal Pi created, whose command and output the runtime observes on the workspace requests); record every other call as a text note in agy's reply, never as a tool call other models cannot call. The runtime (`antigravity-native-tools.ts`) is the only translator: hosts relay and show its display events as live Pi tool rows. Map native plans and elicitation into the Pi extension records.
- Antigravity MCP tools execute mid-stream via `executeAntigravityTool()` before `message_end` appends the assistant message to `agent.state.messages`. Track each in-flight Antigravity tool call's issuing `AssistantMessage` by its root tool call ID (resolved through `NestedToolCallRunner.rootToolCallId()` for multi-level nesting) and fall back to `agent.state.streamingMessage` before `_findLastAssistantMessage()`, so nested `ctx.executeTool()` calls (such as `codemode` scripts) resolve the active turn's assistant message instead of failing on turn 1 or reading a stale prior turn.
- `agy` 1.5.18 uses MCP `2026-07-28` (`server/discover` + `POST subscriptions/listen`) rather than legacy `GET` SSE for `notifications/tools/list_changed`; support both in `antigravity-tools.ts` for zero-restart tool hot-reload on `>0 -> >0` transitions, and include active `model-only` tools (like `codemode`) alongside `direct` and allowed `deferred`/`codemode` tools.
- Capture initial `available_commands_update` and `usage_update` pushed during `open()` before `this.conversation` is constructed, and fall back from `session/load` `-32002` to `session/resume` when attaching native `agy` sessions.
- Cache static per-session Antigravity config on PiServer by canonical SHA-256 hash in memory and on disk (`.agy-config.json`), and clear client `sentAntigravityConfigs` alongside `contextKnowledge` on `CONTEXT_NOT_FOUND` so wiped server restarts recover in a single 409 retry instead of two.
- In `agy 1.5.18` ACP, normalize `session/update` frames through `antigravity-acp-protocol.ts` using structured fields (`name`, `kind`, `content`) rather than `title` heuristics: preserve canonical tool names (never flatten to `agy_other`/`agy_*`), losslessly deep-merge `args`/`rawInput`/`rawOutput`/`_meta`/unknown keys across partial updates with monotonic terminal status, normalize `/C:/...` Windows URI drive prefixes in `antigravity-workspace.ts`, route `<childSessionUuid>:<innerToolCallId>` root-stream updates/permissions in `antigravity-runtime.ts` & `AntigravitySubagentTracker`, reduce `update_steps`/`plan` in-place via `AntigravityPlanReducer`/`showPlan`, persist non-Pi call metadata in `antigravity_native_tools` (`ANTIGRAVITY_NATIVE_TOOLS_CUSTOM_TYPE`), and render via declarative `ANTIGRAVITY_TOOL_RENDERERS` (rebuilding `packages/coding-agent` `dist/` before running `packages/pi-server` checks because `@earendil-works/pi-coding-agent/antigravity` resolves to `./dist/antigravity.js`).
- Centralize Antigravity tool exclusions in `ANTIGRAVITY_SHADOWED_TOOLS` (`todo`, `ask_user_question`) plus `isAntigravityExcludedTool()` with `antigravity.excludeTools` (`*` wildcard denylist): enforce across MCP exposure, `executeAntigravityTool()`, `ExtensionRunner` `getCallableTools(toolCallId)` / nested calls (`codemode`), and `getAntigravityPromptExtension()`'s rebuilt `<codemode>` section without mutating Pi's own `options.sections`. Pass explicit `syncTodo` (inside `AntigravityStaticConfig` in `PI_SERVER_MODE`) so synthetic `agy-plan-*` `todo` results sync to `rpiv-todo` even under `codemode.mode = "only"`; hide those synthetic plan-sync cards in TUI (`isSyntheticAntigravityPlanToolCall()`), suppress `rpiv-todos` while `AntigravityPlanWidget` is active under `google-antigravity`, and clear `_antigravityPlan` / `_antigravitySubagents` when switching away from `google-antigravity` so `rpiv-todos` takes over seamlessly.
- Apply Anthropic OAuth subscription shaping in pi-server's shared raw/simple provider dispatch after client payload callbacks. Derive the billing block's Claude Code version from the final native User-Agent; preserve client-owned credentials, custom prompt sections, tool definitions, signed assistant content, and mid-conversation effort updates. Chat, compaction, and cache warming must use the same shaping path.
- Preserve model type and exact client model availability, including identical provider/id pairs across chat, image, and classifier operations. Ordinary model accessors reuse the initialized client catalog; explicit refresh updates it and preserves native account discovery.
- Successful login/logout must supersede pending provider model refreshes so an old credential's catalog cannot publish afterward. Availability still includes models authenticated by client environment or configuration; logout feedback must identify the remaining client source.
- Intersect configured model scopes with current availability for model selection, autocomplete, and cycling, using current model metadata. Keep unavailable configured IDs in `/models` so users can remove them from their scope.
- Client model initialization and listing read the Devin account snapshot with `GET /api/accounts`. Interactive model selection refreshes it with `POST /api/accounts/refresh` and reports the returned error. Pass caller cancellation through both requests. Configured providers read public catalogs from `/api/model-catalog/providers/:provider` on the server's freshness interval. OpenRouter's credential-specific personalization remains client-local and outside the shared public cache.
- An explicit terminal SSE error is a completed failure, not a disconnected stream. Preserve its error and skip run recovery; recover only streams that ended without a terminal result.
- Log actual provider failures once at the PiServer execution boundary with session ID, run ID, model, phase, and available structured error fields. Keep request bodies, headers, credentials, and free-form upstream error text out of failure logs. Preserve the original error response for the requesting client.
- Provider lifecycle callbacks must execute in the client and return their result before the server continues the provider request. Route oversized callback replies through `ChunkRequest`; callback errors and cancellation must reject pending callbacks rather than recover a successful result. Reject unsupported executable transport options explicitly.
- Omit SDK-internal provider callbacks from remote requests only by their exact function identity and absence of the corresponding extension handler. Preserve explicit caller callbacks and registered handlers; ordinary requests must not round-trip unused payloads or native stream events.
- Assert unused callback elision at the proxy HTTP boundary. PiServer can observe provider response status locally for failure diagnostics without sending a callback to the client.
- Manage cache warming in the shared SDK session-request path for local and remote transport. Replays retain the original prefix, route, session ID, and cache options; real and warm requests must share resolved auth base URL, environment, and model/auth/caller header precedence. Only usage entries are persisted, and session cancellation must also abort warming. Pi's own one-off requests (session naming, summaries, bug reports) reuse the session ID for provider cache affinity, so the session ID does not identify a conversation turn: AgentSession sends them through `_streamOneOff`, which marks the options with the `oneOffRequest` symbol, and they must never start, replace, or stop warming. Keep `agent.streamFunction` the single entry point, because tests and SDK users replace it to intercept summaries.
- Remote warming must use the authenticated stream's server-resolved cache-retention enum, including run recovery/replay. Client process defaults cannot represent server defaults. Resolve authentication once, report only the non-sensitive enum, and use it for both the provider call and its warm replay.
- Preserve JSON-safe `ClientIdentity` options through chat, compaction, image, classifier, and deferred pi-server requests. Keep process-local telemetry spans and executable callbacks out of serialized request options.
- When adapting the compatibility stream registry through Models, preserve its exact registered API identity. A matching builtin provider owns auth resolution and dispatch; registered overrides and custom providers retain their configured API path. Do not resolve builtin auth twice or reduce it to API-key lookup, which drops bearer and federation credentials.
- Before automatic compaction synchronizes the tree or captures its revision, cancel warming and await remote cancellation acknowledgement. An inactive status can still have an in-flight stale-prefix request. Unconfirmed cleanup must enter the existing terminal cancellation state, preserving queued intent until an explicit abort retry.
- Queue selection is provisional until `message_end` commits the message. Restore uncommitted selections to their original steering/follow-up queues after preparation failure, before settlement observes pending intent; preserve source order and invalidate selections when that queue is explicitly cleared.
- Track queued image normalization by its shared content array: provisional queue messages carry lease metadata in a shallow copy. Normalize that array in place so a restored queue selection retains the same resized images and hints.
- Estimate one-hour cache misses with the native API's retention and compatibility contract plus `Usage.cacheWrite1h`. A model's `promptCache` lifetime is a conservative scheduling hint, not a billing tier.
- Test request limits with a real HTTP proxy that counts raw UTF-8 bytes and rejects bodies above 65,536 bytes. Cover Unicode payloads and chunk envelopes; successful provider fixtures without a byte-rejecting transport do not establish this limit.
- PiServer image requests with OpenRouter's `openrouter-images` API identify `/images` explicitly. Pi 1.7 used the same API name for chat completions and sends no endpoint field.
- Image/classifier operation endpoints need heartbeat streaming, completed-run recovery, and cancellation acknowledgment after provider cleanup. Register every new POST target in the chunk transport allowlist.
- A session's own `/api/stream` requests send the exact projected `context.messages` as a `context` delta against PiServer's per-session context store (`context-store.ts`): messages keyed by the hash of their exact JSON plus a prefix hash chain. Send the longest acknowledged prefix as `base`, then each message or the hash of a stored one. Server-side tree projection cannot replace this: extension `context` hooks and client transforms only run on the client. On `CONTEXT_NOT_FOUND`, upload the whole context once. Only the agent loop's conversation turns use `store: "record"`; cache warm replays and Pi's one-off requests under the session ID use `store: "read"`, which references stored messages and records neither new messages nor the reply. Requests under other session IDs stay inline `contextOverlay`, skip `/api/session/init`, and send `ephemeral: true`; so do requests without a session ID and every image/classifier/deferred-cancel operation (pi-client gives each its own random ID). PiServer keeps no session, persisted file, or viewer thread for an `ephemeral` request, so one-off requests persist nothing. Do not synchronize the durable session tree before or after provider calls; full tree synchronization is reserved for operations that require tree state, such as server-side compaction.
- PiServer stores each successful reply with the `thinkingLevel` the agent loop records on its copy; the client marks the same hash known on `done`. A projection that differs is uploaded on the next turn, so the hash inputs, not the server, decide reuse.
- Default to incremental sync. Client-to-`pi-server` requests should send only the new messages or other minimal deltas needed for the current operation.
- If the server has messages the client does not have, the server may send those messages or the full server history back to the client. Client receive size is not constrained by the proxy POST-body limit.
- When `pi-server` converts provider events to proxy SSE, preserve the complete `toolCall` on `toolcall_end`; the client reconstructs the assistant event and durable tool metadata from that payload.
- Send the authoritative assistant `message` on every successful proxy `done` event, just as completed-run replay does. Consumers must preserve final-only content, redacted thinking, signatures, and message-level provider metadata instead of saving a partial reconstruction.
- Preserve `disableContinuation` through remote stream options. Anthropic thread continuations retain their wire contract without top-level system or tools; cache warming must leave the real response's thread state intact. Delete provider session resources only after server session cancellation settles.
- If client and server history diverge, server history is authoritative. Reconcile the client to the server history and refresh the UI/session state instead of uploading the divergent client history.
- When `pi-server` reports an existing `treeHash` and `entryCount`, treat that as the server-known prefix. If the local tree extends that prefix, append only the new tail entries; do not full-sync just because in-memory entry-id tracking was reset by resume/import/process restart.
- When `pi-server` reports the same full tree hash but a different `leafId`, switch the leaf with `/api/session/tree/switch`; do not resend entries.
- If `pi-server` reports a non-empty tree that is not a prefix of the local tree, fetch `/api/session/:id/history` and refresh the local tree from that snapshot. Compaction continues with the authoritative snapshot and recomputes branch-specific cut points; other sync callers stop the current operation. Do not overwrite the server with a client full-tree sync.
- If `/api/session/tree/append` or `/api/session/tree/switch` returns a recoverable divergence for a non-empty server tree, reconcile from `/api/session/:id/history`; do not treat it as permission to replace the server tree.
- If a client-to-server full-history upload is truly unavoidable, it must go through `ChunkRequest`. Never add a direct full-history POST path that can bypass the configured request-size limit.
- Keep request-size handling transport-local: normal callers should use the pi-server request abstraction and should not manually split or stringify large bodies at feature call sites.
- Chunk envelopes must include `requestId`, `chunkIndex`, `totalChunks`, and a `sha256` of the encoded chunk string. Identical duplicate chunks are acknowledgement-only no-ops; checksum mismatches or divergent duplicate indexes fail in `request-chunks`.
- Chunk upload may run with bounded parallelism, but chunk ack bodies must echo `requestId`, `chunkIndex`, and `totalChunks`; otherwise the client treats the response as the final target response.
- Keep the legacy Base64 request-chunk pending budget at 1 GiB. It counts encoded chunk strings, so the previous 64 MiB budget rejected session-tree append bodies above roughly 48 MiB of raw JSON before the target request could run.
- Keep request-chunk pending state bounded with TTL/byte cleanup and keep a short completed-request tombstone so retrying the completing chunk can return the original target body.
- Expire request-chunk caches without new traffic, budget completed bodies separately, and retain only per-chunk checksums alongside completed JSON bodies. Clear the expiry timer when both caches are empty.
- Release client pi-server synchronization tracking through session resource cleanup and temporary-request `finally` blocks. Keep unconfirmed cancellation records available for explicit retries.
- Static context hashes must be real fixed-size digests over canonical `{systemPrompt, tools:[name,description,parameters]}` data, never the raw prompt/tools string.
- Transient provider context such as extension overlays must travel as `ephemeralMessages`/`contextOverlay` on `/api/stream`; it must not be converted into durable pending tree entries or trigger full-tree sync.
- Do not export Node-only pi-server protocol helpers from the browser-safe `@earendil-works/pi-agent-core` root entrypoint; keep them in Node-only package modules unless a browser-safe implementation exists.
- Keep provider request timeout inside serialized pi-server stream/compact options; `ChunkRequest` should only use the caller abort signal so chunk upload time does not consume LLM API timeout.
- The compaction request's model adapter must forward `timeoutMs` into its provider stream options; serializing it on the HTTP body alone does not make the summarizer's SDK enforce the timeout.
- Keep server update-command install-shape handling in its updater wrapper: git checkouts run `git pull` / `npm install`; npm global installs run `npm install -g --ignore-scripts --legacy-peer-deps @averyyy/pi-client@latest @averyyy/pi-server@latest`.
- `pi-client update` must not reinstall a source checkout into the active global path: update the published global packages, leave active sessions running, and require `/reload` to restart a session on the new runtime.
- Runtime reload handoff must preserve the current session leaf explicitly along with the full durable tree. Report failed handoff or updated-runtime lookup without silently launching the old runtime.
- Keep update generations shared across active clients and compare each launcher's loaded generation. Preserve reusable startup options across runtime reload; do not replay consumed prompts or replace the session's current model/thinking selection with old CLI values.
- Session model and thinking metadata remain authoritative before the first prompt. Resolve that selection before scope defaults and bind runtime API keys to its exact provider before SDK model restoration. Provider-only credential commands need no model catalog initialization.
- Route `pi-client send <path>` through `ChunkRequest` to `/api/receive`; pi-server saves the basename under `PI_SERVER_UPLOAD_DIR` (default `~/.pi/upload_files`) and must reject path traversal and existing destinations.
- Keep machine-specific pi-server public-access runbooks, credentials, Windows service paths, and tunnel details in the exact ignored file `docs/pi-server-public-access.local.md`; never copy those values into tracked documentation or external messages.

## pi-client / pi-server Compact and Resilience

- Resolve `compaction.model` by exact `provider/modelId` from the client catalog for local and pi-server summary requests. Keep trigger and retention settings tied to the session model. `none` uses the session model, and an unavailable explicit selection fails with its model ID.
- Antigravity's ACP catalog uses `contextWindow: 0` for an unknown limit, keeping threshold auto-compaction disabled by default. An explicit `modelOverrides.contextWindow > 0` enables footer `(auto)` display and drives threshold auto-compaction from live ACP `usage_update.used` (with a post-compact floor and `antigravity_compaction` boundary check to prevent re-trigger loops), calling `_runAntigravityCompact()` on the active/resumable `agy` session (and also compacting Pi's transcript when a non-`agy` `compaction.model` is configured, while skipping `_runAntigravityCompact()` if native mid-turn `_antigravityCompacted` already ran). Pi never summarizes with agy itself: summaries need a `compaction.model` other than `none`.
- `compaction_start` and compaction retry events carry `model` only when `compaction.model` selects the summary model; the TUI indicator shows it as `(model)`. agy's own compaction events carry none, because Pi's compaction model does not run.
- agy compacts its own context. Show its ACP `compaction_update`/`compaction_summary_chunk` as Pi compaction events, and after that turn compact Pi's transcript with `compaction.model` for later model switches; skip when it is `none`.
- Manual `/compact [instructions]` on an Antigravity session actively sends `/compact` (or `/compact <instructions>`) over ACP to the live `agy` session or temporarily resumes `this.saved` via `session/resume`/`session/load` (`POST /api/antigravity/compact` in `PI_SERVER_MODE`) while keeping `conversation.reply`/`saved` intact, never calling `session/new` (empty `agy` sessions treat `/compact` as ordinary chat), and never altering non-Antigravity compaction paths.
- Mid-turn steering on `agy` injects a concurrent `session/prompt` (`steer()` / `POST /api/antigravity/steer`): `agy` immediately ends the in-flight prompt while finishing active tool calls, skips remaining planned tool calls, and streams the steered turn, which Turn 2 adopts via `pendingSteer` after buffering inter-turn updates and parking callbacks. `Agent.continue()` treats trailing `toolResult` messages after a non-`toolUse` assistant reply like an assistant tail so queued steering/follow-up messages run after aborted/errored or completed tool-using `agy` turns.
- When provider usage includes cache counts, compute `totalTokens` from input, output, cacheRead, and cacheWrite so footer context usage and threshold compaction account for cached prompts.
- Devin's live Token Usage metric reports cache hits as `cached_input_tokens`, separate from uncached `input_tokens`. Preserve per-metric reports across frames, treat an omitted numeric scalar in a present protobuf metric as zero, and verify repeated SWE-2 prompts against wire usage before claiming a usage fix.
- Preserve providers' native `refreshModels` implementations instead of wrapping them with the static pi.dev catalog overlay. Devin's account catalog is not published by pi.dev. Keep Node bundle entries and Bun static registration in sync with new Node-only provider/OAuth loaders; source-only smoke tests do not prove packaged loaders resolve.

- Validate the server-known tree prefix by content before incremental append; cached entry IDs alone cannot detect changed entries. Compact response patches must use the reconciled tree as their base. Record completed compact results before response delivery and recover the same run after an interrupted SSE response; an active compaction leaf returns its persisted result without another summarizer call.

- Keep the pi-client/pi-server `firstKeptEntryId` session-tree adapter explicit through `buildLegacySessionContext()`, `prepareLegacyCompaction()`, and `compactLegacy()`; do not pass that durable wire format into Harness v2 APIs that require `seq` and embedded `retainedTail` entries.
- Treat the session tree as durable full history. Compaction is branch-local: add a compaction entry on the active branch and let `buildSessionContext()` derive the compacted active context. Never physically prune sibling branches or old entries during sync.
- Server-side compaction is authoritative. `pi-server` should append the compaction entry, persist it, and return the updated tree snapshot; `pi-client` should replace its local tree from that snapshot instead of locally appending a compaction and syncing it back.
- Clear manual compaction state before emitting `compaction_end` for local and pi-server results; interactive listeners immediately submit queued input from that event.
- Capture compaction's session identity, revision, tree hash, leaf, and entry count before awaiting the summarizer. Reject a stale result before writing if the session changed or was deleted; never attach an old branch summary to a newly selected branch.
- Prefer delta responses for server-side compact/history when the client supplies a matching base tree hash or entry offset; keep full history/tree responses as the mismatch fallback.
- `pi-server` stream requests should include a `runId`; the server journals only the final assistant message so a client can recover or replay a completed run after a stream disconnect without retaining all deltas. Poll the same run only after an event-stream has been established. HTTP/proxy failures (502/503/504/524) and fetch failures before the stream starts stay `provider_stream` so session auto-retry can run; do not poll `/runs/` in that case, because a down proxy would reclassify the original retryable error as `history_reconcile`. Classify recovery transport failures for interrupted streams outside `provider_stream`. Clear a session's run journals when deleting that session.
- Structure pi-server failures with phase metadata (`session_init`, `tree_sync`, `provider_stream`, `history_reconcile`) and a `retryable` flag. Session auto-retry may re-run the whole stream path for `provider_stream` errors and transient session_init/tree_sync outages, except usage/quota/balance. Do not auto-retry `history_reconcile` recovery-transport failures or history-divergence stops, which can hide an in-flight server run or overwrite local state.
- Session persistence should use append-only WAL records for append/switch/static-context mutations and periodic snapshots; avoid rewriting the full JSON session on every mutation.
- Real static-context changes must increment the same monotonic session revision as tree mutations; identical context updates are no-ops. Keep recovery's old-revision WAL rejection intact.
- WAL recovery may discard and truncate only a final JSON-syntax-torn record. Complete invalid records, including newer records that overlap snapshot entries, must reject that session. Ignore records whose revision is already included in the snapshot so a crash after snapshot rename but before WAL deletion cannot roll state backward.
- Cache rolling tree hashes/prefix hashes in server session state. Append should update the hash from new entries, and leaf switches must not recompute the tree hash.
- Reconstruct long parent chains with append plus one reverse, not repeated array prepends. Retain branch order and cycle detection, and compare raw benchmark samples before keeping performance changes.
- Compact summarization must handle histories larger than the active summarizer model window by chunking summary input and recursively splitting only context-overflow chunks, including a single oversized serialized message/tool result; if one chunk still overflows, surface the provider error instead of hiding it.
- Summary requests use the model's output limit; reserve that limit when planning input chunks. `compaction.reserveTokens` controls the compaction threshold rather than imposing an output cap on exact-prefix, chunked, branch, or turn-prefix summaries.
- A cache-preserving compaction request must use the authoritative provider-message prefix ending at the current cut point; repeat compaction includes the existing summary and its retained tail, while the new retained suffix stays out of the summary request. Keep system/tools, model route, session ID, and cache options identical, record why the prefix path was skipped or overflowed, and enter the existing chunker only after explicit provider context overflow. Rebuild cache prefixes from the session projection instead of persisting duplicate prefixes in structural WAL state.
- Server-side compaction over Cloudflare must use a streaming response with heartbeat bytes; a plain long JSON response can hit Cloudflare 524 before compaction finishes.
- Intra-turn tool-loop compaction must run before the next provider request from `prepareNextTurn`. When compacting a huge latest tool result, insert a hidden keep marker and force compaction to that marker so the next request carries the compaction summary plus marker, not the oversized tool-result tail.
- When upstream canonical session projection is merged into the fork, keep forced pre-request compaction tri-state: no trigger, successful compaction, or cancelled/failed compaction. A forced attempt must not silently fall through to a second regular compaction, and projected token checks must leave unsent boundary input intact.
- Trigger intra-turn compaction only from the projected total context threshold. `keepRecentTokens` controls the retained tail after compaction; a large tool result must not use it as an independent trigger.
- Compaction summaries must preserve operational state: modified files, read files, open failures, last command and exit, last failing assertion/error, and pending TODO.
- Tree/branch summaries are part of the same compaction family: use the shared chunked summarizer instead of pre-dropping old branch messages or sending a single oversized summary request.
- When merging upstream summarization safeguards into the fork's chunked path, carry tool-call/length-stop validation and routing session IDs through every chunk while preserving context-overflow recursion.
- Auto-compaction cancellation and failure paths must notify `session_compact_failed`; cancellation errors are terminal and must not enter provider retry.
- In fetch SSE adapters, observe the cancellation promise when the abort listener starts it and release the reader lock even if cancellation rejects. Fetch can error the body before the listener runs, so `reader.cancel()` can reject with the same timeout already reported by the request.
- Before overflow retry after a terminal assistant message (`error`, `aborted`, or `length`), detach that terminal assistant from the active branch/context while preserving it in full history. Retrying from an assistant leaf will fail or resend the bad context.
- Do not clear pi-server sync tracking for normal retry. Keep the known server tree state so retry can append the detached terminal assistant entry and then append the successful assistant instead of full-syncing the tree again.
- Session tree append must be idempotent for identical duplicate entries from retries. Identical duplicates are no-ops; divergent duplicate ids should still throw.
- Do not mark pi-server sync as successful until the response is valid JSON. For proxy/network failures, report status, content-type, and a short body excerpt; stream responses must be `text/event-stream`.
- If post-stream pi-server tree sync fails after a successful assistant response, do not auto-retry the LLM or call `agent.continue()` from that assistant leaf; detach the sync-error assistant from the active branch and let the next pi-server sync recover.
- Keep Windows persistence recovery narrow: retry `rename` on Windows `EPERM`, but do not delete the target session file as a fallback.
- Await `flushStdout()` after interactive terminal cleanup and any resume hint. Keep the reload handoff exit code and omit the hint on that path.
- To reproduce pi-server flows locally, use `packages/coding-agent/src/pi-client-cli.ts`, not `pi-test.sh`; `pi-test.sh` runs the plain CLI and does not set `PI_SERVER_MODE`.
- When `PI_SERVER_MODE` is set, the pi-client CLI adapter automatically installs a process-local PATH shim that redirects `pi` subprocess invocations to `pi-client`, and rewrites displayed command strings to show `pi-client` instead of `pi` for consistency.
## pi-client Web UI

- Keep viewer persistence off the provider request path. Serialize asynchronous writes per thread, expose only committed content indexes to readers, order deletion after pending writes, and drain writes during shutdown.
- Expire viewer login cookies while idle and release their timer on authentication shutdown. Coalesce pending render updates into the latest thread snapshot, latest history replacement, and its ordered committed messages so paused animation frames do not retain intermediate live snapshots.
- Runtimes that execute tools mid-reply (`executedToolResults`, such as Antigravity) finish a tool row before its call reaches the streaming reply. Interactive mode must not recreate rows for calls that finished during the streaming message.
- Measure proxy response headers separately from the first non-empty text, thinking, or tool-call delta. Provider payload-to-response time includes network, queueing, retries, and prefill; it is not a direct measurement of model prefill.
- Keep committed tool-result bodies out of viewer snapshots and append events; load them by exact thread, round, and message IDs when expanded. Parse large SSE frames incrementally without rescanning or flattening the accumulated frame on each network chunk.
- Link tintinweb subagents through their exact manager record session IDs and lifecycle events. Keep active/completed task state separate from conversation working state; an idle conversation does not establish task completion. The extension's public lifecycle excludes nested and workflow-owned agents.
- Exclude linked subagent sessions from the viewer's project conversation pages, counts, and running list. Index persisted relationships before building the catalog, update it when relationships change, and keep child history accessible through the parent. Project deletion still includes hidden sessions in that project.
- Keep the pi-server root viewer separate from Tau and provider/tree synchronization. Its browser cookie authorizes viewer reads and same-origin server-session deletion only; explicit incorrect API credentials and viewer logins share the persistent lockout budget.
- Read archived remote projects from the server's recovered snapshot and WAL state, including the effective system message's `sections.cwd` and Pi's standard working-directory fields. Do not resolve remote paths on the server or require an observer to display saved sessions. Notify the viewer after successful persistence; projection failures are diagnostics and must not change the session request result.
- Keep the viewer catalog in an incrementally updated project index; project pagination must not enumerate all sessions. Load visible expanded folders on demand, reuse their pages until the project revision changes, and avoid duplicate requests when the initial catalog stream connects.
- Keep viewer `lastActiveAt` server-owned and separate from storage `updatedAt`: record the server clock at actual provider/compaction execution boundaries, independent of observer connections or client timestamps. Saved history supplies archived activity until the first server record. Reconnects, metadata changes, existing-history synchronization, and completed-result replay do not advance activity; ordinary streaming deltas do not invalidate the catalog or write its index. Activity persistence must not change session-tree revisions or recreate deleted sessions.
- Give viewer static assets a build-versioned URL with immutable caching, preserving that identity across process restarts. Keep HTML and authenticated data uncached; package the asset version manifest with the bundle. Forced revalidation must accept proxy weak ETags.
- Display the viewer's server version from the runtime package manifest through uncached HTML. The scoped publisher rewrites package versions after building assets, so a bundled package.json version does not identify the installed release.
- Start the selected viewer thread's event stream alongside the project catalog and use its initial snapshot directly. Authentication failures must cancel both paths, and a late catalog success must not restore an expired login or erase a thread error.
- Read `session.persistenceChange` before saving, because persistence clears it. Refresh archived viewer history only after a real persisted change; observer append, replacement, and live notifications remain independent.
- Publish viewer history after persistence through `message_committed`; `entry_appended` also drives TUI rendering for boundary messages. TUI working indicators and observer running/idle reports share `AgentSession.isWorking` and `working_state_changed`, including preparation, tools, compaction, branch summaries, asynchronous settlement, and cancellation acknowledgement. Keep internal `isIdle`/`waitForIdle` cleanup semantics separate so cancellation cannot await itself.
- Await the observer's bounded final drain in runtime teardown before synchronous session disposal. Print-mode completion must persist the final assistant message; observer delivery failures remain diagnostics and do not change the prompt result.
- Publish observer updates only through event-triggered POSTs, with a client-generated `observerId` and increasing `sequence`. A `replace` establishes the publisher; `create` permits initial thread creation until the first acknowledgement. Published observers cannot recreate missing threads. An explicit `409 snapshotRequired` requests one immediate full snapshot. Delivery failures retain pending state for the next event or final drain, without observer connections, heartbeats, or timed retries. Persist explicit idle reports; restore unfinished running reports as unknown after a server restart.
- Invalidate pending older-history requests when a viewer branch snapshot replaces their pagination base. Check observer deletion at HTTP acceptance and queued storage execution using the existing request version; return HTTP 410 so delayed updates cannot restore deleted history.
- Delete viewer sessions through the server's shared cancellation and persistence path. Mark every project target before awaiting cancellation, and retain each request's acceptance version through chunk assembly so requests accepted before deletion cannot restore deleted state.
- Keep deletion checkpoints owned by in-flight requests and pending/completed chunk records; the server runtime retains only the current tail. Do not retain deleted session IDs in a permanent map or set.
- Load older viewer rounds only on upward user navigation. Preserve an existing round's DOM position when prepending history so concurrent streaming at the bottom does not move the reader; branch replacements invalidate the pagination base and scroll anchor together.
- Keep viewer round processes collapsed by default while running. Summarize them with the latest assistant text, keep thinking and tool details behind disclosure controls, and animate the summary only while the round is running.
- In the standalone `packages/pi-webui` inspector, capture each send's session ID and history before the first await, and carry that target through append, stream, and finalization. Only render for the matching viewed session; loading guards must cover keyboard sends as well as buttons.
- `pi-client web` is the remote-backend Tau entrypoint. It should launch the forked coding-agent CLI with `PI_SERVER_MODE=true`, `PI_SERVER_URL`, and `TAU_MIRROR_PORT=1838`; Tau remains the browser mirror, not the backend selector.
- Local `pi` and remote `pi-client` may share the same `~/.pi/agent` Tau install. The backend is whichever process loads Tau: `pi` for local provider calls, `pi-client web` for pi-client-to-pi-server transport.
- Do not revive `@jmfederico/pi-web` or `packages/pi-webui` for `pi-client web` unless the user explicitly asks; `packages/pi-webui` is a pi-server inspector/proxy, not the client GUI.
- Keep `pi-client web` as a thin wrapper over the normal pi-client interactive runtime. Do not maintain wrapper-only web routes, project stores, global `AGENTS.md` editors, or Pi Web plugins in this package.
- `pi-client web` depends on the standalone `@averyyy/pi-tau-codex` Pi extension. The wrapper should check shared Pi agent settings and print a `请安装` install command when the extension is missing, rather than bundling the web UI or adding a pi-client runtime dependency.
- If `pi-client web` is interactive and the Tau Codex extension is missing, prompt `y/N` and install it via `pi-client install npm:@averyyy/pi-tau-codex`; non-TTY should only print the install command and exit.
- Bind Tau to localhost by default for `pi-client web` (`TAU_HOST=127.0.0.1`); users can set `TAU_HOST=0.0.0.0` when they intentionally want LAN/mobile access.
- Session resume hints must use `pi-client` when `PI_SERVER_MODE=true`; keep `pi` for local coding-agent sessions.
- When publishing the standalone client package, publish `packages/pi-client` as `@averyyy/pi-client` and keep its runtime dependencies as registry versions, not workspace `file:` links.
- `@jmfederico/pi-web` peers use stable upstream semver ranges, so `@averyyy/*@0.80.3-piclient.N` aliases can trigger non-fatal npm peer override warnings when upstream Pi is already installed globally. For documented/manual fork installs and npm-global updater paths, use `--legacy-peer-deps`; do not install upstream stable peers to silence the warning.

## Averyyy npm Publishing

- Publish the scoped fork packages with `npm run publish:averyyy -- --version 0.80.3-piclient.N`. The version must use npm prerelease format: upstream Pi version plus `-piclient.N`, not four numeric segments.
- Dry-run locally with `npm run publish:averyyy:dry -- --version 0.80.3-piclient.N`. Use `--skip-build` only when existing `dist` output was already built for the same source.
- The script publishes `@averyyy/pi-ai`, `@averyyy/pi-tui`, `@averyyy/pi-agent-core`, `@averyyy/pi-coding-agent`, `@averyyy/pi-client`, and `@averyyy/pi-server` from temporary package directories. It rewrites internal runtime dependencies to exact `npm:@averyyy/...@version` aliases and does not mutate workspace package versions.
- Package tests should enforce the exact scoped registry-alias contract and matching fork versions, not hardcode a historical alias version that goes stale when dependencies change.
- Keep `scripts/publish-averyyy-npm.mjs` build workspaces topologically complete when upstream packages add local runtime dependencies; its self-test must reject a missing or late-built local dependency before publishing starts.
- The temporary package metadata must set `repository.url` to `https://github.com/Averyyy/pi-client`; npm provenance rejects packages whose repository points at upstream `earendil-works/pi`.
- Remote publishing is handled by `.github/workflows/publish-averyyy-npm.yml`. Creating or editing a draft release does not trigger GitHub Actions; publish the draft release, or run the workflow manually with `workflow_dispatch`.
- Exclude `v*-piclient.*` tags from the upstream binary/unscoped npm workflow. Fork versions are applied by the six-package scoped publisher, while the upstream source-archive gate requires the unchanged workspace version.
- Nix builds the unchanged coding-agent source version. Its smoke gate must verify the runtime against that manifest and, for `vX.Y.Z-piclient.N` tags, verify the tag's base version too; do not apply the npm-only suffix to the Nix runtime expectation.
- Nix install checks must follow the runtime install lock. Keep build-only dependencies such as esbuild out of installed-runtime assertions when upstream removes their runtime consumers.
- After workspace dependency updates, verify lock resolution with an empty npm cache in offline mode. Stale nested versions can shadow the root pin and make Nix request registry metadata even when online `npm ci` succeeds. Check registry-alias dependency overrides with a clean install and `npm ls`; refreshing metadata alone may retain the old nested resolution.
- Every runtime install-lock package without registry integrity needs a matching local Nix tarball and source override, including fork-retained workspace dependencies such as chord.
- Scheduled Averyyy publishing lives in `.github/workflows/publish-averyyy-npm.yml`. Daily runs must derive the release prefix from the current upstream package version, increment the highest existing `v<base>-piclient.N` tag, and create the GitHub release only after npm publish succeeds so the next run can reliably skip when there are no commits since the latest release.
- Build `packages/schema` before pi-ai and pi-agent-core in the scoped publisher; runtime dependencies use the matching published `@earendil-works/pi-schema` release.
- Summary authentication follows its request route: runtime-owned stream functions resolve their own authentication; server-side compaction receives resolved client authentication.
- The remote workflow uses npm trusted publishing through environment `npm-publish` with `--provenance`. Configure each package, not just `@averyyy/pi-client`, for that trusted publisher:
  `npx --yes npm@11 trust github @averyyy/<package> --file publish-averyyy-npm.yml --repo Averyyy/pi-client --env npm-publish --allow-publish`.
- Before relying on remote publishing, verify every package in the script has trusted publishing configured. A release-triggered publish can fail with `404 Not Found ... or you do not have permission` when the package lacks the trusted publisher. For a new package such as `@averyyy/pi-tui`, `npm trust github ... --allow-publish` can grant the workflow `createPackage` permission before the first publish.

## Reviews

- When reviewers (subagents or other sessions) report while others are still reviewing, do not summarize or relay their findings piecemeal. Wait until every report is in, then give one report that covers all of them.

## Commands

- Runtime commands that exit before a prompt must dispose the session and observer; on Windows, set the exit code and return so Node drains asynchronous handle cleanup.
- Help/version and invalid built-in CLI options must exit before model services contact the server. Help must still load trusted extension resources so their registered flags remain visible.
- On Windows with Node 26, `spawnSync("npm.cmd", ...)` can fail with `EINVAL`; release scripts that spawn npm must invoke npm's CLI through `process.execPath` instead.
- Pass tar archive basenames with their directory as `cwd`; GNU tar treats Windows drive-letter archive paths as remote hosts. Wait for an aborted child process's `close` before deleting its working directory.
- Windows PowerShell service loops must redirect native stdout and stderr through `cmd.exe` so stderr remains in the log and does not terminate the loop under `$ErrorActionPreference = 'Stop'`.
- After code changes (not docs): `npm run check` (full output, no tail). Fix all errors, warnings, and infos before committing. Does not run tests.
- When merging upstream changes into forked interactive-mode handlers, rerun the compaction/status tests and preserve turn-start cleanup plus redraw behavior; merge conflict resolution can silently drop those fork-specific UI transitions.

- `apps/p2` is outside the root check and the root tests. After p2 changes also run `cd apps/p2 && npm run check`; p2's suite is `cd apps/p2 && npm test` (TUI tests need Node 26, browser tests need `CHROMIUM_BIN`).
- A source checkout has no pi-env daemon binary: build it with `npm --prefix packages/env run build:daemon` (Cargo) before running p2 or its file completion tests, and again after changes to `packages/env/daemon`. Without it local sessions have no `@` file completion.
- Run `npm run build` whenever something needs built output (`dist/`): tests or benchmarks that import built packages, Durable's workerd suite. The full suites of Chord and Durable need it: Chord's tests that start Node processes or bundle with esbuild load workspace packages from `dist/` (the rest run from source by its vitest config), and Durable imports pi-ai's `utils/*`, which have no source export. Never use it to type check or lint: that is `npm run check`, the preferred check.
- Never run `npm test` unless requested by the user.
- Never run the full vitest suite directly: it includes e2e tests that activate when endpoint/auth env vars are present. For all non-e2e tests, run `./test.sh` from the repo root. It runs `packages/*` only. Otherwise run specific tests from the package root:
  - Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/specific.test.ts`
  - `packages/tui` (`node:test`): `node --test test/specific.test.ts`
- If you create or modify a test file, run it and iterate on test or implementation until it passes.
- For `packages/coding-agent/test/suite/`, use `test/suite/harness.ts` + the faux provider. No real provider APIs, keys, or paid tokens.
- Remote `ModelRuntime` tests must configure client providers and credentials explicitly. Assert that initialization and model listing do not request pi-server's `/api/models`; isolate inference with a pi-server transport fixture.
- Terminal provider-error fixtures must use a documented non-retryable error such as `insufficient_quota`; unknown error text is retryable. Script a faux reply for every queued input rather than allowing an exhausted response queue to enter the retry loop.
- Put issue-specific regressions under `packages/coding-agent/test/suite/regressions/` named `<issue-number>-<short-slug>.test.ts`.
- When coding-agent tests spawn source CLI entrypoints under Node 26, preload `src/experimental/source-resolver.ts` so workspace packages resolve through the repo TS path mappings. Pass the resolver through `pathToFileURL(...).href` on Windows because Node's ESM loader rejects raw drive-letter paths.
- Normalize vendored schema-suite fixture names to forward slashes before matching format tests and known-failure IDs.
- Test debounce logic with direct scheduler calls and fake timers; keep real `fs.watch` tests for watcher wiring only, because OS watcher delivery is flaky under the full suite.
- Settle scheduler work with `setImmediate`; dense faux streams use a fake clock while retaining chunk, commit, and memory assertions. Windows timer resolution makes repeated zero- or one-millisecond timers unsuitable for those tests.
- When a test stands in for another process holding a lock (for example `withRefreshLock`), await the moment the lock is taken before starting the contender. Lock acquisition is asynchronous file I/O, so under full-suite load the contender can otherwise win the lock.
- HTTP proxy tests that interrupt or delay inference SSE must match both the `/api/stream` target and its event-stream response, including chunk-envelope targets. Observer updates and intermediate chunk acknowledgements are JSON.
- Keep automatic session naming disabled in general faux-session harnesses; enable it only in tests that explicitly cover the extra first-turn provider request.
- When regression tests fix a GitHub issue, add a comment with the GitHub issue number next to the test.
- For ad-hoc scripts, `write` them to a temp file (e.g. `/tmp`), run, edit if needed, remove when done. Don't embed multi-line scripts in `bash` commands.
- After finishing workspace changes, commit and push only your own changes unless the user explicitly says not to.

## Dependency and Install Security

- The public pi.dev model-catalog compatibility gate targets `@earendil-works/pi-ai` releases. Fetch their tags from the upstream repository in isolation; fork tags or the working tree are not substitutes for released source.
- Preserve dependency major-version constraints during security updates. Sandbox runtime currently requires Zod 3; do not silence its advisory with a forced Zod 4 override.

- Treat npm dep and lockfile changes as reviewed code. Direct registry deps, including internal workspace deps, stay pinned to exact versions.
- When updating `undici`, you MUST read its changelog/release notes for the target version and evaluate whether any changes may affect functionality before applying the update.
- Hydrate/update locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Don't run lifecycle scripts unless the user asks.
- If dep metadata changes, refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts`.
- If `packages/coding-agent/install-lock/` needs regen, run `node scripts/generate-coding-agent-install-lock.mjs` (verify with `--check` or `npm run check`). New deps with lifecycle scripts require review and an explicit allowlist entry in that script; never add one silently.
- Pre-commit blocks lockfile commits unless `PI_ALLOW_LOCKFILE_CHANGE=1`. Don't bypass unless the user wants the lockfile change committed.

## Git

Multiple pi sessions may be running in this cwd at the same time, each modifying different files. Git operations that touch unstaged, staged, or untracked files outside your own changes will stomp on other sessions' work. Follow these rules:

Committing:

- Only commit files YOU changed in THIS session.
- Stage explicit paths (`git add <path1> <path2>`); never `git add -A` / `git add .`.
- Before committing, run `git status` and verify you are only staging your files.
- `packages/ai/src/models.generated.ts` may always be included alongside your files.
- Message format: `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <commit message> (optionally multiple lines)`. Message is informative and concise.

Never run (destroys other agents' work or bypasses checks):

- `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git add -A`, `git add .`, `git commit --no-verify`.

If rebase conflicts occur:

- Resolve conflicts only in files you modified.
- If a conflict is in a file you did not modify, abort and ask the user.
- Never force push.

## Issues and PRs

See `CONTRIBUTING.md` for the contributor gate (auto-close workflows, `lgtm`/`lgtmi`, quality bar).

When reviewing PRs:

- Do not run `gh pr checkout`, `git switch`, or otherwise move the worktree to the PR branch unless the user explicitly asks.
- Use `gh pr view`, `gh pr diff`, `gh api`, and local `git show`/`git diff` against fetched refs to inspect PR metadata, commits, and patches without changing branches.
- If you need PR file contents, fetch/read them into temporary files or use `git show <ref>:<path>` without switching branches.

When creating issues:

- Add `pkg:*` labels for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`); use all that apply.

When posting issue/PR comments:

- Write the comment to a temp file and post with `gh issue/pr comment --body-file` (never multi-line markdown via `--body`).
- Keep comments concise, technical, in the user's tone.
- End every AI-posted comment with the AI-generated disclaimer line specified by the originating prompt (e.g. `This comment is AI-generated by `/wr``).

When closing issues via commit:

- Include `fixes #<number>` or `closes #<number>` in the message so merging auto-closes the issue. For multiple issues, repeat the keyword per issue (`closes #1, closes #2`); a shared keyword (`closes #1, #2`) only closes the first.

## Writing p2 plugin code

Before writing or reviewing plugin code in `apps/p2` (server and worker facets, contracts, stores), read [apps/p2/docs/plugin-practices.md](apps/p2/docs/plugin-practices.md) in full and follow it.

## Working on p4

Work on p4 (`apps/p4`: its base, its plugins, its docs) starts by reading [apps/p4/docs/README.md](apps/p4/docs/README.md), then the reading path it gives for your role, in order, in full. Follow them.

## Building p2's web UI

For building or changing p2's web UI (`apps/p2`), load and follow [.pi/skills/p2-ui.md](.pi/skills/p2-ui.md).

## Testing pi Interactive Mode with tmux

For testing pi's interactive mode, load and follow [.pi/skills/interactive-testing.md](.pi/skills/interactive-testing.md).

## Changelog

Location: `packages/*/CHANGELOG.md` (one per package).

Sections under `## [Unreleased]`: `### Breaking Changes` (API changes requiring migration), `### Added`, `### Changed`, `### Fixed`, `### Removed`.

Rules:

- All new entries go under `## [Unreleased]`. Read the full section first and append to existing subsections; never duplicate them.
- Released version sections (e.g. `## [0.12.2]`) are immutable; never modify them.
- Do not create changelog entries when the work targets a branch other than `main`

Attribution:

- Internal (from issues): `Fixed foo bar ([#123](https://github.com/earendil-works/pi/issues/123))`
- External contributions: `Added feature X ([#456](https://github.com/earendil-works/pi/pull/456) by [@username](https://github.com/username))`

## Releasing

**Lockstep versioning**: all packages share one version; every release updates all together. `patch` = fixes + additions, `minor` = breaking changes. No major releases.

1. **Update CHANGELOGs**: maintain each package's `[Unreleased]` section as part of the normal release work. The release process moves those entries into the released version and creates the next `[Unreleased]` section; it must not require a separate interactive changelog prompt or user confirmation before publishing.

2. **Local smoke test**: build an unpublished release and smoke test from outside the repo (so it can't resolve workspace files):
   ```bash
   npm run release:local -- --out /tmp/pi-local-release --force
   cd /tmp

   # Node package install smoke tests
   /tmp/pi-local-release/node/pi --help
   /tmp/pi-local-release/node/pi --version
   /tmp/pi-local-release/node/pi --list-models
   /tmp/pi-local-release/node/pi -p "Say exactly: ok"
   /tmp/pi-local-release/node/pi

   # Bun binary smoke tests
   /tmp/pi-local-release/bun/pi --help
   /tmp/pi-local-release/bun/pi --version
   /tmp/pi-local-release/bun/pi --list-models
   /tmp/pi-local-release/bun/pi -p "Say exactly: ok"
   /tmp/pi-local-release/bun/pi
   ```
   Verify both Node and Bun startup, model/account listing, interactive startup, and at least one real prompt with the intended default provider. The bare commands `/tmp/pi-local-release/node/pi` and `/tmp/pi-local-release/bun/pi` start interactive mode; run each in tmux, submit a prompt, and wait for the model reply before considering the interactive smoke test passed. Failures are release blockers unless the user explicitly accepts the risk.

3. **Run the release script**:
   ```bash
   PI_ALLOW_LOCKFILE_CHANGE=1 npm_config_min_release_age=0 npm run release:patch    # fixes + additions
   PI_ALLOW_LOCKFILE_CHANGE=1 npm_config_min_release_age=0 npm run release:minor    # breaking changes
   ```
   Use `npm_config_min_release_age=0` only for the release command. The repo's normal npm age gate can otherwise block the release lockfile refresh when the current workspace package version was published recently. Review any lockfile or shrinkwrap diffs the release creates before push.

   The release script bumps all package versions, updates changelogs, regenerates release artifacts, runs `npm run check`, commits `Release vX.Y.Z`, tags `vX.Y.Z`, adds fresh `## [Unreleased]` changelog sections, commits `Add [Unreleased] section for next cycle`, then pushes `main` and the tag. Do not rerun the release script after a tag was pushed.

4. **CI verifies and announces the npm release**: pushing the `vX.Y.Z` tag triggers `.github/workflows/build-binaries.yml`. The `publish-npm` job uses npm trusted publishing through GitHub Actions OIDC with environment `npm-publish`; no local `npm publish`, `npm whoami`, OTP, or WebAuthn flow is required. After publishing, `announce-pi-dev-release` verifies every public workspace package resolves at the exact release version and that its npm tarball is available, then writes the verified release marker to R2. `pi.dev/api/latest-version` reads that marker; it must never announce a release from npm before this job succeeds.

5. **If CI publish or announcement fails**: inspect the failed job. The publish helper is idempotent and skips package versions already present on npm; the announcement job rechecks availability before updating the R2 marker. Rerun the failed job or workflow after fixing CI or transient npm issues. Do not rerun `npm run release:patch` or `npm run release:minor` for the same version.

For release preparation, publishing, verification, or recovery, load and follow [.pi/skills/release.md](.pi/skills/release.md).

For the Averyyy fork's combined release publication and local PiServerAtStartup update, use the personal skill `pi-client-release-deploy` and its `release-and-deploy.ps1` script. It performs the six-package tarball/integrity gate and preserves the existing service boundary; use `-ValidateOnly` for a no-mutation preflight.

## Upstream Sync

- This fork only consumes the upstream pi.dev model catalog. Keep generation, validation, and upstream release compatibility checks enabled, but gate the catalog publication job to `earendil-works/pi`; do not configure fork R2 credentials or change the runtime catalog default.
- Pin the fork's Nix catalog to the APIs in its merged upstream release. Automatic pin refresh from upstream main belongs to the upstream repository.
- Keep `packages/pi-client/package.json` `piClient.basePiVersion` and `basePiCommit` aligned with the merged formal release tag, and run the client wrapper's update tests.
- Compare released upstream changelog sections against the tag in the client manifest. Keep historical fork entries in the fork package changelogs.
- Remote CLI model selection combines pi-server's cached public pi.dev catalogs and client model configuration with the server-owned Devin and Antigravity CLI catalogs. Only configured providers request public catalogs.
- The retained experimental agent harness depends on `AssistantMessageFrame`, its encoder/reducer, and the pi-ai root export; keep that API and its tests with the harness.
- The Pico conversation bridge owns its mutable replicated publication state. Chord context, JSON, and delta APIs use their public subpaths; the bridge preserves synchronous hydration and per-commit delivery without depending on Chord host state cells.
- Bundled native account loaders share the existing Node OAuth split point; keep provider SDKs outside the worker's initial module graph and verify both lazy chunks and stored-credential loading.
- Provider telemetry requests accept the active span from `Context.telemetry`. Harness span factories derive native Chord `withTelemetry()` contexts; explicit root-parent values seed the outer span.
- Environment test jobs that load Chord sources must build `packages/telemetry` first; its runtime package exports resolve to `dist`, including when Chord and Durable use source exports.
- Builtin provider factories and the compatibility registry must use lazy API factories so model listing does not load provider SDKs. Runtime loaders need both a Node bundle entry and Bun static registration.
- When upstream adds a classifier API, register it in pi-server's `CLASSIFIER_APIS` as well as builtin provider dispatch. Cover a custom provider ID in remote tests so builtin dispatch cannot mask a missing API registration.
- When an upstream catalog removes a model/API combination, remove its provider dispatch and update affected integration tests to a currently generated catalog model; do not widen model-id types to preserve stale coverage.
- Provider API maps must cover the APIs in their regenerated catalogs; OpenCode Go includes Google Generative AI alongside Anthropic and OpenAI.
- Upstream model catalog values under `packages/ai/src/providers/data/` are intentionally ignored; after merging a release that updates generated model shards, run `npm run hydrate:model-data` and `npm --prefix packages/ai run check:model-data` before runtime tests.
- Cross-platform tests for platform-specific behavior must set the simulated platform explicitly when asserting the opposite platform, instead of relying on the host OS.
- Real Unix-domain socket integration tests must use an explicit non-Windows `runIf` guard, matching `packages/client`; keep option-validation and transport-neutral tests enabled on Windows.
- Keep home-shortened image fallback text in the documented `~/...` form on every platform; OSC 8 `file://` links must still target the original absolute path.
- Normalize both Windows and POSIX separators before comparing resource paths with the home directory; render matched paths in the documented `~/...` form and do not shorten sibling prefixes.
- Resolve positive resource paths and tilde glob/exact overrides with the same home resolver, including explicit `HOME` settings on Windows.
- On Windows with WSL or Git Bash, harness file names must split both path separators, and cwd tests should use a marker file instead of asserting shell `$PWD`, which may be translated to a POSIX path.
- If hydration removes a retired direct-OpenAI model used only by API-key-gated e2e tests, update those tests to an explicit current catalog model; do not restore a removed stale-model fallback.
- If hydration removes a catalog model used by provider unit tests, use a current catalog model for positive cases and an explicit compat fixture for negative behavior; do not let missing-model `undefined` accidentally satisfy the assertion.
- CI's `npm run build` regenerates model data from live models.dev on every run, so tests, defaults, and type checks can break with no fork commit. Check upstream `main` first: it usually already has the replacement model IDs, and porting that fix keeps the fork aligned. The pi.dev catalog (`nix/model-catalog.json`) is built from upstream's catalog code and can list different models than the fork's live generation; to reproduce CI locally without models.dev access, copy `dist/providers/data/` (including `.manifest.json`) from the latest published `@averyyy/pi-ai` tarball into `packages/ai/src/providers/data/`.
- After upstream merges, strict `tsgo --noEmit` may require explicit guards before reading optional results in upstream-added tests; use a clear error assertion rather than a non-null fallback.
- In local Pi sessions, Devin's known model definitions remain available before native account discovery. In pi-client sessions, expose the server's committed account catalog. PiServer updates it at startup, after successful login, on manual refresh, and every four hours. Failed discovery retains the committed catalog and reports the error. Logout clears server credentials and the account catalog after pending login and credential refresh cleanup.
- Upstream 0.86 moved provider calls to branded `TranscriptContext`; standalone coding-agent requests and fixtures must use `normalizeContext()` rather than adding the removed `systemPrompt` field to `AgentContext`.
- Provider adapters must resolve system instructions and tools from `TranscriptContext` with `getCurrentSystemPrompt()` and `getCurrentTools()`. Cover normalized public dispatch in protocol tests; calling an adapter with legacy top-level fields can hide dropped system messages and tool declarations.
- Cloud Code Assist Claude tool parameters use Google's Schema subset: traverse schema-valued properties, items, and anyOf without rewriting property names or literal default/example data. Encode string constants as singleton enums and collapse pure string enum unions to a single enum. Retain unrepresentable numeric bounds, pattern properties, and other constants as exact description constraints; preserve the original local JSON Schema.
- Cache-warming `UsageEntry` records are local metadata, not legacy pi-server tree entries. Before sending a legacy tree, omit them and reconnect parent and leaf IDs across omitted usage entries.
- When upstream removes an old eval harness or native dependency, accept the deletion only after checking fork-specific references; regenerate the root lockfile afterward so retained fork workspaces and aliases are represented.
- Keep shared message types in the retained agent harness when upstream changes a role's fields. The coding-agent and harness must render the same persisted fields and use a single role declaration.
- Stub Antigravity catalog discovery in tests for other server-owned accounts so an installed agy and its live login cannot change the fixture.
- Bound client-to-server request payloads with level-1 gzip (`>= 512` B, magic-header auto-detect) and raw binary query-param `/api/request/chunk` uploads (`202` empty acks) strictly under `PI_CLIENT_MAX_REQUEST_KB`; tests exercising chunking must use incompressible `randomBytes` data (over ~70 KB raw) rather than repetitive strings that gzip collapses below the limit.
- Inline `staticContext` on `/api/stream` and `staticContext` + `tree` (`sync`/`append`/`switch`) on SSE-only `/api/session/compact`; apply incoming `mode: "sync"` trees unconditionally while keeping `409 SESSION_STATE_CONFLICT` strictly for concurrent mutations during an in-flight compaction, and skip `/history` reconciliation when compact fails with `SESSION_NOT_FOUND` or `SESSION_NO_STATIC_CONTEXT`.
- Batch configured public catalog fetches over `GET /api/model-catalog?providers=...&pi-version=...`, deduplicate startup full `/api/accounts` hydration across runtime services and initial refresh, gate transient `/api/observer` posts behind `watching` with `viewer_watching` SSE wakeups on `/api/stream`, and scope `unregisterStream` strictly inside `handleStream`.
- Align `vitest.base.ts` aliases and `packages/pi-server/tsconfig.build.json` path mappings onto workspace packages, pass explicit `--config packages/<pkg>/vitest.config.ts` when running workspace tests so nested node_modules copies cannot shadow exports, and poll/await asynchronous `ContextStore` / `SessionPersistence` queues in persistence-file assertions.

## User Override

If the user's instructions conflict with any rule in this document, ask for explicit confirmation before overriding. Only then execute their instructions.
