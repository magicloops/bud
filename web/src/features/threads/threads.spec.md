# threads

Thread-scoped browser runtime modules.

## Purpose

Owns thread-scoped browser runtime behavior that was previously embedded
directly inside `web/src/routes/$budId/$threadId.tsx`, including transcript,
agent stream, terminal, file-viewer, and web-view state.

## Files

### `use-thread-messages.ts`

Message/transcript ownership for the existing-thread route.

**Responsibilities**:
- bootstrap transcript state from loader-provided `/open.transcript` plus `/open.agent_state` overlays
- notify the timeline viewport owner before older history is published; it preserves the visible anchor
- fetch older transcript pages through `before=<cursor>`; `loadOlderMessages` is re-entrancy-safe (in-flight ref, since the timeline's scroll sentinel can fire again before state re-renders) and exposes `olderMessagesLoadFailed` so the timeline pauses auto-loading after a failure and shows a retry
- create and reconcile optimistic user messages
- apply runtime pending-tool and draft-assistant overlays
- apply runtime draft-reasoning overlays
- preserve pending `ask_user_questions` overlays from `/agent/state` so a refresh can recover the form while the service is waiting on the user
- reconcile canonical assistant/tool messages from the agent stream
- reconcile live reasoning draft rows with persisted `role: "reasoning"` messages from the agent stream
- keep visible assistant draft text in the timeline when a tool call arrives, so text streamed before or between tool calls is not removed while waiting for the persisted assistant row
- settle nonempty per-turn synthetic evidence on final without inventing final-answer classification; remove only empty placeholders

**Exports**:
- `THREAD_MESSAGE_PAGE_LIMIT`
- `useThreadMessages(...)`

**Route contract**:
- the route still owns loader fetches, terminal presentation, and top-level status/error state
- this hook owns transcript mutation behavior and exposes narrow callbacks for the route’s stream handlers

### `thread-message-state.ts`

Pure transcript/message reconciliation helpers shared by `use-thread-messages.ts`.

**Responsibilities**:
- stable `client_id` identity comparison and chronological sorting
- optimistic user-message reconciliation into canonical persisted rows, including server timestamps and metadata
- pending-tool / draft-assistant synthetic-row detection and cleanup
- draft-reasoning synthetic-row detection, update, reconciliation, and cleanup
- pending `ask_user_questions` synthetic rows carry the server `started_at` timestamp when available so refresh and live stream rows sort consistently
- draft assistant synthetic rows carry the server `started_at` timestamp when available so refresh and persisted assistant rows keep stable chronology
- live tool-call events and `/agent/state` snapshots share the same pending-tool row builder
- `/agent/state` overlay application
- `/agent/state.draft_reasoning` overlay application
- latest-bootstrap merges that preserve older already-loaded transcript history
- per-turn finalization cleanup rules
- `upsertMessage` preserves object identity for untouched rows, returns the
  same array for identical re-upserts, and skips the chronological re-sort
  when an in-place update cannot change order (unchanged `created_at`) — the streaming hot path memoized consumers depend on

**Exports**:
- `applyAgentStateOverlay(...)`
- `mergeLatestBootstrapState(...)`
- `reconcileMessagePersistence(...)`
- `finalizeTurnMessages(...)`
- supporting pure helpers for message upsert/synthetic-row detection

### `thread-message-state.test.ts`

Node-runner coverage for transcript reconciliation rules.

**Coverage**:
- optimistic → canonical row reconciliation, including live ordering when a superseded tool result is inserted before a follow-up user message
- stale synthetic overlay replacement
- live `agent.tool_call` events build pending `ask_user_questions` prompt rows
- `/agent/state` bootstrap preserves pending `ask_user_questions` prompt rows
- latest-bootstrap refreshes do not duplicate pending `ask_user_questions` prompt rows
- `/agent/state` bootstrap preserves draft reasoning rows
- live `agent.reasoning_*` events reconcile draft reasoning rows into persisted `reasoning` messages
- latest-bootstrap preservation of older history/cursors
- turn finalization cleanup semantics
- failed/canceled turn finalization retains nonempty reasoning evidence with its outcome
- persisted commentary assistant rows survive draft replacement and successful turn finalization
- upsert identity preservation and sort-skip on in-place streaming deltas

### `agent-work-projection.ts`

Agent-work projection under [web/mobile parity](../../../../plan/web-mobile-streaming-parity.md).
Raw messages remain canonical; presentation collects contiguous work by turn while
preserving user, final, question, pending approval and compaction boundaries.
Canonical Calendar, Gmail and Drive connection requests also stay top-level after final
and reload, so a user can connect without expanding Worked. Recognition uses the
connected-apps structured-payload helper; no display text is parsed.

- `live` identifies active execution; `canFold` independently requires a nonempty
  explicitly final assistant message whose streaming has completed. Idle is not final.
- Stable group IDs reuse surviving source members, with source-derived suffixes
  for boundaries. Activity `sectionId` survives prepends and canonical receipts;
  splits never reuse one ID for two sections.
- Consecutive activity sections carry ordered messages, so late results update
  their own item without becoming the latest introduced title.
- `status` retains failed/canceled/no-final outcomes. `durationMs` uses the existing
  authoritative duration helper after completed final classification.
- `createTimelineProjector` reuses unchanged rows; `workSegments` caches per-row
  segmentation weakly. Removed rows are not retained by a global transcript cache.
- Retired `currentItem` and `endsAtAssistant` fields are removed.

### `agent-work-projection.test.ts`

Fixture-driven conformance (JSON fixtures in `__fixtures__/agent-work/`,
platform-neutral for sharing with mobile) plus identity tests: row-object
reuse across projections, draft→canonical group stability, single-row
live→summary transition.

### `__fixtures__/agent-work/*.json`

Language-neutral conformance fixtures ({messages, live_turn_id,
turn_outcomes, expected rows}) adapted from the mobile handoff's scenario
list: basic turn with duration union, intermediate sectioning, no-final,
failed, legacy contiguity + tool-duration fallback, split-turn merge,
question-row splitting, live current step, between-steps liveness.

### `question-response-submit.ts`

Pure async submit/reconciliation helper for pending `ask_user_questions` responses.

**Responsibilities**:
- submit `ask_user_questions_response_v1` payloads to the thread-scoped response route
- stop early with an auth-abort result when the transport reports an auth redirect
- keep live continuations on the existing agent stream path
- refresh latest transcript/runtime bootstrap for fallback and idempotent/already-answered responses
- centralize user-facing error message selection for failed submissions

### `question-response-submit.test.ts`

Node-runner coverage for structured question-response submission flow.

**Coverage**:
- live continuation submissions keep the stream connected
- fallback and already-answered submissions refresh latest bootstrap state
- auth-aborted and failed submissions report stable outcomes
- missing selected thread state fails locally without making a request

### `agent-stream-recovery.ts`

Pure recovery classifier for `useAgentStream(...)` error events.

**Responsibilities**:
- stop stream recovery when auth is gone
- keep explicit resync and stale-source callbacks from double-reconnecting
- distinguish native EventSource `CONNECTING` retries with a cursor from normal closed-source reconnects
- route stale-cursor native retries into bootstrap recovery instead of letting the browser reuse a known-bad `after` URL

### `agent-stream-recovery.test.ts`

Node-runner coverage for the agent stream error recovery classifier.

**Coverage**:
- auth expiry returns a terminal stop action
- `CONNECTING` errors with a cursor request bootstrap recovery
- cursorless native reconnects are ignored
- closed sources still use the normal manual reconnect path
- stale-thread and explicit-resync-suppressed callbacks are ignored

### `agent-state-error.ts`

Pure helper for applying `/agent/state.last_error` to route-owned composer error state.

**Responsibilities**:
- return the sanitized runtime failure message when `last_error` is present
- return `null` when a refresh should clear the composer error
- keep stream bootstrap recovery and route-level state refreshes using the same runtime-error policy

### `agent-state-error.test.ts`

Node-runner coverage for reading and clearing runtime agent error messages from `ApiAgentState`.

### `assistant-activity-indicator-state.ts`

Pure state helpers for the existing-thread route's timeline activity footer.

**Responsibilities**:
- seed the client-side activity gate from `/agent/state.draft_assistant` during initial load and stream resync
- suppress the generic thinking indicator on nonempty assistant text deltas; empty starts/bootstrap drafts retain progress
- keep suppression through `agent.message_done`, then allow the route-owned delay timer to reveal the indicator again if the turn continues
- detect final persisted assistant rows from existing metadata such as `segment_kind: "final"` or `assistant_phase: "final_answer"` so final answers do not flash the generic indicator before `final`
- include dispatching and streaming in progress eligibility; derive final visibility from the current workbench status, active compaction override, and client-side suppression gate without requiring new backend events

**Exports**:
- `ASSISTANT_ACTIVITY_INDICATOR_RETURN_DELAY_MS`
- `createAssistantActivityGateFromAgentState(...)`
- `reduceAssistantActivityGate(...)`
- `deriveAssistantActivityIndicatorVisible(...)`
- `isFinalAssistantMessage(...)`

### `assistant-activity-indicator-state.test.ts`

Node-runner coverage for timeline activity-gate transitions.

**Coverage**:
- bootstrap with and without a draft assistant row
- assistant message start/delta suppression
- delayed reveal after `agent.message_done`
- stale message-done timer protection
- final vs intermediate persisted assistant-row detection
- final-event reset and compaction visibility override

### `model-context-view-state.ts`

Source kind `bud_content` is labelled "Bud instructions" with the short commit
of the `BUD.md` it was read at; `fork_note` is labelled "Fork note".

Pure presentation for the Model view: `buildModelViewPresentation(doc, { modelLabel })`
turns an `ApiModelContext` into headline/subline, the tools summary, a
compaction banner, and one `ModelViewBlock` per message (label by provenance
+ role — "System prompt", "Runtime instruction", "Compaction summary",
"User", "Bud", "Tool call", "Tool result"; badge — prompt scope/version,
"not stored", "from checkpoint", "provider replay", "synthesized"; per-part
colors from `CONTEXT_CATEGORY_COLORS`; nested tool results flattened).

### `model-context-view-state.test.ts`

Node tests for labels/badges by provenance, part kinds and colors, nested
tool-result flattening, and the active-turn / budget headline variants.

### `compaction-row-state.ts`

Presentation for `role: "compaction"` transcript rows: `isCompactionMessage`,
`getCompactionRowPresentation(message)` → pill label/detail
("Mid-turn · 245k → 12k"), trimmed summary, checkpoint and compacted-through
ids; plus the shared `formatCompactionPhase` / `formatCompactTokens`
formatters (moved out of `chat-timeline.tsx`).

### `compaction-row-state.test.ts`

Presentation from a full row, tolerance for sparse/backfilled metadata, and
the formatters.

### `use-file-viewer.ts`

Thread-scoped file viewer state and fetch flow for user-clicked transcript paths.

**Responsibilities**:
- create file sessions through `POST /api/threads/:threadId/files/open`
- keep relative file entries keyed by workspace-relative path plus assistant source message id when available, so repeated same-message clicks can route back to a valid existing entry without reusing another message's historic cwd context
- key absolute POSIX opens by raw requested path while pending, then move successful opens to the daemon-normalized workspace-relative key returned by the backend
- recreate missing/expired sessions, including reload actions
- fetch file metadata with `HEAD` before `GET`
- enforce the 1 MiB display cap client-side from metadata and fetched bytes
- decode UTF-8, sniff unsupported binary content, and select Markdown/code/text rendering hints
- map edge response failures into viewer statuses (`invalid_path`, `not_found`, `denied`, `too_large`, `expired`, `offline`, `content_changed`, `unsupported_binary`, `error`)
- create one fresh session and retry when the daemon reports `content_changed`, such as a file mutating during read

**Exports**:
- `useFileViewer(...)`
- `FileViewerEntry`
- `FileViewerKind`
- `FileViewerStatus`

### `web-view-events.ts` and `web-view-events.test.ts`

Track committed opens and detaches once per thread visit. `use-agent-stream.ts`
forwards live `web_view.changed` events separately from transcript cursors.
Check thread, machine, site and attachment revision against the authorized
refresh before presentation. Historical tool payloads retain their path check.
Ignore terminal output, list operations, duplicates and historical messages.
A manual pane change during refresh cancels presentation. Only an open reveals Web.

### `use-web-view.ts`

Thread-scoped proxied web-view state and hosted-auth bootstrap flow.

**Responsibilities**:
- load the proxied sites of the Bud's default machine (`machineId`, routes under
  `/api/machines/:machineId/proxied-sites`) and the current thread's web-view
  attachment; with no machine the hook stays idle and opening a local app
  reports "This Bud has no machine yet."
