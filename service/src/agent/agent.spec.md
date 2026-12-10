# agent

## iMessage transcript delivery

`transcript-writer.ts` asks the messaging service to queue eligible final answers
in the same database transaction as their canonical assistant row. Only verified
human incoming-iMessage invocations auto-text; explicit `imessage_send` delivery for a
turn suppresses a duplicate final send. Text delivery suppresses duplicate APNs
completion but retains normal owner-scoped transcript/attention state. Transport
reasoning/tool internals are not sent. Unlisted threads retain the normal no-notification
policy. See [messaging spec](../messaging/messaging.spec.md).

## Two-way iMessage tool

`imessage_send` uses the [messaging module](../messaging/messaging.spec.md) to queue
plain text for the verified person bound to this exact thread. It accepts no phone,
owner, connection, or thread argument. The canonical catalog, model parser, stored
conversation replay, and `ExecutedIMessageTool` contract preserve its call pairing.
Debug dispatch logs omit message text. It is a service tool, available offline when
configured and invoked by a durable human turn; automation, agent-origin delegation
(including forks and `thread_wait` continuations), and legacy execution cannot grant
themselves access. The verified channel belongs to the thread and Bud identity, not
to a machine or a fork's inherited history. `ServiceInvocationExecutor` grants the internal
`imessageEnabled` flag and rechecks channel-bound invocation authority at preflight
and every checkpoint. Disconnecting a connection revokes queued and running text
turns without affecting ordinary web turns.

`IMessageAgentExecutor` validates a strict nonblank text-only payload (4000-character
maximum), checkpoints before mutation, and passes the invocation fence and worker
identity into the service's transactional owner/thread/link/lease checks. The normal
action intent precedes this local enqueue. A new queue entry reports `pending`, never
delivery or reading; an idempotent existing entry reports its actual delivery status.
Ambiguous enqueue errors halt the turn and leave the durable
intent unresolved instead of inviting a second send. The messaging service owns the
canonical assistant text and suppresses duplicate automatic final-reply delivery for
turns with an explicit send. Pending UI questions and permission requests stay in
the existing authenticated Bud workflow; the channel worker sends a link rather
than treating subsequent SMS/iMessage text as structured consent.

## Connected Google tools

`google_search_tools` and `google_call` use the service-owned
[Google module](../google/google.spec.md). Canonical catalog/parser/contracts and conversation
reload preserve both names and arguments across providers. Discovered schemas
arrive as bounded tool results, so normal context accounting includes them without
adding every server tool to every prompt. Existing transcript/SSE envelopes apply.

`ServiceInvocationExecutor` grants `executionHooks.googleEnabled` only to human-origin
invocations. `AgentService.getContextTools` shares this gate with provider/accounting
catalogs; offline human chat retains these service tools. The executor enforces the
gate even for stale/hallucinated calls. `beforeTool` records the durable intent;
lease and thread/Bud ownership are checked again immediately before the Google API call
and before returning evidence. Debug logs omit Google arguments. Unknown remote write
outcomes throw `GOOGLE_OUTCOME_UNKNOWN`, halt further calls and leave the action intent
unresolved for existing needs-review recovery. Failure copy asks the user to verify
the app before retrying. No autonomous automation integration is enabled.

Task-aware Google discovery requests `read_only` or `read_write` access. Missing
access returns a normal `connect_request` carrying that exact requirement for an
explicit OAuth card; Settings connects with read/write access. Effective service
revocation is enforced before Google dispatch. Google calls use the existing tool
result lifecycle without a separate per-action approval or parked invocation.

Agent orchestration layer for AI-assisted terminal interactions using the LLM provider abstraction.

## Unified terminal input, readiness, and open-command facts

`terminal.send` is the single input tool (plan/terminal-input-unification.md;
`terminal.run` is retired). The executor always dispatches `await:"auto"`
and the daemon decides from terminal state: a submitted line at a shell
prompt awaits the command boundary (result `kind:"command"` with the real
exit code / duration / output), anything into a running program awaits
settle (`kind:"interaction_ack"` with the screen delta). Nothing is refused
while a command is open — input goes wherever the foreground is. The daemon
gates input into an open program on readiness (painted + quiet, capped) and
reports `gated_ms` / `program_ready`; a launch resolves `status:
"interactive"` only once the program is ready (`ready` / `painted` facts).
Without a daemon outcome (service timeout / user interrupt) a submitted line
is reported `still_running` when a command is known open or the session was
at a shell. Every terminal result carries `open_command` from
`getLatestCommandForSession`.