- create or reuse an owned proxied site by port and optional loopback host.
  A 409 overlap returns the alternative host to the pane before attachment
  or grant creation. Keep the selected path when the user chooses a host.
- attach an existing owned site to the current thread and detach without
  disabling the durable site
- mint one-time viewer grants for iframe and standalone viewing
- refresh iframe bootstrap URLs without exposing grants/cookies to agent tools
  or transcript rows
- leave tab-visibility lifecycle to the workbench presentation layer; normal
  Terminal/Web tab switches do not mint viewer grants
- treat explicit Web view reload as an authoritative site/thread attachment and
  proxy-transport refresh before applying a new iframe grant, so stale offline
  transport snapshots can recover after the machine reconnects
- track the machine's HTTP proxy transport separately from WebSocket/HMR transport
  so the pane can explain static-preview vs HMR availability
- keep parent error callbacks behind a ref so the mount-time
  `proxied-sites`/`web-view` fetch effect is keyed to machine/thread identity, not
  parent render identity
- open a standalone top-level window with a fresh grant so third-party cookie
  restrictions have a product fallback
- expose compact status/error state for `WebViewPane`
- expose top-level WebSocket transport readiness alongside the active site so
  product failure states can distinguish machine offline, unsupported HMR, and
  degraded transport

**Exports**:
- `useWebView(...)`
- `WebViewStatus`

### `file-viewer-state.ts`

Pure file-viewer state helpers shared by the hook and tests.