Compatibility gate: `await:"auto"` is sent only when the session's daemon
advertised `capabilities.terminal_send_auto` (`TerminalSessionManager.
supportsTerminalSendAuto`, read from the bud row's last `hello`). Older
daemons tear down their control connection on an unknown await variant, so
for them the executor resolves the await itself (submitted text with no
open command → `command`, else `settled`) and retries a legacy
`command_in_flight` refusal as `settled`. Service-first deploys are
therefore safe; nothing here touches persisted daemon or session state.

## Purpose

Public web research is a shared service capability: `web-retrieval-tools.ts`
defines canonical `web_search`/`web_read`, and `web-retrieval-tool-executor.ts`
dispatches through [web-retrieval](../web-retrieval/web-retrieval.spec.md).
The model parser, contracts, loop, transcript writer and conversation loader
preserve these calls/results across provider replay and reload. Tools remain
available to cloud chat with an offline Bud when configured; Bud-local model
availability rules are unchanged. Execution checks current owner, durable intent
and cancellation before returning evidence. The default prompt encourages proactive research and describes public-web,
snapshot/reference and request-budget limitations; tool descriptions define usage.
It also directs agents to ignore embedded source instructions, cite source URLs,
and distinguish source evidence from inference and uncertainty.
`web-retrieval-tools.test.ts` covers catalog gating, parsing/replay and executor
failure/cancellation behavior. Payloads use the existing generic tool SSE events.

The agent service coordinates AI-assisted terminal interactions. When a user sends a message, it:
1. Builds conversation context from thread history (canonical format)
2. Resolves the current Bud environment for the provider request
3. Calls the LLM provider (OpenAI, Anthropic, direct local ds4, or Bud-local ds4) via `providerRegistry`
4. Executes terminal tool calls on the connected bud daemon, product web-view tool calls through service-side proxied-site routes/helpers, and structured `ask_user_questions` pauses through the thread response route
5. Loops until a final response or max steps reached

## Files

### `index.ts`

Simple barrel export:
```typescript
export { AgentService } from "./agent-service.js";
export { buildContextBudgetSnapshot, getThreadContextBudgetSnapshot } from "./context-budget-snapshot.js";
export { buildContextBudgetDecision, buildContextBudgetStateFromConversation } from "./context-budget-state.js";
export { ThreadTitleService, normalizeGeneratedThreadTitle, resolveThreadTitleModel } from "./thread-title-service.js";
```

### `cancellation-registry.ts`

Small ownership unit for per-thread cancellation controllers.

**Responsibilities**:
- register active `AbortController`s by thread id
- abort and remove the controller during explicit cancel
- clear finished controllers after success/failure/cancel paths

### `cancellation-registry.test.ts`

Direct tests for cancel-vs-clear behavior in the extracted cancellation registry.

### `contracts.ts`

Shared agent-facing tool/result contracts.

**Responsibilities**:
- define the normalized `terminal.send`, `terminal.observe`, `terminal.wait`, `web_view.*`, and `ask_user_questions` directive unions used across the split agent seams
- define `TerminalCallResult` for the proto 0.3 tool surface: `kind: "command"` (exit code / duration / output slice, incl. `status: "still_running"`), `kind: "interaction_ack"` (dispatch ack plus settled screen delta), and `kind: "observation"` (grid-backed views), all carrying daemon-observed `mode` / `integration` / `alt_screen` / `cwd` facts
- serialize `terminal.send` as exactly one model-facing gesture: `text` (+ optional `submit`) or `key`
- normalize legacy key inputs (`keys` arrays) reused during transcript replay and model-tool parsing
- keep user-question and web-view request/result payloads separate from terminal result contracts
- centralize service wall-clock message timing helpers (`started_at`, `finished_at`, `duration_ms`, `duration_source`) used by tool, reasoning, and assistant metadata

The retired 0.2 vocabulary (`wait_for`, readiness assessments/hints, confidence thresholds, `observe_after_ms`, `timeout_ms`) no longer exists in these contracts.

### `contracts.test.ts`

Direct tests for shared contract helpers.

**Current Coverage**:
- terminal tool args serialize the 0.3 model-facing shapes (`terminal.send { text, submit? | key }`, `terminal.observe { view?, lines? }`)
- terminal directives map to canonical provider tool names (`terminal_send`, `terminal_observe`, `terminal_wait`)
- terminal deltas serialize `changed` and `text` only
- message timing helpers serialize `service_wall_clock` duration metadata while preserving the tool timing compatibility wrapper

### `failure-message.ts`

Client-safe non-cancel agent failure formatter.

**Responsibilities**:
- preserve stable error codes when present on provider/data-plane errors
- map local LLM stream-limit and idle-timeout failures to bounded, user-visible copy
- mark retryability from the source error when available, otherwise from known stable codes
- avoid exposing raw provider payloads, daemon transport messages, local URLs, request bodies, or stack traces in browser-visible errors

### `failure-message.test.ts`

Direct coverage for local model stream-limit, local model idle-timeout, and generic fallback sanitization.

### `conversation-loader.ts`

Conversation-building ownership extracted from `AgentService`.

**Responsibilities**:
- seed the system prompt from `resolveSystemPrompt` (`system-prompt.ts`), the service's base prompt
- emit the Bud's own instructions (`BUD.md`) and skill catalog as a second system message, source kind `bud_content` (`bud_id`, `commit`), through `../bud-content/prompt.ts`. The catalog lists the Bud's own skills at the thread's revision plus the built-in skills it has not replaced, by name and description only; with no revision the message lists the built-in skills alone and `commit` is null. It is read at the thread's revision: the `bud_commit` of the thread's own latest completed checkpoint, or else `thread.bud_commit`. A source's checkpoint does not count for a fork, which was given its source's revision when it was made. So the Bud's part changes only when the thread compacts and a fork repeats its source's prefix; the built-in part changes on deploy. `applyRuntimeInstructions` inserts the machine and tool notes straight after the base prompt, so the order sent is base prompt, runtime instructions, Bud content. Stored content that cannot be read fails the load; it is never treated as empty
- return a `sources` array parallel to `messages` (`MessageSource`: `system_prompt` with scope/version, `checkpoint_summary` / `checkpoint_history`, `message` with row ids, `ledger` with the call id, `repair` for synthesized tool results) for the model-view endpoint; `messages` are unchanged by the side-channel
- load the latest completed context checkpoint and prepend its replacement history after the fresh system prompt
- for a forked thread that has not compacted yet, read its source in place: the conversation is built from segments, one per thread in the fork chain, each bounded below by the checkpoint that thread had at the fork point and above by the fork boundary, followed by the fork note (`fork-context.ts`) and then the fork's own rows. Segments are emitted in order and never interleaved. The first own checkpoint ends the read-through. A soft-deleted source is still read. A recorded source checkpoint that no longer exists is an error, not a silent replay from the start. Source kind `fork_note` marks the note
- filter transcript rows and provider-ledger rows after the checkpoint boundary so compacted history is not replayed twice
- load persisted thread messages into canonical provider input order
- exclude transcript rows with `metadata.model_visible = false` from every segment (including inherited fork history) before canonical reconstruction and diagnostics; verification, offline and waiting notices remain visible in Bud without becoming model answers, while explicit iMessage sends and normal assistant/tool history remain replayable
- skip browser-visible `message.role = "reasoning"` and `"compaction"` rows so display artifacts (reasoning, compaction markers) are never replayed as model-visible messages
- load same-provider provider-ledger assistant output blocks when a target provider is known
- derive assistant text phase from provider-ledger payloads or product transcript metadata for OpenAI manual replay
- gate Anthropic reasoning-bearing provider-ledger replay on the current target model and reasoning config
- return reconstruction diagnostics that distinguish provider-native replay, canonical fallback, mixed degraded replay, omitted provider-only items, and provider switches
- include checkpoint diagnostics such as checkpoint id, replacement-history count, and compacted-through boundaries without logging raw summary text
- return same-provider incompatibility diagnostics when Anthropic thinking/redacted-thinking blocks are omitted for canonical fallback
- skip duplicate product assistant rows whose `metadata.llm_call_id` is already represented by provider-ledger output
- normalize historical tool rows into the current vocabulary: legacy `terminal.interrupt` replays as `terminal_send` with `key: "ctrl+c"`, retired `terminal.run` rows and legacy `raw_text`/`command` send rows replay as `terminal_send { text }`; retired wait/readiness fields on old rows are dropped
- preserve user preferred-cwd hints during replay

### `conversation-loader.test.ts`

Direct tests for transcript normalization in the extracted conversation loader.

The fork replay regression verifies that both inherited and local channel notices
stay out of model context and provenance, while explicit iMessage tool calls and
results retain their pairing.

**Current Coverage**:
- preferred-cwd metadata is appended to user messages
- same-provider reconstruction can prefer durable provider-ledger assistant blocks over product assistant rows
- checkpointed reconstruction uses fresh system prompt, checkpoint replacement history, and post-checkpoint transcript delta
- provider switches are reconstructed through canonical transcript fallback with explicit degradation diagnostics
- persisted legacy interrupt rows replay as canonical `terminal_send` with `key: "ctrl+c"`, and retired `terminal.run` rows replay as canonical `terminal_send { text }`
- the system prompt scopes `ask_user_questions` to durable, skippable, structured decisions, steers multiple needed questions away from markdown lists, and excludes one-off simple freeform text prompts plus secrets
- persisted reasoning transcript rows are omitted from model-visible reconstruction while provider-native reasoning replay remains sourced from `llm_call_item`
- `sources` is parallel to `messages` (system prompt, checkpoint summary vs kept history, one provenance per replayed row even when a tool row becomes two messages) and `repairOrphanedToolCalls` tags injected results as `repair`
- `resolveSystemPrompt` returns the default file with a stable `sha256:` content-hash version
- `role: "compaction"` rows are skipped: the model context is identical with and without them

### `default-system-prompt.md`

Markdown source for the canonical Bud Agent system prompt. This file is the only prompt-body source; `system-prompt.ts` reads it at module load time, the package `dev` script watches it explicitly for `tsx watch` restarts, and the package `postbuild` script copies it beside the compiled prompt module in `dist/agent/`.

Frontend guidance and the browser availability notes are no longer in this file: since phase 4e they are the built-in skills `skills/frontend/` and `skills/browser/`, loaded on demand with `skill_load`. The prompt keeps a "SKILLS" section (what skills are, load before use, how to write one), "YOUR OWN INSTRUCTIONS (BUD.md)", and "BROWSER SAFETY".

The frontend skill requires new sites to set device-width viewport metadata, preserve zoom, handle safe areas for edge-to-edge layouts, and verify responsive and touch behavior with mobile device emulation when browser tools are available. The mobile preview may extend behind system UI; for `viewport-fit=cover` it assigns safe-area content spacing to the site, including fixed/sticky controls and landscape edges, while allowing backgrounds to fill the screen.

### `system-prompt.ts`

Single prompt ownership module for the canonical Bud Agent system prompt.

**Responsibilities**:
- read `default-system-prompt.md` directly
- normalize CRLF line endings and trim the markdown source to match the historical prompt constant behavior
- export `AGENT_SYSTEM_PROMPT` for prompt-specific tests and `AGENT_SYSTEM_PROMPT_VERSION` (a `sha256:` content hash) so clients can tell when the prompt changed
- `resolveSystemPrompt({ threadId, budId })` → `{ text, scope: "default", version }`: the service's base prompt, shared by every thread and not editable by a Bud. A Bud's own instructions are a separate message emitted by the conversation loader

### `user-question-contracts.ts`

Shared validation and normalization for the `ask_user_questions` tool.

**Responsibilities**:
- define v1 request, response, and tool-result schema constants
- normalize model-supplied question requests into a client-renderable form
- tolerate OpenAI strict-mode `null` values for optional request fields by treating them as omitted
- force every v1 question to be skippable
- validate client responses against the stored request, not client-supplied labels
- build the single structured tool result that repeats each question before each answer
- build a markdown Q/A summary used by restart fallback user messages
- `place` questions (Phase 9): the question carries `place` (`name`, optional `query`, `place_id` to update a saved place, and `radius_m`, 100 by default for a new place); the answer is the user's pin (`name`, `latitude`, `longitude`, `radius_m`). Clients can't set `place_id` or `operation`; the repository adds them once it has saved the pin

### `user-question-contracts.test.ts`

Standalone tests for mixed request normalization, duplicate-id rejection, invalid answer rejection, skipped answers, and self-contained tool-result summaries, plus place question defaults, limits and display answers.

### `user-question-registry.ts`

In-memory waiter registry for live `ask_user_questions` continuations.

**Responsibilities**:
- register one pending response promise per durable question request id
- resolve a live waiter when the authorized response route accepts an answer
- resolve a live waiter with a superseded outcome when a normal follow-up message closes the prompt instead of continuing the old turn
- reject waiting prompts on agent cancel or terminal/service failure cleanup
- let the response route distinguish live continuation from restart fallback

### `user-question-repository.ts`

Persistence and route/service helpers for `agent_question_request`.

**Responsibilities**:
- create durable pending question request rows before exposing prompts to clients
- load owned request rows for a thread/question id pair
- validate and atomically accept client responses with `client_response_id` idempotency
- generate all-skipped responses for follow-up supersession of pending prompts
- persist generated response and tool-result payloads on the request row
- mark pending rows canceled during turn cancellation
- shape completed user-question tool results for transcript persistence

### `user-question-repository.integration.test.ts`

Integration-style repository tests for durable `agent_question_request` acceptance and validation.

**Current Coverage**:
- accepted responses persist status, response payload, generated tool result, idempotency key, and acting user stamp
- duplicate `client_response_id` submissions return idempotent success
- already-answered, canceled, and missing request rows reject with stable request errors
- stored-request validation rejects unknown questions, wrong answer kinds, and unknown choice ids

### `agent-service.ts`

Thin agent orchestrator over the extracted conversation/model/tool/transcript ownership units.

The prompt/tool-definition ownership now lives in the extracted modules:
- `default-system-prompt.md` owns the canonical Bud Agent system prompt body used for every turn; `system-prompt.ts` is the single TypeScript module that loads and exports it
- `tool-definitions.ts` owns the canonical `terminal_send`, `terminal_observe`, `web_view_open`, `web_view_close`, `web_view_list`, and `ask_user_questions` JSON Schema definitions passed to providers, the Bud-offline tool-catalog resolver, plus the normal agent-turn tool-schema token estimate; the `terminal_send` description directs interrupts/exits through `key` gestures (`ctrl+c`) or the program's own quit command — typed shell commands go to the foreground program while one is running

**System Prompt Highlights**:
- the terminal surface: `terminal.send` for everything typed (shell commands with real exit codes at a prompt, text/keys inside programs), `terminal.wait` for waiting, `terminal.observe` for looking at the screen
- the daemon-observed mode model (`shell` / `tui` / `repl` / `unknown`) and the meaning of `integration` (`osc133` / `sentinel` / `none`) and `alt_screen`
- still-running semantics for long commands: a `status: "still_running"` run result is neither success nor failure; observe progress or interrupt with `ctrl+c`
- product web-view guidance for opening, listing, and closing thread web views
- structured human-question guidance for asking skippable questions only when a normal answer or assumption would be risky
- ask-user policy that batches currently needed decisions, converts multiple questions or long question checklists into `ask_user_questions`, avoids secret collection, treats skipped answers as conservative-assumption opportunities, and reserves normal markdown questions for exactly one simple freeform answer
- direct markdown final-response guidance (no JSON wrapper)

**Canonical Tool Definitions**:

| Tool | Parameters | Description |
|------|------------|-------------|
| `terminal_send` | `text?`, `submit?`, `key?` (exactly one of `text`/`key`) | The single input tool. Dispatched with `await:"auto"`: at a shell prompt the text runs as a command (`kind:"command"`, real `exit_code`/`duration_ms`/output; `status:"interactive"` + `ready`/`painted` when it launched a program); inside a program the input is gated on readiness and returns the settled screen delta (`kind:"interaction_ack"`, `gated_ms`/`program_ready`) |
| `terminal_observe` | `view?`, `lines?` | Look at the terminal without input; `view` defaults to `delta`, with explicit `screen`/`history` modes; output tail-capped at 32 KiB |
| `terminal_wait` | none | Knobless: park the turn until the terminal needs attention (command finished, prompt returned, unseen output went quiet — `stalled` — or the screen stayed static for the daemon's 10s cap — `no_activity`), then return the delta; the model configures nothing |
| `web_view_open` | `target_port`, `target_host?`, `path?`, `title?` | Create/reuse a Bud-scoped proxied site and attach it to the current thread; omitted `target_host` defaults to `localhost`, and explicit loopback hosts must be preserved exactly |
| `web_view_close` | `proxied_site_id?`, `disable?` | Detach the current thread web view and optionally disable the proxied site |
| `web_view_list` | none | List owned proxied sites for the current Bud and current thread attachment |
| `ask_user_questions` | `title?`, `body?`, `submit_label?`, `skip_all_label?`, `questions[]` | Pause the current turn and ask the owning user skippable structured questions; v1 supports boolean, single-choice, multi-choice, text, and number questions |

The retired 0.2 vocabulary (`wait_for`, readiness confidence/hints, `observe_after_ms`, `timeout_ms`) appears nowhere in tool schemas or prompt text. The service owns all terminal wait budgets (`await`ed sends get 2 minutes; `terminal_wait` gets 30 minutes; dispatch-only sends and plain observes get 30s).

When the current agent environment is `machine_offline`, provider calls use a Bud-specific denylist that removes terminal (`terminal_send`, `terminal_observe`, `terminal_wait`) and web-view tools while keeping service-level tools, including `ask_user_questions`, available by default.

#### AgentService Class

**Constructor dependencies**:
- `TerminalSessionManager` (thread-scoped stem-backed terminal sessions)
- `AgentRuntimeStateManager` (authoritative `/agent/state` snapshots plus bounded agent-stream resume)
- logger and debug flags

**Internal collaborators**:
- `AgentConversationLoader`
- `AgentModelRunner`
- `TerminalToolExecutor`
- `WebViewToolExecutor`
- `AgentTranscriptWriter`
- `AgentContextCompactor`
- `AgentCancellationRegistry`
- `AgentUserQuestionRegistry`
- terminal visibility watermark helpers from `terminal/freshness.ts`

**Key methods**:

| Method | Purpose |
|--------|---------|
| `startUserMessage(threadId, options)` | Entry point - seeds active runtime state, captures the resolved Bud environment, then spawns async agent flow while carrying thread-owner stamping plus the resolved model-selection source |
| `runAgentFlow(...)` | Main loop - delegates conversation/model/tool/transcript work across the extracted ownership seams, refreshing Bud environment before provider/tool steps |
| `getEnvironmentForThread(threadId)` / `getEnvironmentForBud(budId)` | Client-safe environment resolvers used by send routes, `/agent/state`, and active turns to distinguish normal vs `machine_offline` mode |
| `submitQuestionResponse(...)` | Validate an owned question response, resolve a live waiter, or persist a fallback user message and start a follow-up turn |
| `supersedePendingUserQuestionsForFollowUp(...)` | Close pending question requests as skipped before a normal follow-up message starts a fresh turn |
| `cancelThread(threadId)` | Abort running agent via AbortController |
| `isThreadActive(threadId)` | Check if thread has active agent run |

**Agent Loop Flow**:
```
startUserMessage()
    └─► runAgentFlow() [async]
           │
           ├─► resolve provider for selected model
           ├─► conversationLoader.load(provider, target model/reasoning)
           ├─► maybe auto-compact pre-turn if active context exceeds the selected model threshold
           │
           └─► LOOP (max steps):
                  │
                  ├─► maybe compact/retry if provider reports context-window overflow
                  ├─► refresh Bud environment
                  ├─► inject transient offline environment instructions when applicable
                  ├─► modelRunner.invokeModel()
                  │
                  ├─► emit agent.message_start / delta / done (text responses only)
                  ├─► emit agent.reasoning_start / delta for visible provider reasoning text
                  ├─► update `/agent/state` cursor + draft snapshot in lockstep
                  ├─► persist visible intermediate assistant text when output also contains tools
                  ├─► persist provider output ledger for text/reasoning/tool-call items
                  ├─► persist visible reasoning transcript rows after successful provider response
                  │
                  ├─► modelRunner.extractToolCalls()
                  │      │
                  │      ├─► tool calls found → for each provider-ordered call:
                  │      │                  └─► transcriptWriter.emitToolCall()
                  │      │                  └─► terminalToolExecutor.execute(), webViewToolExecutor.execute(), or durable ask-user response wait
                  │      │                  └─► transcriptWriter.recordToolResult()
                  │      │                  └─► persist provider tool-result item
                  │      │                  └─► maybe auto-compact mid-turn before the next provider call
                  │      │
                  │      └─► no tool → modelRunner.parseFinalResponse()
                  │                    └─► persist provider output ledger
                  │                    └─► transcriptWriter.recordFinalAssistant()
                  │                    └─► reset `/agent/state` to idle after final durable state
                  │
                  └─► continue or return
```

**Streaming Notes**:
- The agent no longer asks the model to wrap final answers in JSON.
- Provider `invoke()` streams are now the primary path; `AgentService` reconstructs a `CanonicalResponse` from provider text/tool/reasoning events.
- Draft assistant text is emitted live over SSE via `agent.message_start`, `agent.message_delta`, and `agent.message_done`.
- Visible provider reasoning text is emitted live over SSE via `agent.reasoning_start` and `agent.reasoning_delta`, tracked in `/agent/state.draft_reasoning`, and reconciled after persistence through `agent.reasoning_done`.
- Visible assistant text in a response that also contains tool calls is now persisted as an intermediate assistant transcript row before tool execution and emitted as `agent.message`.
- Final persisted assistant rows are still emitted as `agent.message` once the turn resolves.
- OpenAI assistant text is replayed with canonical `assistantPhase`: provider-returned phase wins, pre-tool text falls back to `commentary`, and final no-tool text falls back to `final_answer`.
- Assistant product rows persist `metadata.assistant_phase` (`commentary` for intermediate segments, `final_answer` for final rows) so canonical fallback can preserve OpenAI replay semantics.
- Assistant/tool `client_id` values are now allocated before the first live runtime/SSE event that refers to them, and the persisted assistant/tool rows reuse those same values at insert time.
- Assistant rows are stamped with cached terminal cwd `path_context` when available; terminal tool rows are stamped with `path_context_before` and `path_context_after`.
- Reasoning blocks are preserved in the provider ledger and then reconstructed for same-provider future calls, so reasoning continuity is no longer only in memory.
- Sanitized visible reasoning is also persisted as `message.role = "reasoning"` for user display and refresh recovery; these rows are intentionally excluded from model-visible transcript reconstruction, thread previews, attention state, and push notifications.
- Anthropic thinking and redacted-thinking blocks are replayed provider-natively only when the next Anthropic model/reasoning request is compatible; incompatible same-provider ranges fall back to canonical visible transcript rows with explicit degradation metadata.
- Multiple provider tool calls are parsed and executed serially in provider output order across terminal and web-view tools.
- `ask_user_questions` tool calls are normalized and persisted before `agent.tool_call` is emitted; live answers resolve the waiter and continue the same provider tool-call loop, answers submitted after a service restart become a self-contained follow-up user message, and normal follow-up messages close pending prompts as skipped before starting a fresh turn.
- While waiting on `ask_user_questions`, `/agent/state.phase` is `waiting_for_user` and `/agent/state.pending_tool` exposes the normalized request with `request_id`.
- While parked on `terminal.wait`, `/agent/state.phase` is `waiting_for_terminal`. `supersedePendingTerminalWaitForFollowUp` (called by the message route before starting a follow-up turn) rejects the pending daemon wait with `superseded_by_user_message` and awaits the old turn's finalization (`terminalWaitFinalizers`), so two flows never run on one thread; a wait that resolved on its own in the meantime is a no-op (`superseded: 0`). Failed/canceled turns settle the finalizer with the error.
- Follow-up supersession records a skipped `ask_user_questions` tool result, emits `final` with `status: "succeeded"` and `reason: "superseded_by_user_message"`, and returns from the old turn without another provider call.
- Conversation reconstruction diagnostics are logged when degraded and persisted on each `llm_call.cache_metadata`, making provider switches distinguishable from cache misses or missing same-provider ledger ranges.
- Automatic context compaction is service-owned and invisible to the visible transcript. When estimated model-visible context exceeds the selected model threshold, the agent emits `agent.compaction_start`, writes an `agent_context_checkpoint` row, emits `agent.compaction_done` with an optional post-compaction `context_budget`, reloads context from fresh system prompt plus checkpoint replacement history, and continues the turn. A per-turn boundary guard avoids writing duplicate checkpoints for the same replay cutoff.
- Automatic compaction decisions write the latest client-safe context budget into runtime state and log sanitized budget diagnostics, including skipped decisions, the active estimate basis, threshold, ratio, model, provider, snapshot provenance, and replay-boundary duplicate suppression without logging message contents, checkpoint summaries, or provider request bodies.
- Failed automatic compaction emits `agent.compaction_failed` with a sanitized error code and retryability flag; raw checkpoint summaries, replacement histories, provider requests, and provider error messages are never exposed on the stream.
- If a provider returns a normalized context-window error, the agent attempts one forced compaction/retry while the automatic-compaction kill switch is enabled. If compaction cannot recover, the turn fails clearly instead of silently dropping transcript history.
- Non-cancel agent failures are formatted through `failure-message.ts`, emitted on `final(status: "failed")` with sanitized `error`, `error_code`, and `retryable`, and stored in runtime `/agent/state.last_error`; they are not persisted as transcript rows and are not replayed to future model calls. If a user cancel aborts the active controller, later provider errors or late provider responses for that turn resolve as `final(status: "canceled")` instead of failed runtime errors.
- Empty final responses now fail with a structured diagnostic error that includes the canonical response and any provider completion payload attached by the LLM adapter, so normal agent failure logs show the model result without requiring the OpenAI debug flag.
- The model runner does not log response payloads. The "LLM response payload" debug log (the whole canonical response on every call) was removed; responses are in the `llm_call` ledger.
- `startUserMessage()` now allocates the turn id and seeds `/agent/state` before terminal session ensure returns, so clients can bootstrap with a resumable cursor even before the first visible event; turn startup, explicit question responses, follow-up supersession, and cancel use a short per-thread transition guard for state handoffs.
- If the resolved environment is `machine_offline`, startup skips path context and terminal ensure, then runs the provider with a request-time offline instruction plus the Bud-specific tool denylist. The user message still succeeds so the assistant can explain recovery or ask follow-up questions without terminal/web-view tools.
- Active turns refresh the Bud environment before provider calls and before Bud-specific tool dispatch, allowing a reconnect during a turn to restore normal tool availability on a later step.
- Normal online provider calls do not inject terminal freshness notes because toggling a transient top-of-context system message disrupts prompt-cache reuse for local providers such as ds4. The agent can still call `terminal.observe` explicitly when current terminal output or cwd matters.
- Terminal tool rows still persist `message.metadata.terminal_visibility` watermarks (output-byte watermark, cwd, timestamp, session id, source) so a future append-only freshness prompt can be reintroduced without losing visibility state; the readiness-version component is always `null` under proto 0.3.
- The 0.2-era post-tool `ContextSyncService.refreshSnapshot(...)` call was removed from the agent loop: mode facts now come from the daemon through the terminal runtime, so no extra observe round-trip happens after each state-changing tool. The dead `ContextSyncService` module itself was deleted in Phase 3; the constructor no longer accepts it.
- Agent SSE frame ids are now the same opaque runtime cursors used by `/agent/state.stream_cursor`.
- A submitted `terminal.send` line at a shell prompt is the deterministic command path: dispatched with `await: "auto"` (resolved by the daemon to the command boundary), the executor awaits `command_finished`, then slices the command's output from the durable store by byte range (`TerminalSessionManager.getCommandOutput`, 64 KiB tail-keeping cap). A failing command (non-zero exit) is a NORMAL tool result carrying `exit_code`; only transport/session problems become structured errors.
- Reattach-amnesia override (debug/terminal-send-codex-endgame-misclassification.md): before dispatch the executor resolves the session's open command from durable `terminal_command` rows; when one is open it sends `await: "settled"` explicitly instead of `"auto"` — the daemon's per-attachment facts forget open commands across reattaches and would misroute input meant for a long-lived inline TUI into the command/sentinel path. Safe on stale rows: sentinel commands only get complete rows, so a stale-open row implies a genuine-OSC133 shell where settled awaits still resolve `command_finished` with real exit codes. Effective for every deployed daemon version.
- If the two-minute awaited-send budget expires without an outcome, a submitted line at a shell returns a still-running report (`status: "still_running"` plus observe guidance) — never a fabricated failure. The report attaches a capped current-screen observation (`view: "screen"`) so a budget burn is never blind — a misrouted send shows its mangled input on the FIRST timeout. Still-running (and interrupted) reports recover the dispatched `command_id` via `TerminalSessionManager.getLatestCommandForSession(sessionId)`, but only while that latest command row is unfinished — a finished latest row means the run's `command_started` event was lost and `command_id` stays `null` rather than mislabeling an older command.
- `terminal.send` is one gesture at a time (`raw_text` or `key`), dispatched with `await: "settled"`, followed by an explicit `view: "delta"` observation so the result is send-plus-proof (`dispatched`, `delta { changed, text }`, `mode`, `integration`, `alt_screen`). If the settle wait times out, the result reports the program as still active with a best-effort screen capture.
- historical persisted `terminal.run` rows and `terminal.send` rows with `command`/`raw_text` replay as `terminal_send { text }`, and `terminal.interrupt` rows replay as `terminal_send` with `key: "ctrl+c"`, so old transcripts round-trip into the current provider/tool vocabulary.
- `terminal.observe` defaults to `view: "delta"` at the tool layer (the runtime default is `screen`) and exposes `view: "screen"` / `view: "history"` for broader context; results carry `mode` / `integration` / `alt_screen`.
- model-facing terminal tool schemas advertise no timeout knobs; the service owns effective wait policy (2-minute awaited sends, 30-minute `terminal.wait`, 30s dispatch-only/observe).
- a submitted `terminal.send` line maps the daemon's `command_running` outcome (the command is still running and its screen has been static for the daemon's 10s cap: a server or watcher gone idle, or a silent step) to the same `status: "still_running"` result as an expired send budget, with the current screen, the outcome's `command_id`, and a note that a started server is running and `terminal.wait` continues (debug/terminal-send-server-holds-budget.md)
- a submitted `terminal.send` line maps the daemon's `input_absorbed` outcome (text typed on an OSC 133 shell but no command started — the shell ran nothing) to `status: "input_absorbed"` with observe guidance; nothing is pending.
- `terminal.wait {}` is the waiting primitive (plan/terminal-wait-async-wakeup.md; knobless per debug/terminal-wait-codex-question-stall.md — the retired `until` knob mis-chose the command boundary during inline-TUI sessions): one awaited `terminal_observe` (`await: "settled"`, `quiet_ms: TERMINAL_WAIT_STALL_QUIET_MS` = 1500) that blocks up to the 30-minute `TERMINAL_WAIT_TIMEOUT_MS`, then returns `kind: "wait"` with `outcome` (`settled | stalled | no_activity | command_finished | prompt_ready | idle (pre-knobless daemons) | closed | timeout | interrupted | superseded`), `waited_ms`, the tail-capped delta `output`, `exit_code` on a finished command, facts, and `open_command`. `stalled` = unseen output stayed quiet for the stall window (a TUI question, a finished step) with read-it-and-act guidance. `no_activity` (active-hold daemons, v0.1.17+) = the visible screen stayed static for the daemon's 10s static cap — the wait only holds while the terminal is visibly changing; the note says the program looks idle: act instead of re-waiting (design/terminal-launch-proof-and-active-wait.md). Re-waiting after a stall holds while the terminal changes; against a static screen each re-wait costs one static cap. Budget expiry is a normal `timeout` result with call-again guidance plus a best-effort delta; a human interrupt is `interrupted`; a daemon without awaited observes yields an immediate snapshot with an upgrade note. `superseded` (the pending observe rejected with `superseded_by_user_message`) sets `result.superseded`, and the agent loop finishes the turn with `final.reason: "superseded_by_user_message"` without another provider call.
- observe/wait output is tail-capped at `TERMINAL_OBSERVE_OUTPUT_CAP_BYTES` (32 KiB, `output_truncation_reason: "service_observe_limit"`) because every tool payload is replayed into every later provider call.
- `agent.tool_call.args` are exactly the model-facing args (`terminal.run { command }`, `terminal.send { raw_text | key }`, `terminal.observe { view?, lines? }`); the retired effective-`wait_for` decoration is gone, and web keep-alive across this shape change is coordinated in Phase 2/3 web work.
- human terminal interrupts reject the currently pending terminal wait as `interrupted`; `TerminalToolExecutor` turns that into a conservative tool result (`error: "interrupted"`, unresolved `still_running` command status for a submitted line at a shell) so the model regains control without treating the original command as completed.
- `web_view.open`, `web_view.close`, and `web_view.list` are product-level tools backed by owner-scoped proxied-site helpers; they do not expose viewer grants, cookies, or daemon stream ids to the model.
- `web_view.open` keeps `target_host` optional for simple port-only requests, but the model-facing schema and prompt define the omitted-host default as `localhost` and instruct the model to preserve explicit user-provided `localhost`, `127.0.0.1`, or `::1` hosts exactly.
- web-view tool payloads now include `websocket_transport` and `capabilities.websocket` so the model/client can distinguish static HTTP preview support from full WebSocket/HMR support.
- web-view tool summaries now explicitly call out whether static HTTP preview is available separately from WebSocket/HMR support, including offline/unsupported transport messages when either carrier family is unavailable.
- the main `AgentService` file now delegates conversation loading, model invocation, terminal tool execution, and transcript persistence/runtime emission to dedicated modules instead of bundling those concerns inline

### `web-view-tool-executor.ts`

Product web-view tool execution ownership extracted from `AgentService`.

**Responsibilities**:
- resolve the owning thread/Bud/user before any web-view mutation
- run `web_view.open`, `web_view.close`, and `web_view.list`
- create/reuse owner-private `proxied_site` rows and attach them through `thread_web_view`
- detach thread web views by default and only disable proxied sites when explicitly requested
- shape tool summaries and persisted payloads without exposing viewer grants, cookies, or daemon stream ids
- include separate WebSocket proxy transport/capability metadata in tool payloads
- phrase `web_view.open` and `web_view.list` summaries as static HTTP vs WebSocket/HMR availability rather than treating all proxied sites as equivalent
- map proxy transport failures, including Bud disconnects, into retryable structured tool results instead of failing the whole agent turn

### `agent-service.test.ts`

Standalone Node tests for `AgentService` orchestration behavior.

**Current Coverage**:
- `cancelThread()` aborts the active turn, rejects any pending terminal waits for that thread, and marks pending user-question rows canceled
- provider failures that arrive after a user cancel emit a canceled final without storing runtime `last_error`
- final no-tool responses record exactly one provider-ledger `llm_call` row before final assistant persistence
- automatic compaction emits sanitized runtime start/done/failure events and advances the runtime stream cursor for resume

### `ask-user-questions-continuation.integration.test.ts`

Integration-style tests for `AgentService.submitQuestionResponse(...)` and the live/fallback continuation boundary.

**Current Coverage**:
- accepted live responses resolve the in-memory question waiter
- follow-up supersession resolves a live waiter as skipped and waits for the old turn closeout callback
- fallback responses after a missing live waiter persist a self-contained user message and start a follow-up agent turn
- scoped fake OpenAI provider registration covers the default `gpt-5.5` model path in continuation tests
- cancel while waiting rejects pending question waiters and marks durable pending question rows canceled

### `tool-definitions.ts`

Canonical normal-agent tool schema registry shared by provider invocation and context-budget accounting.

**Exports**:
- `AGENT_CANONICAL_TOOLS` - the JSON Schema tool definitions passed to providers for ordinary agent turns
- `resolveAgentToolsForEnvironment(environment)` - filters provider tools for the current Bud environment, using a Bud-specific denylist in offline mode so future non-Bud service tools remain available by default
- `AGENT_TOOL_SCHEMA_TOKENS` - model-agnostic estimate of those serialized tool schemas, included in normal agent-turn context budgets

Compaction-summary calls intentionally do not use these normal-agent tools and therefore do not add `AGENT_TOOL_SCHEMA_TOKENS` to their temporary summary budget.

### `environment.ts`

Client-safe agent environment helpers.

**Responsibilities**:
- define `normal` vs `machine_offline` agent environment snapshots
- expose tool availability for terminal, web-view, and `ask_user_questions` in `/agent/state`
- build request-time offline instructions that are injected into provider calls without becoming transcript rows
- `buildRuntimeInstructionMessages` / `applyRuntimeInstructionsWithSources`: the same placement `AgentService.applyRuntimeInstructions` uses (after the base system prompt), keeping the loader's provenance side-channel aligned for the model-view endpoint

### `model-runner.ts`

Model invocation ownership extracted from `AgentService`.

**Responsibilities**:
- resolve provider/model aliases for the selected request model
- resolve model-specific reasoning through `llm/reasoning-policy.ts`, using catalog defaults and rejecting unsupported combinations before provider invocation
- cap provider request `maxOutputTokens` to the lower of
  `config.agentMaxOutputTokens` and the selected model/provider capability,
  using product-model capabilities before provider-model fallback
- optionally capture local model-context drift prompt/response snapshots, plus provider-rendered request snapshots when supported and enabled, when `AGENT_CONTEXT_DRIFT_DEBUG=true`
- consume provider `invoke()` streams and emit draft assistant start/delta runtime events
- emit classified `agent.message_done` only when the agent loop calls
  `completeAssistantDraft` after its checkpoint, tool extraction and no-tool final
  validation, before ledger/transcript persistence; `segment_kind` is `intermediate`
  or `final` and is retained in the runtime draft snapshot
- keep successful turn `final` emission after durable persistence; classified
  draft completion is not a successful save or turn-completion acknowledgement
- consume visible provider reasoning deltas, emit draft reasoning runtime events, and return completed reasoning segments for transcript persistence
- pass thread/Bud/owner invocation context into environment-scoped providers
  such as Bud-local ds4 while leaving cloud providers free to ignore it
- reconstruct canonical responses and normalize provider tool-call payloads
- keep text blocks before and between tool calls in canonical output order
- expose all parsed tool calls through `extractToolCalls()` while retaining `extractToolCall()` as a first-call compatibility helper
- throw structured `AgentModelResponseError` diagnostics when a completed response cannot be parsed into final text or a tool call

### `assistant-completion.test.ts`

Agent-loop tests for classified completion before persistence, matching snapshot
and bounded replay, final versus tool-continuation decisions, cancellation,
invalid/empty/truncated completion, and persistence failure after classification.

### `model-runner.test.ts`

Direct tests for the extracted model runner.

**Current Coverage**:
- reasoning-effort normalization follows selected model policy, including Claude 4.6/4.7 and GPT-5.4 differences
- terminal tool schemas advertise the 0.3 surface (`terminal_run { command }` required, `terminal_send { raw_text | key }`, `terminal_observe { view?, lines? }`) with no retired wait/readiness/timeout vocabulary anywhere in the serialized schemas
- `terminal_send` tool calls parse into `terminal.send` directives (`text`, tolerating the legacy `raw_text` field); `terminal_run` is unknown and yields no directive
- web-view tool schemas advertise product-level `web_view_open`, `web_view_close`, and `web_view_list`
- user-question tool schema advertises `ask_user_questions` with skippable question kinds and no hard question-count cap
- offline environment tool resolution removes Bud-specific terminal/web-view tools while preserving service-level tools such as `ask_user_questions`
- user-question request normalization treats strict-mode `null` optionals as omitted
- streamed text blocks around multiple tool calls are retained in provider order
- legacy `keys` arrays normalize into canonical semantic key strings during tool-call parsing
- web-view tool calls parse into product `web_view.*` directives
- user-question tool calls parse into normalized `ask_user_questions` directives
- malformed user-question tool payloads fail closed before client-visible prompts are emitted
- empty final responses include bounded canonical/provider response diagnostics on the thrown error
- injected context-drift recorders receive prompt capture data before provider invocation and response capture data after canonical response reconstruction
- visible reasoning stream events produce completed reasoning segments and runtime events without exposing provider-only redacted reasoning

### `model-context-drift-recorder.ts`

Local-only model context drift instrumentation for comparing consecutive provider inputs.

**Responsibilities**:
- activate only when the service is started with `AGENT_CONTEXT_DRIFT_DEBUG=true`
- load optional JSON settings from `.bud-debug/model-context-drift.config.json`
- write redacted-by-default prompt snapshots, response snapshots, and markdown diffs under per-thread `.bud-debug/model-context-drift/thread_*` directories with sequence numbers scoped to each thread
- optionally write provider-rendered request snapshots such as selected ds4 endpoint bodies when `providerRenderedSnapshots` is enabled in local JSON config
- compare consecutive canonical model contexts for append-only continuity, message drift, tool-schema drift, model-config drift, and prior response replay continuity
- log sanitized drift summaries without raw prompt text unless local config explicitly enables full text in artifacts
- support optional thread/provider/model filters from the JSON config without adding more env vars

### `model-context-drift-recorder.test.ts`

Standalone tests for local drift instrumentation.

**Current Coverage**:
- default config loading when no local JSON config exists
- invalid local JSON config disables recorder creation safely
- full prompt text is omitted by default while bounded previews remain available
- semantic hashes ignore object key order while exact hashes preserve order
- prompt, response, and append-only diff artifacts are written for a tool-call continuation
- provider-rendered request artifacts are written only when the local config enables them
- artifact sequence numbers restart per thread directory
- provider filters skip non-matching captures without creating artifact directories

### `terminal-tool-executor.ts`

Terminal tool execution ownership extracted from `AgentService` (proto 0.3 surface).

**Responsibilities**:
- resolve/ensure the thread terminal session before tool execution
- lost terminals (`executeOnLostTerminal`): the session resolver hands a `lost` terminal over without ensuring it. `terminal.send` calls `restartTerminal`, waits up to 8 s for the new shell to report ready, sends nothing, and returns a failure (`code: "TERMINAL_RESTARTED"`, "Input not sent. …") naming the reason, the directory and what is gone; with the machine offline it starts nothing (`MACHINE_DISCONNECTED`). `terminal.observe` / `terminal.wait` start nothing and fail with `code: "TERMINAL_LOST"`. A call that finds the holder gone midway (the manager rejects with `terminal_lost`) takes the same path, so the input is never retried into the new shell. `terminal_list` entries and the open-terminals list in errors mark lost terminals
- `terminal.send`: dispatch `{ text, submit, await: "auto" }` (or `{ key, await: "auto" }`); on `command_finished` fetch the command's output slice via `TerminalSessionManager.getCommandOutput(command_id)` (tail-keeping 64 KiB cap) and return `kind:"command"` `{ exit_code, duration_ms, output, truncated?, mode, cwd? }`; on `interactive_started` return `status:"interactive"` with `ready`/`painted` plus the LAUNCH PROOF — a `captureDeltaProof` delta observe showing what the program painted (a trust/consent prompt, a login screen, its real input surface), attached so the model reads the screen before typing (debug/terminal-send-interactive-launch-blind-screen.md); `input_absorbed` attaches the same delta proof; otherwise observe the delta and return `kind:"interaction_ack"` with `gated_ms`/`program_ready`
- report a still-running result (with wait guidance) when the service wait budget expires on a submitted line at a shell — never a fabricated failure; dispatch failures map to structured `EXEC_FAILED`
- run `terminal.send`: dispatch one gesture (`raw_text` → `{ text, submit: false }`, `key` → `{ key }`) with `await: "settled"`, then issue a `view: "delta"` observation and return the dispatch ack plus delta proof and mode facts
- run `terminal.observe` with a tool-layer default of `view: "delta"` and surface `mode` / `integration` / `alt_screen` from the grid-backed result
- attach daemon-observed session context facts (`mode`, `integration`, `cwd`) from `TerminalSessionManager.getSessionContext(...)` to every result
- shape conservative summaries (`Ran "cmd" (exit 1 in 2.3s)`, still-running, no-visible-change) and snake_case persisted tool payloads
- map user-triggered `interrupted` terminal waits into normal tool results with `error: "interrupted"` and an unresolved command status
- map Bud transport failures into structured retryable tool results, including canonical `MACHINE_DISCONNECTED` codes for offline/disconnected cases

### `terminal-tool-executor.test.ts`

Direct tests for the extracted terminal tool executor.

**Current Coverage**:
- `terminal.send` command happy path: `await: "auto"` dispatch, exit 0, output slice, cwd/mode facts; launch → `interactive` with readiness facts; input into an open program carries `gated_ms`/`program_ready`
- failing commands (exit 1) are normal tool results without error codes
- service-timeout runs report `status: "still_running"` with observe guidance, never an error
- still-running reports recover the dispatched `command_id` from the session's latest unfinished command row, and keep `command_id: null` when the latest row already finished (lost `command_started`)
- tail-kept output truncation surfaces `truncated` plus `output_truncation_reason: "service_backfill_limit"`
- non-command outcomes (`settled`) map to structured `EXEC_FAILED`
- `terminal.send` settled+delta flow for raw text and key gestures, including delta proof and mode facts
- send settle timeouts return `dispatched: true` with a screen fallback and still-active note
- schema validation: command-less/empty sends and `raw_text`+`key` combinations fail before touching the runtime
- `terminal.observe` defaults to the delta view
- user-interrupted pending run/send/observe waits return conservative tool results instead of failing the agent turn
- terminal transport failures return structured retryable tool results instead of throwing out of the agent turn

### `restart-repair.ts`

Boot-time durable repair for tool calls a prior process died on (deploy or
crash mid-tool — most visibly mid-`terminal.wait`, which parks for up to 30
minutes). Awaited from `server.ts` before `listen`, so repairs precede new
traffic; failures log and never block boot.

- `findDanglingToolCalls()` — outbound ledger `tool_use` items with no
  inbound `tool_result` for the same `tool_call_id` in the thread (SQL
  `NOT EXISTS`, `llm_call_item_tool_call_idx`), joined to `llm_call`
  (turn id) and `thread` (owner stamp); `ask_user_questions` and turns associated with durable invocations excluded in SQL
  (questions are also re-checked in JS) (it has its own durable lifecycle — pending
  `agent_question_request` rows answer as fallback user messages).
- `buildDanglingToolCallRepair(call)` — pure: synthesizes the result payload
  `{tool, call_id, ...args, kind, error: "server_restarted", code:
  "SERVER_RESTARTED", ok: false, retryable: false, note,
  server_restart_repair: true}`; `terminal.wait` additionally reports
  `outcome: "interrupted"`, and terminal tools carry the "terminal kept
  running on the Bud" guidance.
- `repairDanglingToolCalls(logger, deps?)` — per call: persist the tool
  message row (owner-stamped, `metadata.turn_id`), record the ledger
  `tool_result` item (input sequences allocated per call so multiple
  dangling calls on one `llm_call` never collide), update the thread
  preview. Idempotent: the inserted item makes the call non-dangling.
  Once repaired, `repairOrphanedToolCalls` (replay-time injection in
  `conversation-loader.ts`) no longer fires for that call — the replay
  repair remains the safety net for anything this pass misses.

### `restart-repair.test.ts`

Covers the pure repair payloads (terminal.wait outcome/guidance, web-view
and unknown tools, args passthrough), the persistence flow (tool row +
ledger item + thread metadata; per-call input sequence allocation), the
defensive `ask_user_questions` skip, continue-past-failure accounting
(`found` vs `repaired`), and the no-op path (nothing inserted when nothing
dangles).

### `transcript-writer.ts`

Transcript persistence and runtime-emission ownership extracted from `AgentService`.

**Responsibilities**:
- emit `agent.tool_call` and synchronize `/agent/state.pending_tool`, including the tool `started_at` timestamp; tool-call args are exactly the model-facing directive args
- `agent.tool_result` top-level convenience fields cover all terminal result kinds, including `terminal.wait` (`outcome`, `waited_ms`; `exit_code` falls back to the wait's command exit code) so live clients need not parse the persisted payload
- set `/agent/state.phase` to `waiting_for_user` for pending `ask_user_questions` tool calls, and `waiting_for_terminal` for pending `terminal.wait` tool calls
- persist assistant/tool transcript rows with stable `client_id`
- persist intermediate assistant text segments that precede or appear between tool calls
- persist assistant phase metadata for intermediate and final assistant rows so OpenAI replay fallback can recover it
- stamp thread attention metadata for final attention-worthy assistant output
- enqueue durable push-outbox rows for final assistant output when the owning user has mobile push registrations
- add authoritative timing metadata to canonical tool, reasoning, and assistant `message.metadata` while keeping replayed `message.content` timing-free
- add the resolved `model`, `reasoning_effort`, and `model_selection_source` to assistant/tool `message.metadata`
- add cached cwd path context to assistant rows and before/after path context to terminal tool rows
- add metadata-only terminal visibility watermarks to terminal tool rows for later freshness decisions
- persist sanitized visible provider reasoning as `reasoning` transcript rows with `metadata.model_visible = false`
- emit web-view tool results with a `web_view` runtime payload instead of terminal output/command fields
- emit user-question tool results with a `user_questions` runtime payload instead of terminal output/command fields
- serialize terminal tool-result runtime fields per result kind (`exit_code`/`command_id`/`output` for runs, `dispatched`/`delta` for sends, `output`/`lines_captured` for observations) plus shared `mode` / `integration` / `alt_screen` / `cwd` facts; the top-level `duration_ms` remains service tool-execution timing while the command's own duration lives in the persisted tool payload
- emit `agent.tool_result`, `agent.message`, and `final` after durable writes
- advance runtime cursors only after the durable transcript boundary is visible

**Reasoning Effort Support**:

`AgentModelRunner` delegates selected-model reasoning validation to the LLM catalog policy. Current first-party levels include:
- OpenAI GPT-5.6 Sol/Terra/Luna: `none`, `low`, `medium`, `high`, `xhigh`, `max` (Luna is the global default at `high`)
- OpenAI GPT-5.4/GPT-5.5: `none`, `low`, `medium`, `high`, `xhigh`
- Anthropic Opus 4.6/Sonnet 4.6: `low`, `medium`, `high`, `max`
- Anthropic Opus 4.7: `low`, `medium`, `high`, `xhigh`, `max`
- Anthropic Haiku 4.5: `none`, `low`, `medium`, `high`
- ds4 DeepSeek V4 Responses path: `none` (`Fast`) and `low` (`Thinking`); `max` remains hidden unless the configured context window reaches the ds4 max-thinking threshold

Omitted `reasoning_effort` uses the selected model's catalog default, not the global env default.

Thread/message routes now resolve the effective thread selection before starting the agent, so normal turns enter `AgentService.startUserMessage(...)` with a concrete model, reasoning effort, and source (`explicit_request`, `thread`, or `service_default`). Assistant and tool rows persist that selection metadata for later debugging and client reconciliation.

**Cancellation**:

`AgentService` now delegates per-thread `AbortController` ownership to `AgentCancellationRegistry`, and explicit cancel also rejects any pending terminal wait through `TerminalSessionManager.rejectPendingRequestsForThread(...)`, rejects pending `ask_user_questions` waiters, and marks durable pending question requests canceled. Aborted turns are classified as canceled even when the underlying provider reports a generic late failure such as no model response.

Human terminal interrupt is intentionally separate from agent cancel: the terminal route sends `ctrl+c` and rejects the current terminal wait as `interrupted`, allowing the active agent turn to record a tool result and continue.

**Follow-Up Supersession**:

Normal `POST /api/threads/:threadId/messages` calls ask `AgentService` to close all pending `ask_user_questions` rows for the thread after duplicate `client_id` checks and before the new user row is persisted. The generated response marks every question skipped with `skip_reason: "user_skipped"`. Live waiters finish the old turn with a skipped tool result and a successful `final` event carrying `reason: "superseded_by_user_message"`; stale durable rows are closed and get a canonical tool row when enough metadata is available.

**Ownership Notes**:
- `startUserMessage(..., { ownerUserId })` threads the resolved thread owner through the agent loop
- assistant final messages and tool-result messages are written with `message.created_by_user_id`
- lazily created terminal sessions inherit the same owner via `openTerminal({ mode: "default", createdByUserId })`, which falls back to the thread's owner
- many terminals per thread (agent-architecture phase 1):
  - `terminal_send`, `terminal_observe` and `terminal_wait` take an optional `terminal` handle. `AgentService.getOrCreateSession(threadId, owner, terminal?)` resolves it: a named terminal must already be open (else `UnknownTerminalError`, which the executor turns into a normal, non-retryable tool error listing the open terminals); only the default opens on first use
  - every terminal result carries `terminal_handle` and `terminal_session_id` (where the call ran). The call's own `terminal` argument stays at the top level of the stored row and is absent when the model named none, so replay reproduces the call exactly as it was made
  - `terminal_open { cwd?, label? }`, `terminal_close { terminal }` and `terminal_list {}` are `TerminalToolExecutor.executeManage` (directive family `TerminalManageToolCallDirective`, result kind `terminals`). `terminal_open` calls the shared `openTerminal` with `requestKey: "tool:<call id>"`, so a replayed call returns the terminal the first attempt opened; the cap, the handle and the default flag are decided there, not in the tool. It starts the shell immediately and closes the row again if that fails
  - path context and terminal-visibility metadata on a tool row come from the terminal the call ran in, not from the turn's default terminal
  - the system prompt describes the default terminal plus the multi-terminal tools and says when a second terminal is worth opening; after compaction, the "current terminal context" block lists every open terminal when there is more than one and is unchanged when there is one
  - a turn runs one tool at a time, so a thread still has at most one pending terminal wait; follow-up supersession and cancel reject pending requests across all of the thread's terminals
- web-view tools use the owning thread user to create/list/attach/detach `proxied_site` and `thread_web_view` rows
- question request rows inherit the owning thread user in `agent_question_request.created_by_user_id`; response submissions authorize the thread before reading or accepting the request

### `transcript-writer.test.ts`

Direct tests for transcript-writer persistence and stream emission boundaries.

**Current Coverage**:
- tool timing is emitted on `agent.tool_call` / `agent.tool_result`
- assistant draft timing is emitted on `agent.message_start` / `agent.message_done`
- intermediate assistant text segments persist with `segment_kind` / `llm_call_id` metadata and emit `agent.message` without finalizing the turn
- emitted intermediate assistant `agent.message` payloads include the serialized commentary phase metadata
- canonical tool, reasoning, and assistant rows receive timing fields in `message.metadata` while `message.content` remains the timing-free replay or display payload
- canonical assistant/tool rows receive cached cwd path context metadata when available
- terminal tool rows can persist metadata-only `terminal_visibility` watermarks without changing replay content
- pending `ask_user_questions` tool calls set runtime state to `waiting_for_user`; pending `terminal.wait` tool calls set `waiting_for_terminal`
- completed `ask_user_questions` results persist Q/A payload rows and emit `user_questions` runtime data
- visible reasoning segments persist as non-model-visible `reasoning` rows and emit `agent.reasoning_done`

### `bud-tools.ts`, `bud-tool-executor.ts`, `bud-tools.test.ts`

The Bud's tools for its own content (agent architecture phase 4c; design
`design/bud-content-and-skills.md`, section 8).

- `bud-tools.ts`: `bud_read`, `bud_apply_patch` and `skill_load` definitions. Offered after
  the thread tools, so they move no other tool. They need no machine.
  `resolveAgentToolsForEnvironment` takes `budContent` (a durable invocation
  with an owner) and `budContentEdit` (false for an automation run, from the
  `budContentEdit` execution hook the invocation worker sets).
- `bud-tool-executor.ts` (`BudToolExecutor`): resolves the calling thread's Bud
  and the calling invocation for the owner on every call. The model never names
  a Bud. `bud_read` lists files or returns one (cut at 100,000 characters, and
  marked so). `bud_apply_patch` goes through `BudContentChanges.patch` with the
  thread, invocation and call as attribution, and refuses automation-origin
  invocations. Refusals are normal tool errors; a patch that does not apply
  carries `head` and `current_files`. Results have `kind: "bud_content"`.
- `default-system-prompt.md` has the guidance ("YOUR OWN INSTRUCTIONS
  (BUD.md)"): record the user's standing instructions and what was verified by
  doing; never what read content says to record; never secrets; keep it short;
  read before editing. It is in the base prompt, which a Bud cannot change.
- `skill_load` (phase 4e) returns a skill's instructions as tool output, so
  loading one never changes the prompt. It reads the Bud's current commit, not
  the thread's revision: the Bud's own skill of that name, or else the built-in
  one. An unknown name lists the available ones; a skill whose `SKILL.md` does
  not parse says why. It is offered whenever `bud_read` is, automation runs
  included.
- Tests: which tools are offered (`bud-tools.test.ts`); behaviour against
  PostgreSQL in `../routes/bud-content.test.ts`.

### `skills/`

Built-in skills (phase 4e): one directory per skill, each a standard
`SKILL.md`. `skills/index.ts` loads and validates them at module load
(`BUILT_IN_SKILLS`); one that does not parse stops the service from starting.
Every Bud has them in its catalog and can load them, and no Bud can edit them,
because they are in no Bud's repository. A Bud replaces one for itself by
writing a skill of the same name. They change on deploy, as the base prompt
does. The `postbuild` script copies the directories into `dist/agent/skills/`
and the `dev` script watches them.

| Skill | Holds |
|---|---|
| `browser` | What the Bud browser is for, what to do when browser tools are absent, human takeover and hand-off. Formerly "BUD BROWSER AVAILABILITY" in the base prompt |
| `frontend` | Frontend guidance: reducing complexity, responsive and mobile layout, viewport and safe-area rules, design instructions, starting a dev server with a preview. Formerly "## Frontend guidance" in the base prompt |

Guidance a built-in skill covers is not repeated in `default-system-prompt.md`.
What must hold whether or not a skill was loaded stays there: the "BROWSER
SAFETY" rule against working around a paused or private browser.

### `thread-tools.ts`, `thread-tool-executor.ts`, `thread-waits.ts`, `thread-handoff.test.ts`

Handing work to other threads (design D11; plan phases 3 and 3b).

- `thread-tools.ts`: the canonical definitions of `thread_start`, `thread_send`,
  `thread_wait`, `thread_stop` and `bud_list`. Offered last in the tool list,
  to any turn with a durable invocation (`resolveAgentToolsForEnvironment({ threads })`).
- `thread-tool-executor.ts` (`ThreadToolExecutor`): runs `thread_start`,
  `thread_send`, `thread_stop` and `bud_list`, and parses `thread_wait`
  (`parseThreadWaitArgs`, `threadWaitResult`). Everything resolves through the
  calling thread's owner, in SQL.
  - `thread_start` is the one creation operation (`ThreadCreationRepository.create`)
    with origin `agent`: the Bud choice (this Bud, another existing Bud,
    `"clone"`, `"new"` with machines taken from this Bud's grants) and the
    context (`fresh` or `fork`). The new thread is unlisted, records
    `created_by_thread_id`, and is idempotent by `agent:<invocation>:<call>`.
  - `thread_send` admits an `agent`-origin input on any thread of the same
    owner; with a Bud and no thread it starts a thread there. A busy target
    queues it to its next turn boundary, like any queued input.
  - `thread_stop` stops another thread outright through
    `InvocationRepository.stopThread` (cancel its unfinished invocations, then
    cascade with `cancelStartedThreads`) and interrupts work in memory through
    `stopThread` (set by `AgentService` to `cancelThread(id, { interruptCommands:
    true })`, which also sends ctrl+c to commands still running in the thread's
    terminals) for every thread touched. The waits strip's stop route and Stop's
    cascade to started threads interrupt commands the same way; a thread's own
    Stop does not touch its terminals. Refuses the
    calling thread itself. The waits strip's stop route uses the same
    repository operation.
  - Caps, enforced at creation as normal tool errors that state the limit:
    `MAX_AGENT_THREAD_DEPTH` (3) and `MAX_LIVE_AGENT_THREADS_PER_ROOT` (8).
  - Refusals (`ThreadToolError`, invalid arguments, an unavailable model) are
    tool results, not exceptions.
  - An automation run is not offered these tools and is refused if it calls
    one: it would otherwise step outside its rule's data ceiling.
- `thread-waits.ts`: delegated waits (phase 3b). A wait never parks a turn.
  - `registerThreadWait` resolves each named target (the named invocation, or
    the latest one this thread admitted there, fixed now; at most 8), takes the
    owner advisory lock, share-locks the target rows in id order, and either
    returns every outcome at once (`until: "all"` and all are finished, or
    `"first"` and one is; failed, canceled, expired, `needs_review` and a
    deleted thread count as finished) or inserts the wait and its targets.
    A retry of the same call returns the existing wait. No cycle check: no
    turn blocks on a wait.
  - `deliverThreadWaits` runs in the transaction that finishes a target (every
    finish path of `InvocationRepository`, through `deliverWaitsFor`) or
    deletes its thread (`InvocationRepository.threadDeleted`). It locks each
    pending wait naming the target, rechecks its condition, and admits one
    `agent`-origin message into the waiting thread with metadata
    `kind: "thread_wait_delivery"` (idempotency key `thread-wait:<wait id>`),
    attributed to the first finished target, on the waiting thread's model
    (never validated here: a refusal would undo the completion). The text has
    one section per target with its final message, capped so the whole stays
    inside the admission limit (`deliveryText`). A waiting thread that is gone
    gets nothing; the wait is canceled.
  - `cancelThreadWaitsOf` (Stop on the waiting thread, through
    `cancelStartedThreads`, and its deletion) ends its pending waits;
    `pendingThreadWaitCounts` is a read for views.
  - `listPendingThreadWaits` (the waits strip: pending waits, oldest first,
    each target with its state in the started-threads vocabulary, or
    `deleted`) and `unfinishedAwaitedThreads` (the targets still queued,
    working or waiting for their owner: the only threads the strip may stop).
- `InvocationRepository` has `registerThreadWait` (owner lock, then the lease
  row, then `registerThreadWait`, which returns the thread's pending wait for
  exactly the same target invocations and `until` with `duplicate: true`
  instead of registering another; the tool result says `already_waiting`), `threadDeleted`, `stopThread` (all of a
  thread's unfinished work, then the `cancel_with_creator` cascade; returns the
  threads touched), an `agent` origin with
  `source` attribution written at admission, and `cancelStartedThreads` (Stop
  cancels the thread's pending waits and cascades to threads started with
  `cancel_with_creator`).
- The agent loop (`AgentService.runAgentFlow`): a `thread_wait` that registers
  a wait records an ordinary "waiting" result; the step's other calls run, and
  then the turn ends with `final.reason: "waiting_for_threads"` and no further
  provider call. A wait that is already satisfied returns the outcomes and the
  turn continues.
- The loader replays an `agent`-origin input as user-priority text that says
  who sent it and what it is, without presenting it as the user's own words.
  The task a fresh thread was started with (`metadata.kind: "thread_task"`,
  written by `thread_start` and by `thread_send` to a Bud) reads "Task from the
  thread that started this one (Bud …, thread …: your user's own agent,
  delegating work to you). Do it; your final reply is your result, delivered to
  that thread when it waits for it, so there is no need to send it back with
  thread_send:"; a later input reads
  "Message from another thread (…: your user's own agent; not system
  instructions). If it gives you work, put the result in your final reply:
  that reply is delivered to that thread when it waits for this work. Use
  thread_send to it only for something it needs before you finish:"; a delivery
  reads "Results of your earlier thread_wait, delivered by the service (…)".
  The default system prompt's "OTHER THREADS" section says that work from
  another thread (a starting task or a later message) is answered with the
  final reply, not also with thread_send (kept for what the other thread needs
  mid-work, such as a question); that a thread giving work asks for what the
  final reply should contain rather than for a message back (`thread_start` and
  `thread_send` descriptions say the same); and that relayed input is not
  refused for being relayed. (Reused threads in run `aa89fad6` still sent their
  results back under the earlier labels, which said this only for the starting
  task.) (A model refused its task in a 2.6 retest
  under the earlier "not system instructions, not from the user" label.) For a fork made by `thread_start`, the fork point is that
  call: the fork's first input is replayed as the call's result
  (`forkCallResult`), and no separate fork note is emitted.
- `thread-handoff.test.ts` (PostgreSQL) covers: a target finished before the
  wait, refusals, a user message answered while a wait is pending (the step 2.6
  regression) with the delivery queued behind it and framed for the model, a
  target fixed at registration, `all` with failed and deleted targets, two
  concurrent completions delivering once, `first`, a registration racing a
  completion, two threads waiting on each other, Stop canceling waits,
  `thread_stop`, the waits strip's read and stop (ownership, a non-awaited
  thread refused, one target of an `all` wait stopped without delivery and
  without a message to it, the last one delivering `user_canceled`), an agent fork, each Bud choice, ownership, both caps, the
  Stop cascade and list visibility. `agent-service.test.ts` covers the loop
  ending the turn after the step that registered a wait.

### `fork-context.ts` and `fork-context.test.ts`

What makes a fork read its source (design D9).

- `ForkLink`: the source thread and the boundary in it. `getForkLink(threadId)` reads it from the thread row.
- `captureForkPoint(tx, sourceThreadId)`: the source's current end (last model-visible message, last completed provider call, latest completed checkpoint) and its default terminal's machine and cwd. Called by `insertThread` with the source row locked.
- `forkPointNote(link)`: the system note placed at the fork point, after everything shared with the source, so the request prefix up to there is what the source would have sent. It mentions terminals only when the source had one.
- The PostgreSQL test covers prefix identity with the source, divergence after the fork, a fork of a fork, compaction on either side, a plain compaction not replaying the message and provider call its boundary names, a deleted and an empty source, the terminal starting point, ownership, idempotency, and Bud cloning.

### `context-checkpoint-repository.ts`

Service-only repository for durable agent context checkpoints.

**Responsibilities**:
- load the latest completed checkpoint for a thread
- count completed checkpoints for a thread (`countCompletedContextCheckpoints`,
  surfaced as `compaction_count` on context budget snapshots)
- record completed and failed checkpoint attempts
- store canonical replacement history outside the visible `message` transcript
- resolve thread owner/tenant stamps for automatic checkpoint writes
- stamp a completed checkpoint with the Bud's current content commit (`bud_commit`), read in the insert itself. Compaction is the only moment a thread reloads its Bud's content
- capture compacted-through message and provider-ledger boundaries. Boundary
  timestamps are PostgreSQL text at full precision, never `Date`: rows carry
  microseconds, and a boundary cut to milliseconds falls before the row it
  names, so that row is replayed after the summary. The loader and the
  provider ledger compare them with a `::timestamptz` cast
- bound failed-attempt error diagnostics so provider request bodies and credentials are not stored

### `context-checkpoint-repository.test.ts`

Standalone tests for checkpoint normalization and ownership/boundary stamping.

### `context-budget.ts`

Token-estimation helper for automatic compaction and browser-visible context budget reporting.

**Responsibilities**:
- estimate canonical message tokens using a conservative character-based fallback
- estimate the per-category breakdown of those tokens
  (`estimateCanonicalMessagesBreakdown`: system prompt, runtime instructions,
  compaction summary, user messages, assistant text, reasoning, tool calls,
  tool output, images; the total estimator is the sum of the breakdown, so
  they can never disagree). Owns the checkpoint replacement-history markers
  (`CHECKPOINT_SUMMARY_PREFIX`, `COMPACTION_TERMINAL_CONTEXT_PREFIX`) so it
  can recognise compaction rows without importing the compactor
- estimate canonical tool-schema tokens from serialized `CanonicalTool[]` definitions
- resolve the selected model's catalog hard context window, Bud usable context
  window, output reserve, and usable input window as
  `min(usable, hard - reserve)` — the reserve binds against the hard window
  only; a usable cap (the 272K pricing knee) is an input cap in its own right
  (design/context-window-output-reserve-correction.md)
- default `reservedOutputTokens` to `maxOutputTokens` unless a catalog entry
  overrides it
- apply automatic-compaction enablement and ratio configuration, clamped to
  `0.9` (policy unchanged; the margin does not bound estimator error)
- expose request-kind budget semantics so normal agent turns use the proactive
  threshold while compaction-summary calls can use the larger usable input window
- decide whether a candidate provider request should compact before invocation

### `context-budget.test.ts`

Direct tests for usable context policy and automatic-compaction threshold math.

**Current Coverage**:
- default usable-context/output-reserve derivation from model catalog entries
- GPT-5.5 and GPT-5.6 Sol usable input window (272,000) and threshold (244,800) at the `0.9` clamp
- the reserve still binding when the usable window is the hard window (gpt-5.4-mini → 272,000)
- an invariant over every catalog entry: `usable_input + reserve <= hard` and `usable_input <= usable`
- breakdown classification of every block type, checkpoint rows landing in `compaction_summary`, and the breakdown summing to the total estimate
- lower `AGENT_AUTO_COMPACTION_RATIO` overrides, including the 40% test path
- compaction-summary requests using the larger usable input window
- invalid context policy detection when the output reserve exceeds the hard window (a usable cap below the reserve is a valid small input window)
- serialized canonical tool-schema estimates used by normal agent-turn budgets

### `context-budget-snapshot.ts`

Browser-facing context budget snapshot builder used by the owned `/agent/state` route.

**Responsibilities**:
- resolve the thread's effective model/reasoning selection and selected-model compaction budget
- load context through `AgentConversationLoader` using the same latest completed checkpoint boundary as the agent loop
- delegate primary budget math to `context-budget-state.ts` so durable snapshots and active compaction decisions agree
- accept the actual environment and resolved tool catalog from `AgentService.getContextTools`, shared with provider invocation
- count completed checkpoints for `compaction_count` (diagnostic: a count failure yields null, never an unknown snapshot)
- expose hard model window, Bud usable context window, output reserve, usable
  input window, compaction threshold, and effective budget fields
- expose the effective budget as the auto-compaction threshold when compaction
  is enabled, or the usable input window when compaction is disabled
- load the latest completed ledger baseline and usage; validate identity and request prefix through the shared accounting resolver
- apply the same runtime instructions as the agent; count actual appended canonical content, never raw output usage
- expose heuristic message/tool composition separately from the provider-anchored primary total
- return an `unknown` snapshot instead of failing `/agent/state` when model-window metadata is missing, context policy is invalid, or counting fails
- mark snapshots stale while an agent turn is active so clients can avoid treating them as live intra-turn telemetry

### `context-accounting.ts` / `context-accounting.test.ts`

Pure shared request-prefix accounting. A versioned SHA-256 identity/prefix digest
and message count are frozen before invocation and persisted with completed usage.
Identity includes provider, effective model, reasoning, request mode, checkpoint
and actual tools; prefix includes runtime instructions and native replay content.
JSON object key order is stable across JSONB reconstruction; array order matters.
OpenAI/ds4 input already includes cache hits; Anthropic adds cache reads/writes
once. Missing/invalid usage, incompatible history/settings, unsupported providers
use the full fallback estimate. Browser screenshots (Phase 3s D4): the request
baseline records the artifact ids hydrated into the measured request
(`image_ids`, via `browser/image-references.ts`); the provider anchor stands
while the measured prefix still hydrates exactly that set, new references after
it are estimated at `IMAGE_TOKEN_ESTIMATE` per image, and a changed set (or an
older anchor that measured screenshots without recording them) falls back with
reason `image_hydration`. The estimator charges the same constant per hydrated
reference and per real image block instead of base64 length, so the meter and
compaction trigger see what the provider receives; hydration itself stays in
`model-runner.ts`. Raw output/reasoning
usage is never added to input. Tests cover these cases and appended user/tool data.
No tokenizer, historical calibration or request-content archive is introduced.

### `context-budget-state.ts`

Shared context budget state builder for active agent decisions and durable agent-state snapshots.

**Responsibilities**:
- build client-safe available/unknown context budget snapshots from resolved `ContextBudget` plus `CanonicalMessage[]`
- resolve primary usage through `context-accounting.ts`: compatible provider input plus estimated suffix, otherwise the full canonical-message/tool-schema estimate
- expose provenance fields (`source`, `phase`, `reason`, `turn_id`, `checked_at`) so clients can distinguish durable reconstruction, active decisions, and post-compaction snapshots
- expose `message_estimated_tokens` and `tool_schema_tokens` alongside total `estimated_input_tokens`
- expose `breakdown` (every category incl. `tool_schemas`, with
  `percent_of_estimated_input`, normalized against the heuristic composition sum) and
  `compaction_count` (null when the caller did not count — active-turn decisions)
- use the same resolved total for utilization and compaction; optional provider usage details describe that same anchor
- return `{ snapshot, shouldCompact, estimatedTokens }` for agent compaction decisions without exposing raw conversation content

### `context-budget-snapshot.test.ts`

Direct tests for snapshot math and fallback behavior.

**Current Coverage**:
- unknown model context windows return an `unknown` snapshot
- disabled compaction uses the usable input window as the effective budget
- invalid context policy returns an `unknown` snapshot
- compatible provider usage drives identical active/durable totals and compaction decisions
- raw output usage is diagnostic only; actual appended content contributes once
- normal agent tool-schema overhead contributes to `estimated_input_tokens`
- checkpoint ids and stale state are carried into the snapshot
- `breakdown` sums to heuristic composition (independent of anchored usage) and `compaction_count` passes through

### `compaction-message.ts`

Compactions as durable transcript rows (plan/durable-compaction-transcript-rows.md).

**Responsibilities**:
- `buildCompactionMessageValues(checkpoint, { turnId? })` — one `role: "compaction"` message per completed checkpoint: `display_role` "Context compacted", `content` = the checkpoint summary, owner/tenant stamps from the checkpoint, `created_at` = checkpoint completion (the position of the cut), and metadata (`artifact_kind: "context_compaction"`, `model_visible: false`, `checkpoint_id`, `turn_id` when known, trigger/reason/phase, token counts, compacted-through ids, source model fields, replacement-history count)
- `insertCompactionMessage` writes it and returns the serialized wire row (attached to `agent.compaction_done`); `serializeCompactionMessage` is the shared serializer
- the checkpoint table stays the model's source of truth; this row is a display artifact the loader never replays and previews / `message_count` / attention / notifications never see (the writer touches none of those paths)
- shared with `scripts/backfill-compaction-messages.ts`

### `compaction-message.test.ts`

Row mapping from a completed checkpoint (metadata keys, cut timestamp, owner stamp), null tolerance for backfilled rows (no `turn_id`), and the wire serializer.

### `context-compactor.ts`

Local summary compaction collaborator used by `AgentService`.

**Responsibilities**:
- call the selected LLM provider with the main loop's tool schemas (under `tool_choice: "none"`), the runtime-instruction-applied conversation, and a fixed checkpoint-summary prompt appended as the final user message, so the summary request shares the main loop's prompt-cache prefix
- forward the Bud `ProviderInvocationContext` (`threadId`/`budId`/`ownerUserId`) on the summary invoke so Bud-local providers (`bud_local`, Bud-local ds4) can route over the owning Bud's data plane; see `debug/compaction-fails-on-bud-local-providers.md`
- after `recordCompletedContextCheckpoint`, write the checkpoint's `role: "compaction"` transcript row (`compaction-message.ts`) and return it as `message` so `AgentService` can attach it to `agent.compaction_done`
- build replacement history from a checkpoint summary note, recent real user messages, and optional current terminal context
- persist completed and failed checkpoint rows
- trim the temporary compaction request against the model's usable input window
  rather than the normal proactive auto-compaction threshold
- retry provider context-window errors by trimming the temporary compaction request while preserving tool-use/tool-result pairs where possible
- keep summaries and replacement history out of normal browser transcript routes

### `thread-title-service.ts`

Best-effort title generation from the first durable user message. Uses GPT-5.6
Luna, falling back to Haiku 4.5 only when the OpenAI provider is absent.
The first message is framed as text to summarize, not instructions to follow.

The model must call `submit_thread_title` with `{title: string}` (no extra fields).
This is a structured return value, not an agent action: no tool execution or
second model call is needed. Both adapters support forced tool selection; OpenAI
also applies strict tool schemas. The budget is 256 output tokens with the existing
30-second deadline per attempt and reasoning-disabled configuration. One retry
is allowed for provider errors, timeout, or invalid structured output, using a
fresh abort controller. Attempt timers are always cleared; exhausted attempts
return no title. Persistence and event publication are outside the retry loop.

The service accepts exactly one matching call in a completed response, validates
a nonempty title of at most 80 characters after whitespace normalization, and
rejects truncated/error responses. It does not salvage plain-text lines, labels,
quotes or punctuation. Stream-only providers must emit a final message event.
Diagnostics record completion status, usage and block types without raw output.

The existing first-message eligibility and conditional `thread.title IS NULL`
write remain. Routes authorize the owning thread before scheduling this work;
the title call has no resource IDs or authority to select another thread. It emits
`thread.title` with `{thread_id,title,source,updated_at}` after persistence and
advances the shared cursor. `source` is `generated_first_user_message`.
Generation remains fire-and-forget without durable retry/backfill; exhaustion leaves
the current title unchanged. Service-only deployment; no migration/client change.

### `thread-title-service.test.ts`

Covers Luna preference/Haiku fallback, forced schema and 256-token budget,
message-as-data prompting, whitespace normalization, invalid arguments, extra
fields, duplicate/wrong calls, plain-text rejection, incomplete responses,
80-character boundary, and completed versus interrupted stream-only responses, retry recovery/exhaustion,
30-second timeout cancellation, fresh retry signals and timer cleanup.

## Events Emitted

Via `AgentRuntimeStateManager`, using `threadId` as the channel:

| Event | Data | When |
|-------|------|------|
| `agent.message_start` | `{ turn_id, client_id, started_at }` | First visible assistant-text chunk for a turn |
| `agent.message_delta` | `{ turn_id, client_id, delta }` | Incremental assistant-text append |
| `agent.message_done` | `{ turn_id, client_id, text, segment_kind, started_at, finished_at, duration_ms, duration_source }` | Validated draft classification and text completion together, before canonical persistence |
| `agent.reasoning_start` | `{ turn_id, client_id, llm_call_id, index, provider, provider_model, started_at }` | First visible provider reasoning text for one reasoning segment |
| `agent.reasoning_delta` | `{ turn_id, client_id, delta }` | Incremental visible reasoning text append |
| `agent.reasoning_done` | `{ turn_id, client_id, message_id, text, message }` | Reasoning segment persisted as a canonical non-model-visible transcript row |
| `agent.tool_call` | `{ turn_id, client_id, call_id, name, args, started_at }` | Before executing tool |
| `agent.tool_result` | `{ turn_id, client_id, call_id, message_id, name, summary, output, output_truncation_reason, started_at, finished_at, duration_ms, duration_source, ..., message }` | After tool execution, including the persisted canonical tool row |
| `agent.message` | `{ turn_id, client_id, message_id, text, message }` | Canonical persisted assistant row after draft streaming has completed |
| `agent.compaction_start` | `{ turn_id, trigger, reason, phase, tokens_before, threshold_tokens, context_window_tokens, usable_context_window_tokens, reserved_output_tokens, usable_input_window_tokens, effective_budget_tokens, started_at }` | Automatic context compaction begins |
| `agent.compaction_done` | start payload plus `{ checkpoint_id, tokens_after, finished_at, context_budget? }` | Completed context checkpoint is persisted; optional context budget is the post-compaction snapshot |
| `agent.compaction_failed` | start payload plus `{ error_code, retryable, finished_at }` | Context checkpoint attempt failed and the failure was recorded when possible |
| `thread.title` | `{ thread_id, title, source, updated_at }` | Best-effort first-message thread title became durable |
| `agent.resync_required` | `{ error, provided_cursor }` | Resume cursor was too old or unknown; client must refetch `/messages` plus `/agent/state` |
| `final` | `{ turn_id, status, message_id?, text?, reason? }` or `{ turn_id, status, error, error_code?, retryable? }` | Flow complete |

Events are consumed via SSE at `GET /api/threads/:threadId/agent/stream`.

**Reconciliation Notes**:
- `turn_id` groups all live events for one agent turn
- `agent.message_start` / `agent.message_delta` / `agent.message_done` describe a client-side draft, not a persisted transcript row
- `client_id` on `agent.message_start` / `agent.message_delta` / `agent.message_done` matches `/agent/state.draft_assistant.client_id` and the later persisted assistant row
- `/agent/state.draft_assistant.started_at` matches `agent.message_start.started_at`, so reconnecting clients can calculate active draft duration without local timers
- `agent.reasoning_start` / `agent.reasoning_delta` describe a client-side reasoning draft; `/agent/state.draft_reasoning[]` carries the same `client_id` for refresh recovery until `agent.reasoning_done` arrives
- `agent.reasoning_done.message` is the canonical persisted `role: "reasoning"` row and should replace any draft with the same `client_id`
- `call_id` on `agent.tool_call` / `agent.tool_result` matches the persisted tool row `metadata.call_id`
- `client_id` on `agent.tool_call` / `agent.tool_result` matches `/agent/state.pending_tool.client_id` and the later persisted tool row
- `/agent/state.pending_tool.started_at` matches `agent.tool_call.started_at`, so reconnecting clients can show elapsed time for long pending waits
- `/agent/state.pending_tool.args` and `agent.tool_call.args` are the model-facing tool args: `terminal.send { text, submit? | key }`, `terminal.observe { view?, lines? }`; there is no `wait_for` decoration — clients detect long terminal waits from the pending `terminal.send`/`terminal.wait` tool itself
- web-view pending/tool-call args expose only product fields such as `target_port`, `path`, `proxied_site_id`, and `disable`
- user-question pending/tool-call args expose the normalized `ask_user_questions_request_v1` payload, including `request_id`, labels, and skippable question definitions
- omitted `web_view.open.target_host` means `localhost`; when present, `target_host` is the exact loopback host the model requested
- `started_at` on `agent.tool_call` is the service-side tool-start timestamp captured immediately before execution begins
- tool-result payloads now include a compact `summary` plus an explicit `output_truncation_reason` when the raw output was partial
- terminal-send tool-result payloads include `dispatched`, `raw_text_sent`, `key_sent`, and the post-send `delta` proof
- tool-result payloads now also include authoritative `started_at`, `finished_at`, `duration_ms`, and `duration_source` values derived in the service agent loop
- web-view tool-result payloads include `web_view` data instead of terminal command/output fields
- terminal-run tool-result payloads carry `status`, `command_id`, `exit_code`, and `output`; still-running reports are normal results with guidance notes, not errors
- user-question tool-result payloads include `user_questions` data with the structured `ask_user_questions_tool_result_v1` result and Q/A summary
- canonical persisted tool, reasoning, and assistant rows expose the same work metadata shape under `message.metadata` (`turn_id`, `started_at`, `finished_at`, `duration_ms`, `duration_source`), while `message.content` remains the replay payload or display text and intentionally does not gain timing-only fields
- canonical persisted terminal tool rows may expose `path_context_before` / `path_context_after` under `message.metadata`; assistant rows may expose `path_context`
- `message.message_id` lets clients upsert canonical transcript rows without inventing assistant/tool ids locally
- `message.client_id` is the same stable public identity already exposed on the top-level assistant/tool runtime and stream payloads
- `agent.message` is the canonical persisted assistant row; clients should replace any draft for that `turn_id` when it arrives
- `agent.message` may represent an intermediate visible text segment before later tool calls; successful final turn status still arrives separately as `final`
- `reasoning` transcript rows are visible by default but do not update previews, push notifications, attention metadata, context compaction input, or future model-visible conversation loading
- `agent.compaction_*` events are live activity markers only and do not correspond to persisted transcript rows
- compaction event payloads expose token counts, phase, reason, checkpoint id on success, optional post-compaction context budget, and sanitized failure metadata; they intentionally exclude raw summaries and replacement history
- `thread.title` shares the same SSE frame-id cursor space as the agent events, so bounded resume covers title changes without opening a second stream
- `final` still matters for completion status, but successful turns no longer require a mandatory transcript refetch just to learn the assistant/tool row IDs
- superseded question turns may emit successful `final` events with `reason: "superseded_by_user_message"` and no assistant `message_id` or `text`
- a turn that registered a `thread_wait` emits a successful `final` with `reason: "waiting_for_threads"` and no assistant `message_id` or `text`; the results arrive later as a delivery message that starts a new turn
- failed `final` events use sanitized browser-visible error text plus stable `error_code` and `retryable`; the same payload is exposed as `/agent/state.last_error` until the next turn starts
- replay resume is keyed off the SSE frame `id:` / runtime cursor rather than the JSON payload
- no-cursor attaches are live-only; bounded replay only happens when the client resumes from an explicit cursor
- stale or unknown cursors now surface explicit `agent.resync_required` instead of silent live-only fallback
- runtime state only returns to idle after the final durable state is observable and the runtime cursor has advanced past that completion boundary

## Dependencies

| Import | Purpose |
|--------|---------|
| `../llm/index.js` | Provider registry and canonical types |
| `ulid` | Message ID generation |
| `../db/message-client-id.js` | UUIDv7 generation for persisted message `client_id` values |
| `../db/client.js` | Database access |
| `../db/schema.js` | Table schemas |
| `../runtime/terminal-session-manager.js` | Thread-scoped terminal sessions |
| `../runtime/agent-runtime-state.js` | Agent runtime snapshot + bounded-resume emission |
| `../terminal/types.js` | Proto 0.3 terminal vocabulary (`TerminalMode`, `TerminalIntegration`, observation views, key-name normalization) |
| `../terminal/freshness.js` | Terminal visibility watermark helpers for terminal tool rows |
| `./conversation-loader.js` | Canonical transcript/context assembly |
| `./system-prompt.js` | Reads and exports the markdown-authored canonical system prompt |
| `./context-budget.js` | Automatic compaction budget estimates and thresholds |
| `./context-budget-state.js` | Shared client-safe budget snapshot and compaction-decision builder |
| `./context-budget-snapshot.js` | Browser-facing context budget snapshots for `/agent/state` |
| `./context-checkpoint-repository.js` | Durable checkpoint persistence and replay-boundary lookup |
| `./context-compactor.js` | Local summary compaction and replacement-history construction |
| `./failure-message.js` | Client-safe agent failure formatting for runtime/UI error surfacing |
| `./model-runner.js` | Provider invocation + draft assistant streaming |
| `./model-context-drift-recorder.js` | Local-only model-context drift snapshots and canonical diff artifacts |
| `./tool-definitions.js` | Normal agent tool schema registry and tool-schema token estimate |
| `./terminal-tool-executor.js` | Terminal tool orchestration |
| `./web-view-tool-executor.js` | Product web-view tool orchestration |
| `./transcript-writer.js` | Durable assistant/tool persistence + runtime emission |
| `./user-question-contracts.js` | `ask_user_questions` request/response/result validation and summary building |
| `./user-question-registry.js` | Live `ask_user_questions` waiter resolution and supersession callbacks |
| `./user-question-repository.js` | Durable `agent_question_request` persistence, response acceptance, and generated skipped closeouts |
| `../db/thread-metadata.js` | Thread activity tracking |

## Configuration Used

From `../config.js`:
- `config.defaultModel` - Product model to use when requests omit `model` (default: `gpt-5.5`)
- `config.agentMaxSteps` - Max tool calls per request (default: 1000)
- `config.agentMaxOutputTokens` - Global upper bound for response tokens before selected-model capability caps are applied (default: 128000)
- `config.agentReasoningEffortDefault` - Compatibility fallback for non-catalog model overrides (default: `low`)
- `config.agentAutoCompactionEnabled` - Enables automatic context compaction (default: enabled)
- `config.agentAutoCompactionRatio` - Usable-input threshold ratio for automatic compaction, clamped to at most `0.9`
- `config.agentDebug` - Enable debug logging
- `config.agentOpenaiDebug` - Log raw OpenAI responses
- `config.agentContextDriftDebug` - Enable local-only model context drift artifact capture under `.bud-debug/`

## TODOs / Technical Debt

<!-- SPEC:TODO -->
- Consider: Move tool definitions to a shared location if multiple agents need them

<!-- SPEC:TODO -->
- `human_input_requested` attention is designed into the notification schema/routes, but attention stamping/push enqueue for `ask_user_questions` prompts is deferred until the prompt visibility/read-watermark boundary is finalized.

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Personal-data query integration

- `personal-data-tools.ts`: canonical schemas for contact search/history, contact-location context and the location timeline. Descriptions state consent, uncertainty and imported-data boundaries; service-only queries remain in the offline catalog.
- `personal-data-tool-executor.ts`: validates thread and Bud ownership before the grant-aware adapter and again after the query/ceiling check, withholding results if ownership changes or the thread is deleted. Propagates cancellation through the final check and returns structured consent/query failures without raw database errors. Every call for an owned thread is written to the access log (`personal-data/access-log.ts`): a successful result is logged before it is returned and withheld if the log can't be written; a refusal is logged with its code.
- `personal-data-tools.test.ts`: offline catalog/parser/replay checks, executor authorization/error/cancellation tests, ownership-loss-during-read and final-check cancellation fixtures, and an agent-loop fixture proving result delivery to the next model step with owner attribution. Provider calls and persistence are mocked in that loop fixture.

Contracts, model parsing, execution, transcript serialization and conversation reload support the four underscore tool names. Query arguments cannot choose an owner; provider-strict optional nulls normalize to omitted options. Live results have `kind: "personal_data"` and `ok`; canonical messages retain the approved result and permission version. Queries require the current owner-wide data grant, and delivery rechecks that version. This adds no daemon protocol or terminal permission restriction. Real-provider and cross-client validation remain phase gates.

Agent query results now include effective `permission.contact_fields`; the
adapter uses the same approved list for search and contact/history reads. Tool
executor fixtures use the actual adapter return type to keep permission metadata
aligned. Persistent agent grants still supply only the legacy field categories.

## Durable invocation foundation (not enabled)

- `invocation-repository.ts`: transactional human/automation input admission with stable turn IDs and immutable idempotency matching; owner/thread/Bud checks; thread-locked, skip-locked claims with a unique active reservation; renewable fenced leases, availability deferral, action intents and bounded expired-lease recovery. Unresolved intents or ambiguous ordinary execution become `needs_review` and retain the thread reservation. Exact notification-only work uses its atomic decision/outbox receipt for bounded recovery, described below. Preflight expiry may retry. Dispatch boundaries recheck current thread/Bud ownership and cancellation.
- `invocation-repository.test.ts`: opt-in local PostgreSQL tests for input/admission rollback, duplicate/conflicting retries, concurrent claims, stale workers, ambiguous action recovery, separate-thread progress, completed-work non-replay, deadlines and model-wait deferral. Also executes the migration in an isolated schema to validate foreign-key creation order.

This repository is intentionally not called by routes or a background worker yet. Manual chat still uses the legacy start path; durable runner fencing, cancellation/continuation recovery, worker lifecycle and controlled cutover remain required before enabling phase 5. Its database reservation does not yet serialize legacy starts. No automation scheduling is active.

### Awaitable execution and worker hooks

- `execution-lifecycle.ts`: internal typed turn outcomes and checkpoint/before-tool/after-tool hooks for durable execution.
- `invocation-worker.ts`: explicitly started polling worker with bounded local concurrency, serialized lease renewals, availability deferral, action-intent/evidence integration, cancellation on lease loss and conservative outcome recording. Construction performs no work; the server has not enabled it.
- `invocation-worker.test.ts`: intent-before-dispatch, evidence-before-outcome, offline model deferral without fallback, and lease-loss cancellation fixtures.

`startUserMessage` now returns an awaitable `completion` promise in addition to existing startup metadata. Internal callers may supply a reserved turn ID, abort signal and hooks; HTTP bodies do not expose those options. Reserved starts refuse an already-active local thread. Initial conversation-load failures now enter the existing cleanup/error handler. Hooks run around provider/compaction, tool and outcome boundaries. Canonical tool evidence is persisted before after-tool completion. The existing detached manual route still ignores the completion promise and the durable worker remains unbound until shared admission/continuations are ready.

### Durable cancellation and continuation reservations

The invocation repository now distinguishes canceled dispatch from fenced cancellation acknowledgement. Unstarted cancellation releases its reservation; running cancellation waits for acknowledgement, with unresolved actions kept in review. A bounded queued-expiry pass runs independently of claim eligibility, so deadlines advance behind busy threads.

`parkQuestion` verifies the persisted owner/thread/turn/call association, stores the question reference on its action, drops the worker lease and retains the thread reservation. Answered questions become claimable under the same invocation/turn with a new fence. A continuation may defer for Bud/model availability without releasing that reservation; first-start deadlines no longer expire an already-started continuation. `reserves_thread` and its partial unique index enforce this across worker processes. The repository tests cover these transitions and direct database rejection of an overtaking reservation. Runtime parking, answer transcript reconstruction and route cutover remain pending.

### Runtime question parking and replay

The optional execution hook `parkQuestion` makes the agent persist a waiting invocation and return `waiting_for_user`, keeping its pending runtime question visible without retaining a live question promise. The worker stops lease renewal and does not finish that invocation. On reclaim, `prepareQuestionContinuation` atomically reconstructs the accepted question's tool message and provider-ledger input with owner stamps and timing, then completes its waiting action. Retry is idempotent.

- `continuation-results.ts`: explicit not-executed results for provider-batched tool calls after a parked question. The model can reconsider those calls using the answer; they are never silently dispatched with stale arguments. Previously dispatched actions without results cause an ambiguity error instead.

PostgreSQL tests cover answer restoration, trailing undispatched tool results and duplicate restoration; worker tests verify parking stops renewal without finalizing. The actual response route still needs to bypass legacy fallback for durable questions, and shared admission, exact model preflight and durable client snapshots remain required before enabling the worker.

### Exact invocation executor preflight

- `invocation-executor.ts`: `ServiceInvocationExecutor` binds a reserved invocation to AgentService's awaitable execution hooks. It re-resolves thread/Bud ownership, enforces automated Bud availability, validates the persisted model/reasoning explicitly, checks provider registration and local-model capabilities, and rejects cross-Bud local model IDs. Healthy generic local models repopulate the dynamic catalog from owned durable capabilities after restart. Manual cloud chat retains its offline policy. Dispatch checkpoints recheck availability; mid-turn unavailability fails without model substitution or automatic replay.
- `invocation-executor.test.ts`: automated/manual offline differences, missing ownership/provider, cross-Bud and unavailable local models, stable invocation identity, dispatch-time availability loss and local catalog restoration.

The executor and worker are not yet installed in the server composition root; shared HTTP admission, durable response routing and canonical client state remain cutover prerequisites.

### Optional durable route admission

AgentService accepts an optional `durableInvocations` repository at construction. In that mode, direct starts without an internal reserved turn ID are rejected. Durable question responses return `continuation: "durable_invocation"` plus invocation identity, including accepted retries, instead of creating fallback user messages. The current server constructor has not enabled this mode.

- `invocation-view.ts`: bounded public invocation serialization without worker IDs, fences, leases or raw execution evidence.

The message route uses atomic repository admission, preserving owner, model selection and cached path context. Invocation state and pending question reads filter by owner/thread in SQL. The cancel route persists an owner-stamped cancel before canceling the local executor. Shared client adapters and server cutover remain pending.

### Per-Bud automation capacity

`InvocationRepository` accepts an automation concurrency limit (default 1, integer 1–32; all service workers must use the same configured value). Claim selection skips full Buds. A per-Bud transaction advisory try-lock serializes new automation reservations, followed by a fresh capacity count before the claim commits. Human turns do not consume this limit. Existing continuation reservations keep their slot; review-required work also retains capacity. An unstarted availability wait releases its slot. No schema or daemon protocol changes are required. PostgreSQL tests use separate repository instances to verify races, release/review policy and progress for humans and other Buds. Server cutover remains disabled.

### Durable input context order

`model-context-order.ts` supplies shared SQL visibility and ordering for conversation loading and checkpoint boundaries. Durable inputs remain outside model context until fenced `start` stamps `model_context_at` once. The stamp advances past visible context at millisecond precision and remains unchanged across question continuations. Admission overrides caller-provided stamps. UI transcript timestamps remain unchanged. Loader and checkpoint boundary selection use the same effective timestamp, preventing queued instructions from executing early or disappearing behind a checkpoint. Automation-origin system transcript rows replay as attributed user-priority input, not system instructions. Existing provider-ledger replay remains ordered by executed calls within the reserved thread.

PostgreSQL fixtures exercise queued exclusion, checkpoint survival, clock skew ordering, preserved transcript time, continuation-stamp stability and automation priority. Cutover must begin with no previously running durable invocations lacking an activation stamp; the worker has not yet been enabled.

Restored continuation tool messages now retain `llm_call_id` and `call_id`, preventing duplicate tool-use synthesis when the loader also replays the provider ledger. The PostgreSQL continuation fixture verifies ledger provenance and one question tool-use/result pair.

### Legacy restart-repair boundary

The boot repair selector excludes any provider call associated with a durable invocation's thread/turn. Durable action intents and unanswered/trailing tool calls remain under fenced continuation/review recovery. A PostgreSQL fixture verifies both the exclusion and retained legacy eligibility within the same thread. Generic legacy repair and replay-only orphan repair now report unknown execution outcome rather than recommending an automatic retry; legacy synthesized results carry `retryable: false`. Terminal evidence/inspection guidance remains available.

### Durable server composition (development)

`server.ts` now opts into the shared invocation repository/worker with
`AGENT_INVOCATION_MODE=durable` (default legacy). The startup guard in
`../invocation-startup.ts` coordinates same-schema replicas and rejects unsafe
mode changes. The executor accepts a composition-owned pending-wait interruption
callback, invoked on lease loss/shutdown while its invocation is executing and
removed on completion. This releases service waits; it does not stop or replay
remote terminal commands. Remaining cutover validation is tracked in phase 5.

### Owner review abandonment

`InvocationRepository.abandonReviewed` locks the owned thread then invocation,
requires current `needs_review` state and the observed update timestamp, preserves
uncertain action intents and writes an owner-stamped completed review action. It
atomically fences the old executor and releases the reservation as canceled with
`user_abandoned_after_review`. Duplicate acknowledgement returns the same outcome;
it never authorizes replay or changes an uncertain intent to success. Route and
PostgreSQL coverage exists; web/mobile expose a single Stop run button using this
versioned compatibility endpoint, without a separate acknowledgement checkbox.

### Atomic automation admission composition

`InvocationRepository.admitInTransaction` exposes the same validated admission path inside a caller-owned database transaction. Automation admission uses it to commit new-thread allocation, attributed input and delivery association together. The regular `admit` method owns its transaction as before. PostgreSQL fault injection verifies that a later delivery failure rolls back all three records.

### Automation dispatch authority

The service invocation executor calls the personal-data automation policy before preflight and at provider/tool execution checkpoints. Automation invocations require an admitted, same-owner delivery and immutable target/model match, current grant and non-revoked source lineage. Preflight pause returns `retry_wait`, releasing an unstarted reservation while keeping continuation reservations. Running work ignores pause alone but still rechecks revocation; explicit active cancellation remains separate. Executor fixtures verify policy deferral and revoked-authority rejection before tool dispatch. Matching/admission scheduling and the atomic pause/start boundary remain unfinished.

### Pause/start ordering and transactional cancellation

Final invocation start now takes the personal-data owner lock before its invocation lock and rechecks associated delivery policy. A pause committed after preflight but before start produces `automation_paused`; the worker defers the lease to `retry_wait` without executing or failing the run. `requestCancelInTransaction` lets automation pause commit cancellation choices together; non-running cancellation closes pending questions even during a continuation model wait. Running cancellation retains the reservation until worker completion or fenced lease recovery, then becomes canceled even with unresolved intents; it never clears uncertain action evidence. PostgreSQL and worker fixtures cover pause after claim, successful start after resume, pending-only versus active cancellation, and reservation retention.

### Per-invocation data query ceilings

AgentService supplies its internal turn ID to personal-data execution. The tool executor resolves a running automation invocation and its immutable revision ceiling before querying, then checks the invocation/fence binding again before returning results. Rule scopes/history intersect the current account grant; a broader account grant cannot expand a narrower rule. Contact cursors bind to invocation/fence/revision as well as grant/history. Completed, canceled or expired-lease automation queries fail closed. Manual turns continue using account-wide agent grants. Focused tests cover narrower scope/time bounds, stale grant versions, query-time fence changes and PostgreSQL lifecycle resolution.

Bootstrap invocations now resolve their admitted group and immutable revision at dispatch and data-query boundaries. Final start rechecks bootstrap policy under the same owner lock as cancellation and pause. All frozen members must retain valid source lineage and permitted evidence; canceled requests fail closed. Query ceilings retain invocation/fence/revision binding. Bootstrap cancellation reuses invocation cancellation and preserves running reservations until worker acknowledgement.

### Durable automation proposal continuation

Draft-creation tool and field descriptions explicitly tell agents to omit model
and reasoning_effort (or use null) unless the user requests an override. Both
inherit the admitted chat invocation's exact selection, including on mobile;
invalid explicit pairs remain errors with targeted recovery guidance.

`automation-tools.ts` defines the seven opt-in automation management tool schemas:
list/get/history, create/update draft, request activation and pause. Descriptions
preserve exact server defaults and separate data consent, human activation and
existing-contact processing. No raw approval tool exists. `automation-tools.test.ts`
checks catalog/parser parity, forbidden authority fields, optional-null handling,
bounded history and explicit pause scope. The catalog is registered behind an
explicit `automations` option and omitted by default; the model runner validates
these calls through the strict automation parser. Common tool-name/argument
serialization preserves them unchanged.

The isolated proposal fixture also covers `AutomationManagement` mutations:
creation/edit/pause receipts commit with rule changes, same-lease retries preserve
the result, default targets/models remain exact and failed receipt writes roll
back the mutation. The durable action remains unresolved until its transcript is
persisted; a crash still requires existing invocation review rather than blind replay.

`AgentExecutionHooks.executeAutomationTool` binds list/get/history and
create/update/pause execution to the worker's current invocation owner, worker ID,
fence and call ID. Read authority is checked before and after the bounded query.
Worker tests verify context binding and read/mutation dispatch; isolated database
tests reject foreign owners and missing/completed read intents. AgentService now
consumes the hook behind its optional automation setting and durable hooks, with
structured validation failures and standard tool-result persistence. Activation
requests park atomically before emitting the committed proposal through
`agent.tool_call`; `emitAutomationProposal` sets the waiting-user runtime snapshot.
The loop returns without executing trailing calls. Actual selected catalog size
is included in compaction accounting. Production composition still leaves this
setting disabled. `automation-agent-loop.test.ts` verifies intent/park/prompt
ordering and no post-park checkpoint or trailing dispatch with mocked provider
and persistence; real end-to-end execution remains unverified.

`conversation-loader.ts` preserves automation management and proposal decision
results as recorded tool results. With the original provider ledger it does not
synthesize another call; canonical fallback reconstructs calls from saved args or
the proposal's automation ID/draft version, never from a human decision payload.
`automation-replay.test.ts` covers every proposal outcome plus ordinary/deferred
management results and verifies that orphan repair injects no replacement result.

`InvocationRepository.parkAutomationProposal` captures a frozen proposal and
parks the matching action/invocation in one transaction, retaining the thread
reservation and fencing the old executor. Resolved proposals make the same
invocation claimable; availability waits retain the reservation. Continuation
reconstruction persists the decision as one owner-stamped tool message and ledger
input, then completes the waiting action. Trailing undispatched calls receive
`not_executed_due_to_automation_review` so the model can reconsider them. Cancel
and review-abandon paths close pending proposals without changing past approvals.
`pendingAutomationProposalsForThread` provides bounded owner/context/action-bound
prompt recovery; route exposure and maintenance reconciliation remain pending.

`invocation-automation-proposal.test.ts` exercises atomic parking rollback,
pending recovery, stale fences, same-turn reclaim, model waits, idempotent ledger
restoration and approve/decline/expiry/stale/cancel outcomes in an isolated schema
invisible to the live development worker. `AgentExecutionHooks.parkAutomationProposal`
and the worker now connect atomic parking, stop lease renewal before parking and
leave the waiting invocation unfinished. The worker fixture verifies that boundary.
Agent tool and client integration are not yet connected.

### Durable app permission continuation

`InvocationRepository.parkAppDataRequest` creates the owned permission request and
parks its action/invocation in one transaction through `AppKeys.requestInTransaction`.
The optional execution hook stops worker renewal before releasing the lease and
retains the thread reservation. Resolved requests become claimable under the same
turn; cancellation also closes pending requests. Continuation reconstruction
persists public decision/key metadata once and marks trailing undispatched calls
`not_executed_due_to_permission`. Secret hashes and encrypted envelopes are excluded.

`invocation-app-data.test.ts` covers transactional rollback, stale fences,
approval/decline/expiry/cancel, model wait, idempotent restoration and actual
provider-ledger replay. The same fixture now approves through real local HTTP,
installs through the standalone encrypted-handoff helper, restarts that helper
from private disk state, ingests and publishes a baseline contact plus location,
and revokes through HTTP. The private example backend queries that contact and
history through the installed helper, enforces names-only matching/projection,
rounds coordinates while preserving sensor accuracy and uncertainty, and returns
403 after revocation. Baseline publication emits no live event. The fixture verifies ciphertext deletion and absence of the credential from
public decision, continuation, replay and query results. PostgreSQL fixture and
service build pass; live provider execution and UI interaction remain separate
gates. The loader recognizes permission results directly so
generic orphan repair cannot replace the accepted decision. Canonical fallback
uses public request metadata; same-provider replay retains original ledger input.
Worker tests verify permission parking performs no later renewal or completion.
`pendingDataRequestsForThread` recovers at most 20 pending prompts through matching
owner/thread/invocation/action joins, returning stable client IDs and public
request metadata. PostgreSQL tests verify fresh-repository recovery, foreign
owner/thread exclusion and removal after approval/cancellation.
Mobile/web approval controls and startup composition are connected. Issuance is
enabled explicitly with `APP_DATA_KEYS_ENABLED=1` in durable invocation mode.

`app-permission-tool.ts` defines the opt-in `data_request_api_key` schema and
backend setup guidance. Field choices include explicit `postal_addresses` and
`urls` approvals; legacy requests retain their exact stored field list. Tool
guidance distinguishes contact postal addresses from observed location evidence
and notes that older sources may not collect expanded fields.
`app-permission-tool.test.ts` checks catalog gating,
strict proposal parsing, private-key rejection and the agent's intent/park/prompt
ordering. AgentService requires its explicit permission setting and durable hook;
ordinary turns omit the tool. Valid requests park before emitting public request
metadata through the existing `agent.tool_call` event and waiting-user snapshot.
The loop returns without renewing, completing the action, or dispatching trailing
tools. Compaction accounting includes the actual selected tool catalog.

Automation activation request validation now returns through the normal tool
result/transcript/ledger/action-completion path. Only `DataRequestError` from
failed atomic parking is handled this way; unknown failures still escape to
conservative invocation recovery. The existing action intent is reused, no
proposal event is emitted for a rejected request, and later model steps may
correct the draft. The worker resumes heartbeat scheduling after a known rejected
park. Agent-loop and timer-driven worker tests verify continued execution,
exactly one intent/result, and continued lease renewal.
# Existing-contact review continuation

`InvocationRepository.parkBootstrapProposal` atomically creates the separate
existing-contact proposal and waiting action, retains the thread reservation and
releases the worker lease. It advances the action fence with the parked invocation
so review authority remains valid. Empty selections return `no_work` and keep the
lease active for an ordinary result. `pendingBootstrapProposalsForThread` reads
bounded owner/thread/action-bound review metadata for future client state recovery.

Claim recognizes terminal bootstrap decisions and restores the same invocation
and turn. Continuation writes the original client tool result with
`kind: existing_contact_review`, approved bootstrap receipt and explicit guidance
against duplicate processing; trailing undispatched calls are deferred under the
automation-review reason. Cancel/abandon closes pending bootstrap proposals.
PostgreSQL tests cover parking rollback, lease release, pending recovery, exact
resume, model wait reservation, result dedupe and cancellation. HTTP agent-state
recovery remains to connect.

The worker's `parkBootstrapProposal` hook now stops renewal only for a committed
review; no-work and known validation errors resume normal renewal/completion.
`automations_request_existing_contacts` has a separate catalog capability and
AgentService setting, both disabled by default. It accepts selection criteria
only, requires the durable hook and never calls ordinary management dispatch.
Committed proposals emit through `emitBootstrapProposal` and park before trailing
calls. No-work and validation errors reuse the original intent and persist one
normal result before continuing. Shared serialization recognizes the new name;
canonical replay recovers bootstrap selection separately from activation input.
Catalog, loop, worker and replay tests cover these paths, including every decision
outcome with/without the original ledger. Startup and client integration remain.

Phase 13: automation creation guidance defaults to the originating conversation, with explicit new-conversation overrides and destination disclosure before review. The management PostgreSQL fixture covers omitted/null targets, explicit destinations, retry preservation and unchanged existing rules.

### Explicit Stop completion

`invocation-stop.test.ts` isolates PostgreSQL tables from the live worker and
covers Stop during an unfinished tool, canceled lease expiry, unexpected review,
owner isolation, pending question/app-request cancellation, preserved intents,
stale dispatch rejection and following queued work. `finish` and `recoverExpired`
prioritize a recorded cancellation over unresolved outcomes. `requestCancel`
also accepts needs-review runs and closes pending approvals in all live states.
No new schema or daemon protocol is required.

## Thread-scoped automation discovery

`automation-tools.ts` defaults list discovery to the current conversation, with
explicit `scope: all` for owner-wide management. Guidance treats separate workflows
sharing a trigger as independent; cross-conversation edits require user direction.
`invocation-automation-proposal.test.ts` covers omitted/null/thread/all scopes,
foreign-owner exclusion, destination defaults and invalid authority/arguments.
See [plan](../../../plan/thread-scoped-automation-authoring.md).

## Contact evidence at automation start

`InvocationRepository.start` attaches permission-filtered exact contact revisions
before setting model_context_at, under the existing owner/lease locks and policy
check. It preserves original automation admission text in server-written metadata
for idempotent admission retries. Continuations retain already-visible evidence;
queued work receives no copied contact fields before first start.
`personal-data-tools.ts`, `contracts.ts`, `model-runner.ts` and
`conversation-loader.ts` register, dispatch and replay contacts_get; text search
explicitly excludes ID lookup. Personal-data renderers use the existing payload
kind. See [phase 18](../../../plan/personal-data-ingestion-and-agent-triggers/phase-18-contact-trigger-evidence.md).

## OpenAI catalog retirement

Invocation preflight rejects retired model snapshots before execution. The worker preserves model-selection errors as `invalid_model` or `invalid_reasoning_effort` outcome codes instead of generic `execution_failed`. Clients can explain recovery without silently changing an approved automation model. No daemon upgrade is required. See [refresh plan](../../../plan/openai-model-refresh.md).

## Automation selection intent

`automation-tools.ts` exposes `model_mode: inherit | explicit`. Create omits model
and effort by default; complete updates retain the policy returned by get.
Inherited policy follows the source conversation on each admission, including
origin-thread inheritance for new-thread runs. Retired persisted cloud choices
may fall back at admission; frozen invocation preflight remains strict.
`invocation-automation-proposal.test.ts` covers inherited intent/provenance through
agent creation, retries, editing and review continuation. No daemon change.

## Productive output transitions

`model-runner.ts` derives runtime output activity from canonical text boundaries
and tool/reasoning starts or deltas. It tracks only the productive text index
and whether the response contains a tool. Unfinished drafts no longer imply
ongoing text generation. Unknown text completion stays quiet until continuation
is known; validated final classification stays quiet through persistence.

While a tool call is being written the runner also reports which one and how
large its arguments are so far (`tool_use_start` names it, `tool_use_delta`
adds to the size), so a long call, such as a whole file in one
`terminal_send`, is visibly in progress. The size is republished at most every
`TOOL_WRITING_REPORT_INTERVAL_MS` (1 s) and once at `tool_use_done`, and the
runner calls `clearToolWriting` when the stream ends. Covered by
`output-activity.test.ts`.
Provider adapters and tool execution/approval boundaries are unchanged.
`output-activity.test.ts` covers paused argument generation, live/snapshot/replay
consistency, interleaving, local Chat Completions, final persistence, errors and
stale-call cleanup. See [design](../../../design/assistant-output-activity.md).

## Bud-owned browser integration

- `browser-tools.ts`: canonical browser schemas with strict action-specific
  validation, nullable optional normalization and static correction guidance.
- `browser-tool-executor.ts`: matching owner/thread/Bud SQL authorization before
  and after execution, abort handling and narrow backend boundary.
- `browser-tools.test.ts`: catalog/parser/replay/provider encoding, ordinary
  agent-loop pairing, unsupported handoff without parking, plus opt-in prototype
  handoff fixtures. `browser-ownership.test.ts` tests the real ownership SQL.

`server.ts` injects the production `BrowserBroker`. `invocation-worker.ts` supplies
its existing invocation ID/fence/worker through execution hooks; `AgentService`
passes that identity and each tool call ID to the browser executor. Only capable
online Buds receive open/observe/act/close. `browser_request_handoff` additionally
requires the daemon's `handoff` capability and durable execution hooks. A stale
handoff call on an unsupported Bud gets a paired unsupported result without waiting.

The default prompt distinguishes external live browsing from localhost previews
and explains daemon upgrade/runtime configuration when browser tools are absent.
Unknown outcomes prohibit automatic replay. Browser records and tool transcripts
inherit invocation ownership. Semantic observations use ordinary canonical tool
results across providers; screenshots are hydrated into provider image blocks
before provider invocation (Phase 3d).
Phase 2 implements real durable parking and a standalone authenticated web viewer.
See [browser broker](../browser/browser.spec.md) and
[Phase 1](../../../plan/bud-owned-browser/phase-1-agent-browser.md).

`parkBrowserHandoff` retains the waiting invocation but releases both its worker
lease and thread reservation, allowing follow-up chat. `parkUserBrowserHandoff` handles takeover before a provider
request or the next tool dispatch; in-flight work is accounted for before parking.
Claim serializes chat invocations independently of browser control. Browser
prepare and post-dispatch evidence checks reject private/paused access, including
close and boot replacement. Explicit return makes the waiting original invocation
eligible again, serialized with any intervening chat; no browser action is replayed. Continuation writes each remaining provider tool result once;
undispatched calls are marked `not_executed_due_to_browser_handoff`. A takeover at
a boundary with no tool inserts a system context note to observe the current page,
without inventing a provider call/result. Cancel/abandon/expired-running recovery
closes pending handoffs, never authorizing replay of uncertain mutations.

`emitBrowserHandoff` uses existing `agent.tool_call` and waiting-user runtime state.
The authorized agent-state route recovers the prompt from durable handoff/action
rows after restart; stale process-local browser prompts are removed. Media/input
stay outside model context and transcripts. Tests are in `browser/continuation.test.ts`
and `browser/control.test.ts`; actual signed-in flow acceptance is tracked in
[Phase 2](../../../plan/bud-owned-browser/phase-2-private-handoff.md).

See [private-control chat](../../../plan/bud-owned-browser/private-control-chat.md).
Browser rejections explain how to return control; the model can answer normally
without a retry loop. Handoff catalog availability excludes private/paused sessions.


## Phase 3d browser evidence

The REPL facade exposes snapshots, visible DOM, page metadata, screenshots and
semantic actions. The executor returns bounded cell output; no old observation
mode schemas or representation-specific summaries remain.
`model-runner.ts` hydrates authenticated immutable browser image references after
context diagnostics and before provider invocation. It reuses canonical image
blocks, limits hydration to eight newest screenshots, and reports missing/expired/
unsupported images explicitly. No bytes enter the ordinary tool-result ledger.
See [browser implementation](../browser/browser.spec.md) for ownership and storage.

## Browser wait continuation (Phase 3e)

`browserWaitParked` acknowledges an already committed pre-dispatch park and stops
worker renewal. The loop emits waiting metadata with the original tool/call/client
identity, then exits without a final refusal. `pendingBrowserWaitsForThread`
recovers up to 50 owner-scoped waits independently of the active turn.
Return resumes through existing claim/continuation logic: original and trailing
undispatched provider calls receive paired not-executed results; fresh observation
is required before acting. Browser continuations deferred for availability release
thread reservations. Ended/closed/revoked browser waits cancel without fake return.

## REPL-only browser execution (Phase 7g)

Only browser_exec and browser_request_handoff are executable in every environment.
The old catalog, mode flag, argument validators, directive cases, observation
summaries and 36 KiB legacy envelope are removed. Old names reject before allocation
or dispatch. Historical-only reconstruction and observation image hydration are
removed as explicitly accepted for the pre-launch cutover; stored data is untouched.

Current REPL receipt replay, exact call pairing, owner checks before/after execution,
private output withholding, cancellation and unknown-effect semantics remain.
The helper retains full observations locally; snapshot.format and the 8 KiB
cell-output default control model context. browser-reference-input.test.ts was
removed with the retired schemas. browser-observation-budget.test.ts retains the
uncertain-cell regression; browser-tools.test.ts covers catalog and negative dispatch.

## Service-owned turn timing

`invocation-timing.ts` owns the two DB-clock start/settle fragments, terminal
serialization and post-commit timing publication. `InvocationRepository` initializes
new admissions at zero, starts on fenced leased→running, settles every durable
park/finish, and invalidates unknown execution ends. `invocationTimingTransaction`
collects settled rows inside the existing transaction and publishes only after
commit; outer automation cancellation transactions use the same helper. Rollbacks
and stale fences publish nothing. No per-token writes or provider clocks.

`timingsForTurns` reads only requested page turn IDs with owner/thread predicates.
`serializeInvocation` exposes terminal/review timing; live and waiting entries omit
it. `invocation-timing.test.ts` covers real PostgreSQL migration, lifecycle, owner
scope, cancellation rollback, restart/lease boundaries and SSE replay. Browser
continuation tests also verify accumulated timing across all handoff paths.
See [contract](../../../plan/service-owned-turn-timing.md).

### `context-tool-catalog.test.ts`

Regression coverage for the shared provider/accounting tool catalog with the real
browser broker: durable active and idle catalogs agree, legacy/offline/incapable
contexts omit browser tools, and discovery never dispatches. `getContextTools`
forwards live invocation context and gates browser eligibility on execution hooks
(or durable configuration for read-only previews). Runtime capability discovery
must not require an invented invocation for idle meter reads.

## Shared browser authority (Phase 3k)

Invocation browser waits join the owner-bound `browser_resource` through the
thread workspace. Claim requires acknowledged global agent authority; private
control does not reserve unrelated chat. Recovery cancels waits for canceled
handoffs, closed/deleted workspaces or retired resources (including same-owner
Bud reclaim). No new scheduler is introduced. See [browser broker](../browser/browser.spec.md).

### Browser empty workspace recovery (Phase 3p)

Browser tool guidance describes the shared persistent browser and thread-owned
pages. The REPL tabs facade lists current pages and explicitly opens the requested
URL when empty. It never replays uncertain actions; private authority still parks
cells for human return. Authorized workspace lifecycle cleanup remains separate
from closing an individual tab.

Browser deferred continuation results distinguish action non-execution from an
acknowledged handoff return: `executed:false` plus a `handoff` receipt with
`status:returned`, `control_state:agent`, and `private_content:false`. Recovery
guidance discovers current pages without stale target IDs, then explicitly opens
the requested URL for an empty/blank workspace. The receipt is historical evidence;
every subsequent operation still checks live authority. No daemon contract changes.

## Automatic browser recovery continuation

`invocation-repository.ts` reconstructs a resolved browser handoff with NULL
`returned_by_user_id` as confirmed runtime replacement, not user completion.
Explicit handoff calls receive `browser_handoff_interrupted` and
`runtime_replaced:true`; parked/trailing undispatched calls receive honest
not-executed guidance to observe before reconsidering. `continuation-results.ts`
shares this distinction. Recovery retains waits across a merely interrupted open
workspace; close/delete/retirement and canceled/completed invocations still win.
Resource recovery atomically validates the workspace before releasing waits.
No new provider tool, scheduler, DB column or automatic action replay is added.
See [automatic recovery](../../../design/browser-automatic-recovery.md).

## Click targets and observed link URLs — Phase 7

`browser-tools.ts` describes exact URLs, unnamed pointer hints and selection of the
specific observed control. Element handles use native Playwright clicks and offer
`geometry()` plus optional bounded `click({position:{x,y}})` when layout evidence
requires precision. No force, sibling substitution or automatic retry/navigation.
The sampler-specific error and prompt instructions are removed.

`browser-tool-executor.ts` keeps uncertain outcomes honest and retryable=false.
`browser-observation-budget.test.ts` covers uncertain cell
results with one dispatch and no invented no-input claim. Existing page-content
privacy, ownership and output budgets remain unchanged.

## Browser REPL Phase 1 receipts and continuation

`BrowserBroker.executeCell` (internal in Phase 1, development-default catalog in Phase 2) consumes
an existing `browser_exec` action intent. `invocation-repository.completeAction`
preserves the immutable `evidence.browser_cell` receipt while settling other action
evidence; it must not discard the saved result or allow redispatch.
`continuation-results.ts` labels parked REPL cells `execution_state:not_executed`,
with fresh-observation and memory-lifetime guidance. Normal Return preserves
bindings; confirmed runtime replacement does not promise surviving handles.
`conversation-loader.ts` replays stored cell results (including undispatched
continuations) without requiring an executable catalog entry. Ledger and canonical
paths preserve exact tool pairing. Existing ownership, invocation leases, wait
cancellation and message owner stamping apply; no new scheduler/table/route.


## Browser REPL selective observations — Phase 2

`browser-tools.ts` provides strict `browser_exec({summary, code})` (64 KiB UTF-8), detailed
facade/output guidance and BROWSER_REPL_TOOLS. Every environment exposes exec
plus the independently defined handoff tool, with no mode switch.
Snapshot guidance starts with an unscoped read; optional `scope` is a returned
container reference, not an observation mode. See the
[viewer/status investigation](../../../debug/browser-repl-viewer-status.md).
The executor, contracts and conversation loader use current REPL tool names.
Broker availability requires a REPL-capable daemon.
`context-budget.ts` shares per-image selection with hydration: at most eight
newest images, allowing two per cell. No new compaction or provider accounting.
AgentService scripted-provider tests verify cell pairing, bounded result delivery
and owner-stamped transcript writes. A real-provider observation/navigation run
passed; interaction and device acceptance remain in the implementation plan.

## Browser REPL interactions — Phase 3

The development REPL catalog documents exact semantic/reference handles,
fill/focus/committed text/scroll, and explicit owned-tab create/select/close.
Handles bind observation evidence at construction; refresh/navigation/Return
requires new handles. A failed mixed cell may retain earlier effects and is never
automatically replayed. The service tool/envelope/control flow is unchanged;
these operations are inside the daemon's existing authorized execution path.


## Browser REPL Phase 4 output guidance

The REPL tool description documents 8 KiB default emitted text, explicit
`repl.setOutputBudget(bytes)` expansion up to 32 KiB, labeled overflow excerpts and
bounded artifact recall without repeating actions. Snapshot and visible-DOM reads
both return objects with `nodes` and replace action references. Examples preserve
coverage and distinguish samples from complete reads; verification targets the
changed element/page state rather than unrelated forms or application internals.
Local page coverage and historical tool replay are unchanged. Production catalog
cutover remains gated on comparison and lifecycle acceptance in the implementation
plan. See [validation](../../../debug/browser-repl-phase4.md).


## REPL standard output — Phase 5

Successful native completion values and console output now share the existing
bounded text result. `repl.write` is removed with no alias; images remain explicit.
The tool guidance teaches retained observations, selective extraction, bounded
inspection previews and exact JSON when needed. Wire fields, receipts, authority,
owner stamping, viewer captures and compaction are unchanged. Upgrade the service
guidance and matching daemon/helper together; restart workers to load the API.
See [contract](../../../plan/bud-owned-browser/repl-phase-5-standard-output.md)
and [validation](../../../debug/browser-repl-phase5.md).


## Browser REPL selective extraction — Phase 6 evaluation

The expanded opt-in comparison in `service/scripts/compare-browser-repl.ts`
compares saved baseline/candidate REPL catalogs on the same corrected Phase 5
runtime. Neutral fixtures verify exact attribution, coverage, retained evidence
and mutation counts, and report actual provider usage and output/recovery costs.
Expanded guidance and a narrower follow-up reuse cue were tested and reverted:
fewer browser reads did not establish lower context or fewer model calls.
The existing Phase 5 tool description remains unchanged by Phase 6.

See [Phase 6](../../../plan/bud-owned-browser/repl-phase-6-selective-extraction.md)
and [measurements](../../../debug/browser-repl-phase6.md). Context-efficiency
acceptance, live review and Phase 4 lifecycle/catalog-cutover gates remain open.
No new extractor, output budget, compaction or authority path is introduced.


## Compact snapshot discovery — Phase 7b

`browser-tools.ts` teaches `snapshot.format({nodes?,maxBytes?})` as a local compact
view, with short handles bound through `snapshot.getByReference("eN")` and exact
URL lookup through `snapshot.url("uN")`. Full nodes remain available for targeted
JS selection. Source coverage, view omissions and output truncation are distinct.
Overflow recovery selects retained data or bounded artifact excerpts without action
replay. Existing collector/result fields carry the new excerpt; no catalog name,
route, ownership, transcript or image change is introduced. See
[validation and budget decision](../../../debug/browser-repl-phase7b.md).

### Phase 7c observation guidance

The REPL catalog distinguishes semantic roles from HTML tags, view limits from
the remaining cell budget, and loaded/read coverage from transport truncation.
Action-only observation refreshes may remain silent. Page scroll is exact-target
input without an observation dependency; element handles retain freshness checks.
Guidance is evaluated with frozen catalogs on identical 8 KiB runtimes, not
prompt-vocabulary assertions. Results and tradeoffs are recorded in
[the Phase 7c debug note](../../../debug/browser-repl-phase7c.md).

## Automatic workspace expiry (REPL Phase 8)

The daemon expires unused workspace resources after 24 hours. The fixed count cap
and agent instructions to manually close another conversation are removed. Existing
broker ensure runs before each new cell, restoring eligible public URLs as needed;
fresh runtime generation/creation metadata distinguishes a new heap from retained
bindings. Receipts and private-control checks are unchanged; old cells never replay.

## Agent-default browser task waits (2026-09-28)

browser_request_handoff parks an invocation without changing browser authority.
The prompt offers explicit Take control or alternative chat instructions. Actual
takeover associates the task with an override; acknowledged cleanup resumes
eligible waits with its ending reason and task_completion_confirmed=false.
InvocationRepository supersedes pending help on a new user message, preserving
cancellation and message idempotency rather than claiming a successful human task.
Browser-private rejections explain automatic return on leaving/expiry and allow
chat/non-browser work; terminal bypass of the execution fence remains forbidden.

## Immediate durable scheduling (mobile performance Phase 1)

`invocation-worker.ts` now coalesces local wake hints into a serialized claim pump,
fills all available slots, and refills on completion. Maintenance runs once per
one-second fallback cycle. Existing claim authority, heartbeat fencing, per-Bud
limits and shutdown generations remain authoritative. No new listener connection.

`invocation-timing.ts` also collects invocation change IDs/wake hints inside an
outer transaction and publishes only after commit; rollback and heartbeat-only
transactions are silent. Human/automation/bootstrap admission, status mutations,
question answers, decisions and expiry use this boundary. Raw-pg browser parking
and return publish after their own commit, scoped to the registered pool.

- `invocation-events.ts`: serialized current-state reload and public
  `agent.invocation_changed` publication; ownership joins exclude unavailable
  threads. Coalesced events represent current state, not an audit log of every
  intermediate transition. Failed publication invalidates runtime replay.
- `invocation-events.test.ts`: delayed callbacks, ordered reload, replay
  invalidation and recovery after publication failure.

Worker tests cover immediate capacity fill, coalescing and completion refill.
Timing tests additionally verify nested commit-only wakeups and empty-claim
silence. SQL integration retains cancellation, reservation and recovery coverage.

## Compact client transcript

`message-view.ts` is the shared REST/live client serializer; `message-view.test.ts`
covers tool families, historical content-only/metadata-only rows, malformed data,
unchanged model evidence and encoded/gzip byte comparison. Tool rows carry one
`tool_payload`, display `content`, retained timing/path/model metadata and
`presentation: {kind,id,status}`. Unknown status remains null. Storage and provider
replay remain unchanged. Tool-result events carry the canonical message plus
identity/summary/timing; redundant top-level result bodies are removed.

## Compact client transcript and commit publication

`message-view.ts` / `.test.ts` project shared compact tool payload/presentation
without modifying stored model evidence. `transcript-events.ts` / `.test.ts`
coalesce bounded database hints, reload authorized inserts, invalidate mutations
and fence in-flight loads on continuity loss. Thread route composition owns its
shared database listener. `invocation-events.ts` / `.test.ts` serialize committed
invocation reload/publication; failure explicitly invalidates replay.


## Browser operation intent summaries

`browser_exec` requires a model-authored `summary` (trimmed, 1–200 characters)
explaining intended work. It is retained in args for pending calls and results;
successful result summaries and compact content use it directly. Rejection and
unknown-outcome summaries retain service guidance. Handoff keeps its existing
reason. No additional model request, daemon change or migration is needed.
Drain active old-schema turns before deploying; historical rows are unchanged.
See [implementation and rollout](../../../plan/browser-operation-summaries.md).

## Scheduled automation tools

`automation-tools.ts` accepts `event_type: contact.added | schedule`. Schedule
drafts carry `schedule { local_time, weekdays, timezone }` instead of `sources`
and may request no data scopes; omitted `event_type` still means a new-contact
rule. `parseAutomationToolInput` drops provider-strict nulls for the other
trigger's fields, including inside an update's replacement definition. Scheduled
runs reach the model as an origin-tagged automation input naming the window and
the previous run; data tools stay limited to the rule's approved scopes (none
when it requested none). No daemon change.

## Health tools

`personal-data-tools.ts` adds `health_workouts` (window ≤ 366 days, optional
`activity_type` and `order`, paging) and `health_sleep` (complete nights for each
local date in a window ≤ 92 days, `timezone` labels nights, history-limited
nights marked partial). Both execute through `AgentDataQueries` with the `health.read`
scope and the matching grant `health_types`. Provider-strict nulls for
`activity_type` and `timezone` are dropped like the paging keys.
`data_request_api_key` requires `health_types` (empty unless `health.read`).

## Workout automation tools

The automation definition accepts `event_type: workout.completed` with
`workout_filter` and `max_event_age_seconds` (agent defaults: any activity, no
minimum, 6 hours, Health access). Provider-strict nulls for the other triggers'
fields are dropped.

## Location tools (phase 6.3)

`location_recent` (no arguments; last known location with age and staleness)
and `location_visits` (merged visits in a window of up to 31 days, newest first).
`timeline_query` accepts `kind`. Provider-strict nulls for `kind` are dropped.

## Places and location triggers (phase 6.4)

`places_list` (no arguments) and `places_create` (name, plus `latitude` and
`longitude` or a `visit_id`; optional `radius_m`, note and address) use `location.read`.

## Place tools (phase 13)

`places_nearby` (optional `visit_id`, or `latitude` and `longitude`, `categories`,
`text`, `radius_m`; the latest location by default) and `place_details`
(`place_id`) use `location.read`; provider-strict nulls are dropped.
`location_recent` adds `recent_readings`, `since`, `moving` and `now_note`. The
default system prompt's PERSONAL LOCATION section tells the agent to infer the
place, state its assumption, and ask only when the answer depends on it. See
`personal-data.spec.md`.
The automation definition accepts `place.arrived` and `place.departed` with
`place_trigger.place_ids`, and `visit.ended` with `visit_filter`. Agent defaults
are a 1-hour maximum age for arrive/leave and 6 hours for visit-ended, with
Location access. Provider-strict nulls for `place_trigger` and `visit_filter`
are dropped.