**Responsibilities**:
- derive stable workspace file-viewer keys, including source-message identity when available
- show the absolute path for a session under the `fs` root (a file outside the daemon's workspace), whose stored path is relative to `/`
- derive pending keys for absolute POSIX opens before backend normalization
- build pending/session/reused entries
- map HTTP response codes to viewer statuses
- parse HEAD metadata
- decode UTF-8, detect likely binary content, choose viewer kind/language, and format byte limits

### `file-viewer-flow.ts`

Pure async file-viewer flow used by `use-file-viewer.ts`.

**Responsibilities**:
- lazily call `POST /api/threads/:threadId/files/open` only on explicit open requests
- reuse valid ready entries without new network calls when the source-aware key matches
- move successful absolute POSIX opens from raw pending keys to backend-normalized workspace keys
- run `HEAD` before `GET`
- resolve `file_url` to its path + query (`fileSessionRequestPath`) so file
  bytes route through the browser's own API transport — the server mints the
  URL from ITS `APP_BASE_URL`, which the browsing origin may not reach
  (HTTP dev vs HTTPS-local Caddy profile, or deployed base-URL drift)
- retry once with a fresh file session when `HEAD` or `GET` reports `content_changed`
- enforce display caps before and after content fetch
- map file-edge failures and binary/text states into `FileViewerEntry` updates
- a `424 FILE_MACHINE_UNAVAILABLE` open (the machine the file is on is not
  available to the Bud) becomes the `offline` state carrying the service's `message`
- abort quietly only while a login redirect is pending (argless
  `shouldAbortForUnauthorized()`); a bare 401 on file bytes surfaces as an
  error instead of pinning the pane on "Reading metadata"

### `file-viewer-flow.test.ts`

Node-runner coverage for the file-viewer open/fetch flow.

**Coverage**:
- session creation followed by `HEAD` then `GET`
- origin-stripping of absolute `file_url` values (path + query preserved)
- valid ready entry reuse without network calls
- same relative path from a different source message creates a fresh session
- absolute POSIX opens send raw paths and normalize to backend workspace keys
- content-changed responses create one fresh session and retry the read path
- metadata over-cap state without content fetch
- binary detection and HTTP-status-to-viewer-state mapping
- `FILE_MACHINE_UNAVAILABLE` shows the service message as the unavailable state

## Dependencies

| Import | Purpose |
|--------|---------|
| `react` | Hook state, refs, memoization |
| `@/lib/transport` | Paginated message fetch |
| `@/lib/messages` | Optimistic `client_id` generation |
| `@/lib/api-types` | Thread message, agent-state, file-viewer, and proxied web-view contracts |
| `@/lib/file-paths` | File-open candidate payload types |

### `use-agent-stream.ts`

Agent SSE ownership for the existing-thread route.

**Responsibilities**:
- attach to `/api/threads/:threadId/agent/stream`
- resume from the latest known stream cursor
- monitor heartbeats and reconnect stale/closed streams
- dedupe reconnect scheduling and heartbeat watchdog installation so browser-managed EventSource reconnects do not stack multiple stale-watch intervals inside one hook instance, and suppress stale-heartbeat escalation while the browser is already reconnecting the source
- handle explicit `agent.resync_required` by calling back into a route-provided bootstrap refresh
- detect native EventSource `CONNECTING` error loops with a resume cursor, close the browser-managed source, refresh `/open` and reconcile loaded older message IDs, and reconnect with a fresh cursor so service restarts do not retry one stale `after` URL forever
- apply refreshed `/agent/state.last_error` after bootstrap recovery so missed fast failure events remain visible in the composer error slot
- parse `agent.tool_call`, `agent.tool_result`, `agent.message_*`, `agent.reasoning_*`, `agent.compaction_*`, `thread.title`, and `final` events
- map live `ask_user_questions` tool calls to the route's `waiting_for_user` UI status, and live `terminal.wait` tool calls to `waiting_for_terminal`, instead of the generic streaming state
- pass `agent.tool_call.started_at` through to message-state reconciliation for pending prompt ordering
- pass `agent.message_start.started_at`, `agent.message_done.started_at`, `agent.message_done.finished_at`, `agent.message_done.duration_ms`, and `agent.message_done.duration_source` through the stream parser as additive timing metadata
- accept `agent.message` for both intermediate assistant text segments and final assistant rows
- accept `agent.reasoning_done` as the canonical persisted `role: "reasoning"` row for a visible provider reasoning segment
- tolerate additive timing fields such as `started_at`, `finished_at`, `duration_ms`, and `duration_source` on assistant and tool events
- pass through terminal tool args exactly as the service emits them (model-facing; `terminal.wait` carries `until?`)
- pass through `ask_user_questions` request args unchanged so the timeline can render the pending form and submit through the thread route
- pass through visible provider reasoning start/delta/done events to the transcript state hook
- pass through automatic context-compaction start/done/failure events to the route for live activity text, non-transcript timeline markers, immediate post-compaction budget snapshots when present, and budget refresh fallback after successful compaction
- emit narrow callback events to the route/message feature modules instead of mutating route-local state directly
- keep latest event handlers in refs so the EventSource lifecycle depends on
  `threadId` rather than callback identity churn from the composing route

**Exports**:
- `useAgentStream(...)`

**Route contract**:
- the route still owns the initial loader fetches plus the top-level `status`/`error` state
- the route maps `/agent/state.phase === "waiting_for_user"` and live `ask_user_questions` tool calls to `waiting_for_user`, and `/agent/state.phase === "waiting_for_terminal"` / live `terminal.wait` calls to `waiting_for_terminal`, keeping global loading indicators separate from paused human input and idle terminal waits
- the route owns context budget refresh from `/agent/state`; successful compaction stream events may also carry an additive post-compaction `context_budget` snapshot that the route can apply immediately before the normal refresh fallback
- the hook owns EventSource lifecycle, cursor tracking, reconnect behavior, and event parsing

### `thread-stream-timing.ts`

Pure reconnect/heartbeat timing helpers shared by the agent and terminal stream hooks.

**Responsibilities**:
- reconnect backoff calculation
- development vs production heartbeat/check interval policy, derived from the
  service SSE heartbeat cadence (5s prod / 1s dev, see
  `service/src/routes/threads/*.ts`) times a watchdog multiplier that must stay
  ≥ 2.5× so one late heartbeat never triggers a false reconnect
- the former `shouldTreatTerminalStatusAsStale` 5s status-staleness heuristic
  equaled the production heartbeat interval exactly and caused spurious
  terminal reconnects; it was deleted. Stream reconnects are driven only by
  EventSource errors and the missed-heartbeat watchdog. The agent stream's
  effective values are unchanged (prod 15s timeout / 5s check, dev 3s / 1s)

**Exports**:
- `THREAD_STREAM_HEARTBEAT_INTERVAL_MS` / `THREAD_STREAM_DEV_HEARTBEAT_INTERVAL_MS`
- `THREAD_STREAM_HEARTBEAT_TIMEOUT_MULTIPLIER`
- `getThreadStreamReconnectDelay(...)`
- `getThreadStreamHeartbeatConfig(...)`
- `hasMissedThreadStreamHeartbeat(...)`

### `thread-stream-timing.test.ts`

Node-runner coverage for reconnect delay, heartbeat-cadence-derived watchdog
thresholds (including the ≥ 2.5× invariant and agent-stream value stability),
and the missed-heartbeat boundary.

### `terminal-resume.ts`

Pure helpers for offset-based terminal stream resume and snapshot planning.

**Responsibilities**:
- decide snapshot vs resume per (re)connect: full snapshot only on initial
  mount (no applied offset), an `output_gap` terminal.event, or a bud
  offline→online transition; otherwise resume with `?from_offset=` and no
  `term.reset()`
- resolve each `terminal.output` event's end offset from the SSE event id
  (server-stamped `byte_offset + decoded length`), falling back to
  `byte_offset + decodedByteLength` when the id is absent/non-numeric
- keep the applied offset monotonic across replayed/duplicate events
- build the per-terminal paths: `buildThreadTerminalsPath(threadId)` is the
  collection (`/api/threads/:threadId/terminals`), `buildTerminalPath(threadId,
  sessionId, action?)` one terminal and its `ensure` / `stream` / `input` /
  `interrupt` / `resize` / `history` / `snapshot` routes; the stream path adds
  the resume cursor. Every path names a session: a thread can hold several
  terminals and the thread-level `/terminal/*` routes no longer exist
- compose snapshot text (emulator scrollback lines above the visible screen)

**Exports**:
- `planTerminalConnect(...)`
- `resolveOutputEndOffset(...)`
- `advanceAppliedOffset(...)`
- `buildThreadTerminalsPath(...)` / `buildTerminalPath(...)`
- `buildTerminalStreamPath(threadId, sessionId, fromOffset, options)`
- `buildTerminalSnapshotText(...)`

### `terminal-resume.test.ts`

Node-runner coverage for connect planning, event-id/byte-offset end-offset
resolution, monotonic cursor advancement, per-session path and stream-path
construction, and snapshot text composition.

### `thread-terminals.ts`

Pure helpers for a thread's terminals (plan/bud-agent-architecture phase 1,
slice 1c). Thread rows carry `terminals` (live, oldest first).