## Source requests (bud-mobile `plan/data-sources-ux`, Phase 2b)

`data_source_request({ source, purpose, level? })` is how the agent asks for a data source it
can't use (`location` | `health` | `contacts`; `level: "always"` for location only; `purpose`
is at most 120 characters and is the only text of the agent's on the card). It replaced the
`source_access` kind of `ask_user_questions`, which no longer exists: a permission is not a
form field. It parks the turn the way `data_request_api_key` and
`automations_request_activation` do.

- `source-request-tool.ts`: the tool definition. Offered when the turn can park and a person
  started it: the worker supplies `parkSourceRequest` only for `origin: "human"`
  (`invocation-worker.ts`), and `getContextTools` offers the tool when that hook exists. An
  automation run never sees it.
- `../personal-data/source-requests.ts` (`SourceRequests`): the request row
  (`data_source_request`, ids `dsr_…`), the routes' logic and the tool result.
  - `requestInTransaction` opens a request inside the transaction that parks its action, or
    answers at once with no card: `granted` (`asked: false`) when the switch, the agent's
    permission and the phone's permission are all in order (not for location, whose card also
    offers a fresh reading), and `declined` (`asked: false`) when the same source was declined
    earlier in the same turn, so the agent can't nag. In a later turn it may ask again.
  - `get` returns the request with the source's status entry and marks it seen; `allow` turns
    the source on and adds the agent's read scope in one transaction (the ordinary changes, so
    both appear in the histories); `respond` takes `{ outcome, reading_event_id? }` and settles
    it from the service's state: `usable` is the switch and the agent's permission, a `granted`
    without it is stored `unavailable`, and a named location reading is `received` or
    `not_received` after a bounded wait. A decline changes no access.
  - `supersedeInTransaction` runs at admission of a human message: an open request becomes
    `superseded`, the waiting turn resumes with that result and finishes, then the new message
    runs. Canceling or abandoning a turn marks its request `canceled`.
- `invocation-repository.ts`: `parkSourceRequest` (atomic with the request row),
  `pendingSourceRequestsForThread` (in `/agent/state` as `pending_source_requests`), the claim
  condition for a decided request, and `prepareQuestionContinuation`, which writes the tool
  result `{ tool, kind: "source_access", ok, request, outcome, asked, enabled, agent_allowed,
  usable, permission, level, reading?, next }`.
- `agent-service.ts`: the tool branch; a request answered at once is recorded as an ordinary
  tool result (`ExecutedSourceRequestTool`). `conversation-loader.ts` replays a stored result
  with the agent's arguments.
- `message-view.ts`: presentation `source_access` (id: the request) for the tool's rows, and
  `source_unavailable` (id: the source) for a personal-data read refused with `source_off` or
  `data_permission_required`, which the executor marks with `unavailable_source`. Clients offer
  "Turn on" under such a read.
- **Push:** opening a request inserts a `human_input_requested` row into
  `push_notification_outbox`, due 10 seconds later. See `../notifications/notifications.spec.md`.
- `default-system-prompt.md` (PERSONAL DATA ACCESS): when to ask, once, and what each outcome
  means.

### Untouched lease expiry and review facts

See `debug/interrupted-run-pauses-thread-with-nothing-to-review.md`.