- `selectTerminalSessionId(terminals, preferred)`: the terminal the pane
  renders. The preferred one while it is live, else the default, else the
  oldest remaining, else null
- `toolTerminalTarget(payload)`: the terminal a tool row names. Results carry
  `terminal_session_id` / `terminal_handle` (where the call ran); calls and
  pending tools carry the requested handle as `terminal` (top level or in `args`)
- `resolveToolTerminalSessionId(terminals, target)`: by session id, then by
  handle; the default when the tool named none; null when it named a terminal
  that is not live (callers keep their selection instead of showing the wrong one)
- `summarizeThreadTerminals(terminals)`: one `{count, state}` for a thread
  card. `active` if any terminal is active, else the default terminal's state
- `terminalDisplayName(...)` (`t2 · dev server`), `upsertThreadTerminal` /
  `removeThreadTerminal`, `terminalsFromToolPayload(payload)` (the live list in
  a successful `terminal.open` / `terminal.close` / `terminal.list` result;
  each entry must carry `session_id` and `machine_id`, else the payload yields
  no list and the thread row stays the source),
  `isTerminalToolName`, and `transcriptUsesSeveralTerminals(messages)` (true once
  loaded tool rows show two handles or an open/close)

`ThreadTerminal` is `ApiThreadTerminal`: thread rows and tool-result terminal
lists (`terminalListEntry` in `service/src/agent/terminal-tool-executor.ts`)
both name each terminal's machine.

Node-tested in `thread-terminals.test.ts`.

### `agent-environment.ts`

`newChatRecoveryState` uses the active Bud inventory and live presence before thread creation.
Terminal presence updates a known grant only. The default controls the
environment mode and local preview availability. Any connected grant
enables terminal work. `machineRecovery` distinguishes missing grants,
disconnection, secondary access and an incompatible CLI.
`agent-environment.test.ts` covers changes of presence and unknown machines.

`use-thread-list.ts` exposes `machineRevision` for feed readiness, presence,
foreground return and manual refresh. The route reloads the authorized
environment and scoped models without replaying stale conversation state.
`client-recovery.test.tsx` checks invalidation. `invocation-state.ts`
includes the latest start time for machine and model waits when supplied.

### `use-thread-terminals.ts`

The thread's live terminal list and the pane's selection, owned by the thread
route. Ownership: every request goes through `/api/threads/:threadId/terminals…`,
which the service authorizes through the owned thread; the hook holds no
cross-thread state (the route remounts it per owner and thread).

- the thread row's `terminals` is the source of truth and replaces the local
  list whenever the row changes; local changes are applied at once so the pane
  does not wait for the owner feed: the default the pane resolved
  (`noteTerminal`), a terminal the service reports gone (`forgetTerminal`), a
  local open or close, and tool results (`applyToolPayload`)
- `selectedSessionId` = `selectTerminalSessionId(terminals, preferred)`: when
  the selected terminal closes, here or elsewhere, selection falls back to the
  default, then the oldest; null when the thread has none
- `initialTarget`: a terminal tool already pending when the thread opened
  selects the terminal it names
- `followTool(target)`: select the terminal a tool call names (used by the
  route's terminal auto-open); an unknown terminal leaves the selection alone
- `openTerminal()`: `POST /terminals {request_key}`. One key per user action,
  kept across a network failure or 5xx so the retry returns the terminal the
  first attempt may have opened, and discarded once the service answers. The
  new terminal is selected. `409 terminal_limit_reached` becomes a `notice`
  naming the limit; `409 no_machine` ("This Bud has no machine yet.") and
  `409 machine_not_granted` are notices too
- `closeTerminal(sessionId)`: `DELETE /terminals/:sessionId` (404 counts as
  closed); failures become a `notice`

`use-thread-terminals.test.tsx` mounts the hook: row-driven fallback, pending
tool selection, tool-result list adoption, request-key reuse only on retry,
the limit notice, the no-machine notice, and close success/failure.

### `terminal-tag-context.ts`

`TerminalTagContext` / `useShowTerminalTags()`: whether terminal tool rows
name their terminal. The thread route provides true once the thread has more
than one live terminal or its loaded transcript shows several; default false,
so single-terminal threads render as before.

### `terminal-input-queue.ts`

Pure queue policy for terminal input typed while the terminal is disconnected.

**Responsibilities**:
- queue input chunks in order up to `TERMINAL_INPUT_QUEUE_MAX_BYTES` (8 KiB)
- drop the oldest queued chunks beyond the cap (trimming a single oversized
  chunk to its tail on a UTF-8 code point boundary) and report dropped bytes
- drain the queue as one ordered payload for flush-on-reconnect

### `terminal-input-queue.test.ts`

Node-runner coverage for ordered accumulation, drop-oldest overflow, oversized
single-chunk tail trimming, and UTF-8 boundary safety.

### `terminal-grid-state.ts`

Grid-sync client reducer (plan/terminal-grid-sync phase 2): applies
`terminal.grid` frames (proto §6.8.2) — full seeds, contiguous deltas patch
rows, §6.8.5 `row_shift` frames splice the viewport (identity-preserving for
row memoization) before dirty rows apply, generation gaps/size mismatches
return a `discontinuity` signal, full frames recover from anything
(recording a scrollback seam across missed generations). Dirty rows (and
full-frame rewrites at unchanged geometry) preserve the previous row-array
identity when content is run-for-run equal (`gridRowsEqual`) so row
memoization leaves unchanged DOM — and native selection in it — untouched;
`scrollbackStart` tracks the absolute index of `scrollback[0]` across cap
trims for stable renderer keys. The cursor carries
optional DECSCUSR `shape`/`blink` facts (§6.8.6). Accumulates scrollback pushes (capped 5000, drops counted),
seeds scrollback from snapshot `history_text`, and resolves run colors
(named/256/truecolor) to CSS. Pure; node-tested in
`terminal-grid-state.test.ts`.

### `terminal-renderer.ts`

Terminal renderer selection: `?renderer=` URL override →
`localStorage["bud.terminal.renderer"]` → `grid` default. Resolved once per
mount.

### `terminal-prediction.ts`

Predictive local echo engine (grid-sync phase 3, §6.8.3): pure ghost-tail
state — printable bursts accumulate as pending ghost text, backspace edits the
unflushed tail, every input flush assigns a client seq, frames'
`applied_input_seq` retire covered chunks, and anything unpredictable
(control keys, Enter, gate closure, failed posts, reconnects) clears all
ghosts. Node-tested in `terminal-prediction.test.ts`.

### `terminal-mouse.ts`

Mouse event encoding for the grid renderer (§6.8.4): SGR (preferred) and
legacy X10 (coordinates clamped to the UTF-8-safe range), modifier bits,
wheel buttons, the alternate-scroll arrow fallback, and the DECCKM SS3
rewrite for cursor keys. Pure; node-tested in `terminal-mouse.test.ts`.

### `terminal-command-state.ts`

Pure reducer for the terminal pane's command lifecycle chip, driven by typed
`terminal.event` payloads (no heuristic activity inference): `command_started`
→ running, `command_finished` → exit code (persists until the next command),
`child_exited` → cleared, all other events pass through unchanged.

### `terminal-command-state.test.ts`

Node-runner coverage for command lifecycle transitions, exit-code handling,
chip persistence/supersession, child-exit clearing, and malformed-payload
tolerance.

### `terminal-interrupt.ts`

`showTerminalInterrupt`: fact-gated visibility for the contextual Interrupt
(Ctrl+C) affordance. Precedence: full-screen suppression first — alt screen
(grid fact) or `tui` mode (event fact, bytes renderer) hides it even while
the launching command is still open (a TUI launched as a command keeps the
chip `running` for its whole run; Ctrl+C there is a keystroke, not "stop").
Then an open command shows it (both renderers); then, with grid frames
seeded, the closed predictive-echo gate (`!predict_ok`) shows it — covering
busy REPLs, `unknown` mode, and password prompts. Hidden at idle prompts,
when disconnected, and on the bytes renderer without an open command. Pure;
node-tested in `terminal-interrupt.test.ts`.

### `use-terminal-session.ts`

Terminal session/xterm ownership for the existing-thread route. One hook
instance renders ONE terminal: `sessionId` names it, and every request uses
the per-session routes under `/api/threads/:threadId/terminals/:sessionId/`.
Changing `sessionId` (or the thread) closes the stream, clears the view and
input buffers, and starts a fresh ensure → snapshot → stream for the new one.

Lost terminals (agent-architecture phase 1b): a `409 terminal_lost` from
`ensure` or `snapshot`, or a `terminal.status` event with state `lost`, puts
the hook in `terminalState: 'lost'` with `terminalLostReason`. That is not an
outage: the retry timer is cleared, the view and input buffers are dropped,
and no input, resize or snapshot is sent while lost. The event stream stays
attached (it touches nothing on the machine), so a restart by the agent or
another tab is seen: any later status reconnects from scratch.
`restartTerminal()` posts `/restart` and reconnects; `restartingTerminal` is
true while it is in flight. `ThreadTerminalTabs` marks a lost terminal's tab
"ended" from the thread row's terminal `state`.

**First-view bootstrap**: with `sessionId` null (no terminal selected, the
thread has none yet) the hook posts `/terminals {ensure_default: true}`, which
returns the thread's default terminal and creates it only when there is none,
then adopts that session, reports it through `onTerminalResolved`, and runs
`/terminals/:sessionId/ensure`. The caller passing the same id back does not
reconnect. When the caller goes from a session back to null (its list emptied)
the adopted default is dropped and the next view resolves a new one. A
definitive `404 no_terminal_session` (closed elsewhere) calls
`onTerminalGone(sessionId)` and stops, so the owner can select another. A
`409 no_machine` on the bootstrap (the Bud has no machine) stops without
retries and leaves `terminalState` `no_machine`, which the pane shows as
unavailable.

**Machine presence**: the hook takes no Bud id. It reports presence through
`updateMachineStatus(machineId, status)` for the machine the terminal runs on:
`ensure` names it (`machine_id` in the response and in the `503
machine_offline` body), and `terminal.machine_offline` /
`terminal.machine_online` carry `machine_id` in their payload. `terminalState`
is `machine_offline` while that machine is disconnected.

**Responsibilities**:
- initialize and dispose the xterm instance plus `FitAddon`
- translate browser keyboard/paste events into explicit terminal input bytes
- batch terminal input and post resize/input mutations to the selected terminal's endpoints
- queue typed input while disconnected (bounded drop-oldest policy via
  `terminal-input-queue.ts`), flush it in order on reconnect, and surface an
  `terminalInputQueued` state instead of silently discarding keystrokes
- resolve the session (see the bootstrap above), then establish the view per the
  `terminal-resume.ts` plan: on initial mount / `output_gap` / machine
  offline→online, fetch `GET /terminals/:sessionId/snapshot?lines=1000` (emulator
  scrollback + visible screen), `term.reset()`, render it, and open the SSE
  stream at `?from_offset=<ring_next_offset>`
- on routine reconnects, resume the SSE stream from the highest applied output
  end-offset (tracked via `terminal.output` SSE event ids) with no
  `term.reset()` and no snapshot — the server replays the missed range on one
  ordered stream
- fall back to the legacy byte-tail history replay
  (`/terminals/:sessionId/history?bytes=131072`, with its truncation banner) only when the
  snapshot endpoint is unavailable; the snapshot path clears the banner
- decode streamed `terminal.output` chunks through one persistent streaming
  `TextDecoder` per SSE connection (`createTerminalStreamDecoder`), reset on
  `term.reset()` and on each new connection, fixing UTF-8 chunk-boundary
  corruption
- recover the daemon-side PTY through `terminals/:sessionId/ensure` (idempotent, no
  history replay of its own)
- reconnect transport on EventSource errors and the missed-heartbeat watchdog;
  one visit-local scheduler also reconciles machine availability and required snapshots
  (the 5s status-staleness heuristic is gone)
- reduce typed `terminal.event` payloads into session facts (`mode_changed`)
  and the command lifecycle chip (`command_started` / `command_finished` /
  `child_exited`); `output_gap` forces a re-snapshot reconnect
- expose narrow terminal UI state such as connection status, session facts,
  command chip, queued-input flag, truncation, and disconnect overlay
  visibility
- renderer selection (grid-sync phase 2): `terminal-renderer.ts` resolves
  `grid` (default) vs `bytes` (legacy xterm fallback) once per mount. In grid mode xterm is
  never instantiated; the SSE stream connects with `?grid=1` and no
  `from_offset`, `terminal.grid` frames reduce through
  `terminal-grid-state.ts` (discontinuity ⇒ reconnect; the watch re-arm
  ships a fresh full frame), the snapshot seeds scrollback only, and
  `terminal.output` counts only as stream liveness
- input POSTs are strictly serialized through a promise chain: concurrent
  fetches ride parallel HTTP connections and can arrive out of order,
  reordering typed bytes at the PTY (surfaced by leading-edge per-keystroke
  flushing; the E2E's intermittent "perl- e" command corruption was this)
- predictive echo (§6.8.3): keystrokes ghost via `terminal-prediction.ts`
  while the latest frame's `predict_ok` gate is open; flushes carry `seq` on
  the input POST; frame `applied_input_seq` retires chunks; the hook exposes
  `terminalPredictionGhost` for the grid pane

**Exports**:
- `useTerminalSession(...)` (returns `currentSessionId` — the session being
  rendered — plus `terminalRenderer`, `terminalGridState`,
  `sendTerminalInput`, `sendTerminalResize` for the grid pane)
- `TerminalConnectionState`
- `TerminalSessionFacts` / `TerminalMode` / `TerminalIntegration`
- `TerminalCommandChip` (re-export)

**Route contract**:
- the route still owns terminal-specific presentation such as the overlays, status bar, and terminal menu wiring
- the hook owns xterm lifecycle, terminal transport, reconnect policy, and machine online/offline recovery behavior

## TODO

- Add deeper hook/integration coverage for transcript reconciliation flows beyond the extracted pure helper tests
- Add deeper hook/integration coverage for agent-stream heartbeat timeout, reconnect, and explicit resync-required behavior
- Extend mounted terminal recovery coverage to physical browser/network and bytes-renderer presentation acceptance
- Add browser-level visual regression coverage for terminal/file-viewer overlay, header, and xterm geometry behavior

---

*Referenced by: [../features.spec.md](../features.spec.md)*

## Durable invocation recovery

Browser handoffs use the existing `pending_tool` shape with durable waiting
invocation evidence even when the process-local runtime is inactive. The message
overlay preserves original call/client identity and marks the row pending;
`agent-work-projection.ts` keeps it outside collapsed work until resolved. The
first-party handoff renderer opens the separately authenticated viewer. Images and
human input never pass through these transcript helpers.

`browser-handoff-state.test.ts` covers inactive-runtime recovery, stable identity,
duplicate snapshots, canonical-return precedence and removal of cleared prompts.
The live stream classifies browser handoff as waiting for user immediately, so it
does not keep a work spinner running until the next metadata poll.

`invocation-state.ts` projects reserved/queued/offline/review/expired status independently of process-local activity and provides a lifecycle revision that ignores heartbeat-only updates. `invocation-state.test.ts` covers reservation priority, selected-model waits, stale-runtime suppression, refresh revisions, cold question recovery and completed-result precedence. Transcript overlays restore `pending_questions` with stable IDs and timestamps even after a service restart; canonical results win over stale pending snapshots. Durable answer responses refresh bootstrap.

The lifecycle revision also includes pending app-request identity/version/status,
so creation and resolution refresh thread bootstrap even when the invocation is
still waiting. Focused tests cover additions, removals and decision changes.

Automation proposal identity/version/status also participates in the lifecycle
revision. Transcript overlays recover pending activation reviews from durable
`pending_automation_requests` with original client IDs and creation times.
An explicit empty array suppresses stale runtime proposal snapshots; canonical
tool results win over pending reviews. Missing client IDs are not invented.
`invocation-state.test.ts` covers cold recovery, deduplication, terminal-result
precedence, cleared reviews and older-service fallback.

`agent-work-projection.ts` keeps pending approval reviews outside collapsed
work so human decisions remain visible. Settled and failed approval results
join their turn's Worked for group, including continuation results whose tool
identity exists only in content. `automation-review-projection.test.ts` covers
all three approval tools, pending-to-canonical replacement, stable group identity
and preservation of the final assistant response.

Existing-contact reviews follow the same recovery rules through the separate
`pending_bootstrap_requests` field and `automations_request_existing_contacts`
tool identity. Their identity/version/status changes refresh the transcript,
explicit empty arrays suppress stale runtime prompts, and canonical results win.
Both review kinds remain outside collapsed work while pending. Pure recovery/projection tests
cover the new kind; its visible review controls and live SSE integration remain
pending.


App permission requests now use the same canonical pending overlay seam:
`pending_data_requests` restores original client/call/turn/time metadata,
an explicit empty array suppresses stale runtime tools, and canonical results
win over older snapshots. Pending `data_request_api_key` rows stay visible;
settled results collapse into work. `thread-message-state.test.ts` covers recovery,
deduplication, settlement precedence and empty-array cleanup.

A failed invocation with `outcome_code: invalid_model` displays an actionable model-unavailable message: choose a supported model and update/review any affected automation. Other failure labels remain generic.

## Output activity replaces draft-based spinner suppression

`assistant-activity-indicator-state.ts` consumes service `output_activity` from
snapshots and `agent.output_activity` through `use-agent-stream.ts`. Text and
awaiting-completion suppress progress; working permits it despite an unfinished
draft. The previous message-done suppression timer is removed. Final/wait and
compaction precedence remain; no provider logic or inactivity timer is added.
The gate tests cover snapshots, transitions, stale clears/finals and new turns.
The gate also carries `toolWriting`, the tool call the service says the model is
writing, only while working; `use-agent-stream.ts` parses it from the event and
`describeToolWriting` turns it into the indicator label (tool in words, then
size and elapsed time once the call has run 3 s).
See [design](../../../../design/assistant-output-activity.md).

## Web parity reconciliation contract (September 13, 2026)

The hook publishes from a synchronous message ref, so several stream callbacks in
one tick cannot read an effect-delayed collection. Initial overlays are computed
once. Every latest-page application shares `mergeLatestBootstrapState`; omission
is not deletion. Loaded canonical history and older-page exhaustion/cursor survive
bounded latest refreshes. Live/optimistic mutations are protected by client ID;
initial assistant/reasoning drafts are protected too. Pending permission overlays
remain governed by canonical request snapshots rather than sticky protection.

Matching canonical acknowledgements can settle protected rows; otherwise local
content wins until the visit ends. The API has no per-message revision contract,
so this does not resolve arbitrary cross-client edits. Explicit local removal IDs
block stale resurrection, and a deliberate retry can reuse an ID. Canonical
assistant/reasoning/tool receipt upserts in place instead of deleting a turn's
other drafts; synthetic-to-canonical receipt preserves its original timestamp.

Older requests capture selection identity and cursor, fencing responses, errors
and finally cleanup across A → B → A or unmount. Duplicate-only pages may advance
the cursor, while a repeated cursor ends automatic pagination. Before publication,
a local `bud:before-history-prepend` event on the scroll element delegates anchor
placement to `use-transcript-viewport`; the hook no longer writes scroll offsets.

`use-agent-stream` passes existing `message_done.segment_kind`/`assistant_phase`
through without waiting for `agent.message` persistence. Active-source checks fence
obsolete events; `onStreamEvent` lets the route invalidate in-flight snapshots on
transcript activity. No SSE shape or backend behavior is changed. Mounted hook
race coverage lives in `components/workbench/streaming-parity.test.tsx`.

Spinner snapshot precedence: `getStatusFromAgentState` applies durable recovery,
finished/offline/review and pending-input rules when accepting a snapshot. The
route then derives progress only from that UI status plus the output-activity gate.
It must not recheck the older durable snapshot during render after a fresh SSE
working event has advanced status. Tests cover dispatching → working with an idle
snapshot, text/completion suppression and recovered terminal/wait states. Web ThinkingIndicator reserves space immediately and reveals ordinary progress
after a 500 ms visual grace, independently of execution eligibility.

Startup progress also covers durable pending/leased/running admission before the
process-local runtime becomes active: `getStatusFromAgentState` returns dispatching,
not idle. This keeps the immediate post-send refresh from removing the response
slot. Blocked, waiting, retry and terminal invocations do not receive this fallback.
Regression tests cover optimistic send → admission → working → text and all
inactive waiting/terminal outcomes.

Spinner reveal now bypasses the startup grace once accepted normalized output
activity has started. Text/wait/final eligibility still wins; without a signal,
the 500 ms fallback reveals progress in the immediately reserved row. See
[working-signal debug note](/debug/web-spinner-working-signal.md).

## Browser wait recovery

`thread-message-state.ts` overlays every `pending_browser_waits` entry independently
of the latest turn, keyed by original client ID. Canonical tool results win; empty
inventory removes synthetic waits. Pending return-control rows stay outside work
folds; resolved results regroup normally. Existing tool-call events mark waiting
for user when `args.wait_kind=return_control`. No additional polling is introduced.

## Service-owned Worked for duration

`turn-timing.ts` validates and idempotently merges settled timing by turn ID;
`turn-timing.test.ts` covers absent, null, duplicate and invalid entries.
`use-thread-messages.ts` merges page/state/SSE totals while preserving older loaded
timings; the authenticated owner/thread route remount resets the map.
`use-agent-stream.ts` handles `agent.turn_timing` without changing activity/status.
The projector reads only this service total, once on the last loaded completed
work fragment for a turn. Missing/null means plain Worked; no artifact fallback.
Duration participates in row memoization, leaving unrelated rows unchanged.
Projection and mounted parity tests cover before/after-final arrival, repeated
refreshes, pagination and thread changes. See [plan](../../../../plan/service-owned-turn-timing.md).

## Client recovery cleanup (Phase 7e)

`use-terminal-session.ts` owns one serial recovery attempt and one pending timer
per thread visit. A successful ensure precedes a required live snapshot. Offline
failures preserve rendered output and the presence stream; initial empty bytes
views can use authorized persisted history. Snapshot-required remains set until
snapshot application. Routine grid reconnects re-arm the stream without resetting
scrollback; byte reconnects keep the durable offset. Session records are acquired
once per visit, rather than recreated on every transport retry.

Offline probes back off 2/4/8/16/30 seconds, reset only after view preparation and
an OPEN stream. Machine-online bypasses delay; a notification during a failed attempt
retains one wake-up, while a successful attempt absorbs it. CONNECTING sources do
not run connected-stream probes. The fallback resumes on open, including initial
offline mounts and missed presence events. Transport retry retains the existing
500 ms stepped policy. Requests and decoded responses are visit-abort fenced;
obsolete source callbacks cannot log, publish or recover. Definitive resource/auth
loss stops retries and clears protected terminal state. Failed input is not replayed;
existing never-sent input queue behavior is preserved and fenced across visits.

Agent recovery logs stable triggers and bounded failure classes. Bootstrap success
is reported as recovery only after the replacement stream opens. Thread changes
reset cursor initialization even when initial cursor values match; cleanup closes
the latest replacement source and watchdog, rather than only the original source.
Definitive bootstrap HTTP failures stop retries. No cursor/SSE wire changes.

- `recovery-diagnostics.ts`: local episode diagnostics, sanitized status/code
  classification, and offline/inventory backoff values. No global connectivity
  state or request scheduler. Logs info for transitions, debug for attempts/delays,
  and warnings for changed unexpected failure classes; raw bodies/events are absent.
- `client-recovery.test.tsx`: mounted terminal/agent/inventory tests with deferred
  responses and a fake clock/EventSource. Terminal cases use the per-session
  routes and also cover the default bootstrap (one `ensure_default` post, no
  reconnect when the owner adopts the id), switching the selected terminal
  (old stream closed, view replaced), and a terminal closed elsewhere
  (`onTerminalGone`, no retries, a cleared selection resolves a new default). Covers offline request counts, online
  races, missed notifications, transport failures, output continuity, Strict Mode,
  auth/resource stops, thread changes, inventory backoff and diagnostic deduplication.

See [Phase 7e](../../../../plan/bud-owned-browser/repl-phase-7e-client-recovery-cleanup.md)
and [validation](../../../../debug/dev-console-outage-and-recovery-noise.md).
Physical service/daemon/network interruption acceptance remains outstanding.

## Browser inventory validation (Phase 7f)

`client-recovery.test.tsx` now drives browser inventory through the shared browser
state-feed fixture. Initial readiness and relevant changes trigger reads;
transient failures retain bounded retry coverage. Thread-owned terminal/agent
stream recovery remains unchanged by the browser polling removal. See the browser
feature spec for feed ownership, hidden/resume behavior and idle-count tests.

## Invocation lifecycle stream

`use-agent-stream.ts` validates and forwards `agent.invocation_changed`, advancing
the stream cursor and fencing in-flight snapshots without inferring model output.
`invocation-state.ts` merges bounded canonical invocations by identity, retaining
reservation priority and rejecting older attempts/lifecycle stages, including
same-millisecond replay over a newer snapshot. Claim always advances attempt;
waiting/retry to leased therefore remains valid. Unknown events are ignored.
`origin` is `human`, `automation` or `agent` (a turn started by another
thread's input or a `thread_wait` delivery); before 2026-12-08 `agent` events
were rejected, so a delivery turn read as running stayed running and the
composer kept showing Stop.
The route updates durable notices/cancellation/progress directly. Existing
transcript recovery remains until the Phase 3 writer/replay gates are complete.

## Bounded list and transcript recovery

`thread-list-state.ts` / `.test.ts` own a capped sorted window, snapshot checkpoint,
128 buffered patches, exact sequence checks and refill detection. `use-thread-list.ts`
subscribes to the owner feed (and hands its `machine_presence` events to the optional
`onMachinePresence(machineId, status)` argument; they count as frames for the heartbeat check), serializes bounded snapshots, fences obsolete reads,
recovers on reconnect/foreground/heartbeat loss, and exposes older/latest navigation.
`client-recovery.test.tsx` additionally mounts this hook to exercise races and prove
normal patches do not GET. `thread-message-state.ts` guards canonical rows from
replayed drafts/calls/inserts. `use-thread-messages.ts` reconciles loaded canonical
IDs in 200-row batches with scope/row-identity fencing; missing requested IDs remove
only those rows. `use-agent-stream.ts` handles transcript inserts/invalidations.

## Compact tool and optional budget adoption

`use-context-budget.ts` owns the optional meter inside the owner/thread-keyed
workbench. It loads `/context-budget` after mount when no nonstale snapshot is supplied and on accepted open recovery,
without applying that response's lifecycle, messages or stream cursor. Omitted
budget values preserve the current meter; explicit null clears it. Newer budget
snapshots abort superseded reads; unmount and request generations fence late
results. Failure retains the last known meter until a subsequent refresh.
`use-context-budget.test.tsx` covers delayed mount reads, omission/null, failure,
compaction supersession, overlapping reads and owner/thread remounts.

Pending tools from live calls and all durable inventories use `tool_payload` with
human-readable content. Metadata holds local pending/turn/timing flags, not a
second tool payload. Canonical replacement retains the existing client identity.
Work grouping reads return-control evidence from the structured payload, keeping
pending browser waits outside collapsed work. Conformance fixtures use the same
compact wire shape; old history is normalized by the service before delivery.

## Event-driven pending state and exact pagination

`use-pending-requests.ts` serializes dirty inventory reads, coalesces hints, rejects
responses superseded by a newer hint, retries failures with capped backoff and
revalidates on foreground. One backstop read runs per `PENDING_BACKSTOP_MS` (60s)
while visible, restarted by any completed read; it bounds staleness after a
missed hint and replaces the removed five-second poll. The owner/thread-keyed
route applies only pending arrays; targeted reads never move the SSE cursor.
`use-agent-stream.ts` forwards `agent.pending_requests_changed` (empty payload)
with ordinary source/cursor fencing. `invocation-state.ts` no longer exports
`invocationRevision`.

`thread-message-state.ts` exports `applyPendingRequestInventory`, replacing only
managed pending cards, preserving canonical results and unrelated live work.
`use-thread-messages.ts` clears removed pending protection and recovers rejected
old message cursors with a fresh open window while retaining protected live rows.

`use-pending-requests.test.tsx` tests ten-minute backstop counts, interval restart, hint/read races, retry,
foreground and owner changes. `client-state-refresh.test.tsx` mounts message state
to test pending-only cleanup and obsolete-cursor reset with live work preserved.
Budget tests additionally verify supplied nonstale unknown avoids duplicate reads.

`invocation-state.ts` also exports `invocationNotice` (which run state the status strip shows:
waiting and review states until they change, `failed`/`expired` as a dismissible note),
`invocationReviewPrompt` (review text built from `review.action_count` / `review.used_terminal`,
cautious wording when the facts are absent) and `readDismissedInvocationNotices` /
`dismissInvocationNotice` (per-run dismissal in local storage, last 50).

## Machine presence from the owner feed

`/api/me/thread-list/stream` also sends `machine_presence`
`{ machine_id, status: "online" | "offline" }` for the owner's machines.

- `machine-presence.ts`: `parseMachinePresence(data)` returns the payload or
  null for anything that is not a machine id with one of the two statuses
  (node-tested in `machine-presence.test.ts`); `MachinePresenceHandler` type.
- `use-thread-list.ts` delivers the events where the thread list is mounted
  (the `/$budId` layout passes `updateMachineStatus`), so the rail's status
  dots change with no terminal open.
- `use-machine-presence.ts`: `useMachinePresence(onPresence, onReconnect?)`
  opens the same feed for a screen with no thread list (`/machines`) and
  listens only for presence. `onReconnect` fires on every `ready` after the
  first: presence changed while the feed was down is not replayed, so the
  caller reloads its rows.

The feed sends changes only, never a snapshot. In the `/$budId` layout a
change missed during a feed gap stays stale until the Buds are reloaded.
<!-- SPEC:TODO --> Reload the Buds in the `/$budId` layout when the owner feed
reconnects (as `/machines` does), or have the feed send a presence snapshot on `ready`.

## Fork source

`use-fork-source.ts` exports `useThreadSource(sourceThreadId)` and the
`ThreadSource` type (`ForkSource` is the same type) for the provenance markers
at the top of a transcript. It reads the source with
`GET /api/threads/:source_id`: `found` (id, Bud, title), `deleted` on 404, or
`unavailable` on any other failure. It returns null while loading and when
there is no source id (no request is made). Requests abort on unmount and when
the id changes. Two wrappers pick the id off the opened thread, which always
carries both fields: `useForkSource(thread)` (`forked_from_thread_id`) and
`useStartedBySource(thread)` (`created_by_thread_id`).

`use-fork-source.test.tsx` mounts the hooks with the markers over a stubbed
`fetch`: titled, untitled, deleted and unreadable sources, the link and its
click handling, a thread with both markers, and threads with no source (no request).

## Threads an agent started

Ownership: every call here names the open thread, and the service authorizes
it through that owned thread (404 for another user's). Nothing is cached
across threads; the route mounts these hooks per owner and thread.

### `started-threads.ts`

Pure helpers, Node-tested in `started-threads.test.ts`:

- `startedThreadStateLabel(state)`: plain words per `ApiStartedThreadState`
  ("Queued", "Working", "Waiting for you", "Waiting on another thread",
  "Needs review", "Finished", "Failed", "Stopped", "Idle"); a state this build
  does not know reads as its own name in words
- `isSettledStartedThreadState(state)` / `startedThreadsNeedRefresh(threads)`:
  `finished`, `failed`, `stopped` and `idle` change only when something new is
  sent; any other state (including an unknown one) keeps the list refreshing
- `summarizeStartedThreads(threads)`: the collapsed line, a count per state
  with what needs the person first ("1 waiting for you · 2 working · 3 finished")
- `isThreadToolName(tool)`: `thread_start`, `thread_send`, `thread_wait`, `thread_stop`, `bud_list`
- `threadToolTargets(payload)`: `{ threadId, budId, title }[]` for a settled
  (`kind: "thread"`, `ok: true`) thread tool result: the one `thread_id` of a
  `thread_start` / `thread_send` / `thread_stop`, or each entry of a
  `thread_wait`'s `threads`. A target whose `status` is `deleted` is left out;
  `budId` is null when the entry has none. Empty for a call in flight, a
  refusal and any other tool

### `use-started-threads.ts`

`useStartedThreads(threadId, parentActive, pollMs = 5000)` returns
`{ threads, refresh }` from `GET /api/threads/:thread_id/started`. It reads on
mount, whenever `parentActive` flips (the route passes "a turn is live"), on
`refresh()` (the route calls it when a thread tool result arrives), and every
`pollMs` while the parent is active or `startedThreadsNeedRefresh(threads)`.
This discovers CLI starts during a turn. A hidden tab skips polls. Polling
ends when the parent is idle and all children are settled. A failed read keeps the last list; a stale response is dropped.

### `thread-waits.ts`

Pure helpers for the waits strip: `threadWaitHeading(wait)` ("Waiting for 1
thread", "Waiting for 2 threads", "Waiting for the first of 3"),
`isUnfinishedWaitTarget(state)` (queued, working, waiting for you: only these
can be stopped), `unfinishedWaitTargetCount(waits)` (distinct threads; "Stop
all" shows from two), and
`threadWaitTargetLabel(state)` (the started-threads labels). Node-tested in
`thread-waits.test.ts`.

### `use-thread-waits.ts`

`useThreadWaits(threadId, parentActive, pollMs = 5000)` returns
`{ waits, refresh, stop, stopping, error }` from `GET
/api/threads/:thread_id/waits`. It reads on mount, whenever `parentActive`
flips (a turn starting or ending, including the turn a delivery starts), on
`refresh()` (the route calls it after a thread tool result), and every `pollMs`
while any wait is pending; a hidden tab skips its polls. `stop(threadId?)`
posts to `…/waits/stop` and takes the waits it returns; `stopping` is the
thread id or `'all'` while it runs, and a refusal sets `error` and reads again.
A failed read keeps the last value; a stale response is dropped. Tested in
`use-thread-waits.test.tsx`.

### `use-thread-listed.ts`

`useThreadListed(thread, onChanged)` returns `{ listed, pending, error, setListed }`.
`listed` starts from the opened row and follows a reloaded one.
`setListed(next)` sends `PATCH /api/threads/:thread_id/listed`, one at a time;
on success it adopts the returned row's `listed` and hands the row to
`onChanged`; a failure becomes `error` through `describeApiError`.

`use-started-threads.test.tsx` mounts both hooks over a stubbed `fetch`: the
read on open, polling while a thread is moving and none after all settle, the
re-read on a turn change and on `refresh()`, a failed read keeping the list,
and the PATCH bodies, the returned row and a refusal for listing.

### `thread-links-context.ts`

`ThreadLinksContext` / `useThreadLinks()`: what transcript rows need to link
to other threads, provided by the thread route. All three are optional, and
the default is empty, so rows render in tests and outside the route:
`openThread(budId | null, threadId)` (in-app navigation; a null Bud asks the
route to find the thread), `budIdForThread(threadId)` (the Bud of a thread in
the started list, else null) and `budAccentColor(budId)` (a loaded Bud's
accent, else null). Two more serve rows about the Bud's own files: `budId` (the
Bud of the thread the rows belong to) and `openBudContent(budId, commit |
null)` (in-app navigation to `/$budId/content`).

## Web view listener availability

`use-web-view.ts` polls the owner and thread scoped machine list every five seconds while the Web pane and document are visible. It discards superseded responses, stops on access loss and updates metadata without replaying a bootstrap grant.

`use-web-view.test.tsx` mounts the attachment hook and checks overlapping
reads, stale opens, manual selection and unmount during a refresh.

## Browser CLI presentation

A fresh service-issued `browser_request_handoff` still reveals Browser.
Terminal output from `bud browser exec` and retained screenshot references
leave pane selection alone. On reload the existing pending card recovers
from the thread's authorized state. See the [browser pane](../browser/browser.spec.md).

`invocation-state.test.ts` checks both automation cards replace the pending terminal row with the same client ID exactly once when durable state arrives.