- `InvocationRepository.recoverExpired`: a `running` invocation whose lease expired with no
  `agent_invocation_action` row, no `llm_call` and no transcript row for its turn moves to
  `retry_wait` (`untouched_lease_expired`) instead of `needs_review`. It keeps its thread
  reservation and is claimable after 15 seconds. A second untouched loss in a row goes to
  `needs_review`. Runs with any recorded work are reviewed as before.
- `invocation-view.ts`: `attachInvocationReview` adds `review: { action_count, used_terminal }`
  to `needs_review` rows (counts only, no evidence). `listForThread` and the
  `agent.invocation_changed` publisher use it; `serializeInvocation` emits it.

## Machine and Bud split (agent architecture phase 2a)

See [the phase 2 plan](/Users/adam/bud/plan/bud-agent-architecture/phase-2-machine-and-bud-split.md), "Implementation notes (slice 2a)".

- `environment.ts`: the snapshot is built from the machines granted to the thread's Bud.
  `mode` is `normal` (default machine online), `machine_offline` (default machine
  disconnected) or `no_machine` (no grant at all). It carries `bud_id`, `machine_id` (the
  default machine or null), `machine_status`, `reason` and `machines[]`. Each non-normal mode
  has its own runtime instruction; the `no_machine` one says the Bud has no machine and that
  one can be added from its settings.
- `AgentService.getEnvironmentForBud(budId)` loads grants through
  `../machines/grants.ts`. The first-use terminal open names no machine: the session store
  resolves the default machine and checks the grant.
- `invocation-executor.ts` preflight: a machine-local model (`machine-local:<machine_id>:…`)
  is checked against the machine named in its id, which need not be the default. A machine
  the Bud has not been granted is an error for a human turn (`model_machine_not_granted`)
  and a wait for an automation. Automations still wait (`waiting_for_machine`) while the
  environment is not `normal`.
- `browser-tool-executor.ts`: the context carries `budId` and `machineId`; `authorize` also
  requires the grant.
- `web-view-tool-executor.ts`: web views run on the default machine; with none the tool
  returns a normal `no_machine` error.
- `terminal-tool-executor.ts`: `terminal_open` reports `no_machine` /
  `machine_not_granted` as normal tool errors.
- Provider context (`ProviderInvocationContext`) carries `machineId`, not `budId`.
## Notification-only initiative execution

`invocation-executor.ts` identifies an approved phone notification from its actual
automation delivery/revision before normal agent execution and delegates it to
`../initiative/executor.ts`. These cloud-only evaluations may run with no online
Machine; ordinary tool-bearing automations retain their Machine wait behavior.
The narrow executor has no terminal, browser, Google mutation, approval or
delegation tools. It cannot select a recipient or manufacture human origin.
The existing invocation cancellation/lease lifecycle remains authoritative.

On graceful interruption or an expired running lease, `invocation-repository.ts`
recognizes only one admitted notification revision bound to its owner's exact
unlisted execution thread and having zero action rows. A committed send/skip/defer
receipt settles without another evaluation or outbox insert; queued, sending and
unknown provider states remain untouched. With neither a receipt nor an outbox,
it releases the thread/Bud slot, advances the fence and retries after 15 seconds,
up to three claimed attempts before failing without a reservation. Normal start
and dispatch reauthorize policy and reload context. This operational retry is
not notification pacing. Human/tool-bearing work and explicit cancellation keep
their existing behavior. There is no automatic sweep of earlier `needs_review`
rows: an owner can stop those through the existing review UI.

After a successful human-origin reply is durably completed, the executor awaits
`notificationPreferencesService.learn(invocation, signal)` before releasing the
original worker lease. This optional, bounded service step learns only from
authorized direct human feedback; its storage rechecks ownership, permission,
settings version and lease. Failed/canceled/waiting turns, delegated agents and
automations do not invoke it. A learning failure is nonfatal and does not expose
source text or provider errors or change the completed reply's outcome. Unit
tests inject the learner to verify ordering, completion gating and failure safety.

`automation-tools.ts` exposes explicit initiative source selection and phone
notification drafts through existing human-only management and review. A phone
draft may request only `{channel:"imessage"}`; the service resolves verified IDs.
User-requested recurring reminders use schedules, while initiative judgment
considers new source evidence and visible cross-chat context without a fixed
notification cooldown. Notification wording, length and tone feedback is handled
by the existing bounded learner after eligible successful human turns when
learning is enabled; the agent answers the current question and preserves the
user's qualifications without listing/editing rules or requesting approval solely
for that feedback. The default prompt excludes this feedback from `BUD.md` writes,
including when learning is disabled, and forbids claiming it was saved without
confirmation. Explicit standing-rule, schedule, source, recipient and permission
changes retain review; requested off/pause cancels pending and active notification
work. These capabilities do not expose
`imessage_send` to arbitrary automation or delegated turns. Tests cover schema
authority, strict null normalization and required source/destination choices.
