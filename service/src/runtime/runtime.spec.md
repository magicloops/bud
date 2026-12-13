# runtime

Runtime managers for thread terminals and agent-stream state, plus shared SSE event buses.

## Purpose

Orchestrates terminal sessions and agent-stream state across connected bud daemons. Handles:
- Thread-scoped terminal sessions (stem-backed, terminal proto 0.3)
- Generic SSE event broadcasting for terminal streams
- Agent-thread runtime snapshots plus bounded resume state

## Files

### `agent-runtime-state.ts`

Dedicated runtime store for agent-thread in-flight state and bounded resume.

**Responsibilities**:
- Own the authoritative best-effort `/api/threads/:thread_id/agent/state` snapshot
- Allocate opaque monotonic `stream_cursor` values for active and idle snapshots
- Keep a bounded same-instance replay window with cursor checkpoints
- Support live-only no-cursor attach plus bounded cursor replay
- Require explicit `agent.resync_required` when a supplied resume cursor is too old or unknown
- Keep the runtime-owned snapshot limited to in-flight turn state, active Bud environment, client-safe active budget state, and the latest non-cancel runtime failure; browser routes may still recompute durable `environment` and `context_budget` snapshots after idle/final transitions

**Snapshot Shape**:
- `active`
- `turn_id`
- `phase`
- `can_cancel`
- `stream_cursor`
- `pending_tool` (`client_id`, `call_id`, `name`, `args`, `started_at`; terminal-tool args are exactly the model-facing args — `terminal.send` uses `raw_text` or `key`, `terminal.wait` takes no args — there is no `wait_for` decoration)
- `pending_tool` may also contain the normalized `ask_user_questions_request_v1` payload while the agent is waiting for a user response
- `draft_assistant` (`client_id`, `text`, `started_at`, `updated_at`, optional `segment_kind`)
  - `segment_kind: intermediate | final` is present after classified text completion
    and before persistence clears the draft; absent while streaming/unclassified.
    The enclosing active/phase fields do not imply durable completion.
- `draft_reasoning` (array of visible in-flight reasoning segments with `client_id`, `text`, `llm_call_id`, `index`, `provider`, `provider_model`, `started_at`, and `updated_at`)
- `environment` (client-safe current Bud mode/status and tool availability while a turn is active; route responses refresh current environment for idle and active reads)
- `context_budget` (latest active context budget decision while a turn is running; cleared on new/final idle transitions)
- `last_error` (client-safe, in-memory non-cancel agent failure snapshot with `turn_id`, stable `code`, sanitized `message`, `retryable`, and `occurred_at`; cleared when a new turn starts)
- `updated_at`

The route-level `context_budget` response prefers this runtime-owned active snapshot while a turn is running. When runtime is idle, or when no active decision has been recorded yet, the threads route computes durable state after authorization from model/catalog metadata, persisted conversation state, provider diagnostics, and compaction checkpoints.

**Phase Values**:
- `idle`
- `starting`
- `thinking`
- `tool_running`
- `waiting_for_user`
- `waiting_for_terminal` (parked on `terminal.wait` until the daemon reports the terminal settled / the command finished; superseded by a follow-up message like `waiting_for_user`)
- `streaming_message`

**Replay / Cursor Notes**:
- no-cursor agent attach is live-only
- `/agent/state` always exposes a resumable `stream_cursor`
- event-frame `id:` values on the agent stream are the same opaque runtime cursors
- replay is intentionally bounded and process-local
- resume misses surface explicit resync instead of silent live-only fallback
- non-agent thread events such as `thread.title` can advance the same cursor space without mutating the active turn phase, pending tool, or draft assistant snapshot
- service-owned activity events such as `agent.compaction_start`, `agent.compaction_done`, and `agent.compaction_failed` advance the cursor and keep the in-flight phase in `thinking` so reconnecting clients can resume after those markers
- `setDraftReasoning(...)` mirrors live `agent.reasoning_*` stream progress into `/agent/state.draft_reasoning`; finalization and failed/canceled turn cleanup clear the draft array
- `setEnvironment(...)` updates the runtime environment snapshot without emitting a standalone SSE event; `/agent/state` is the authoritative convergence surface for environment
- `setContextBudget(...)` and `clearContextBudget(...)` update the client-safe budget snapshot without emitting a standalone SSE event
- `setLastError(...)` and `clearLastError(...)` update the runtime-only failure snapshot without writing transcript rows; `finishTurn(...)` preserves it so `/agent/state` can recover missed fast failure events

### `sse-stream.ts`

`endSseStream(reply)` ends an SSE response by ending `fastify-sse-v2`'s event queue
(`reply.sseContext.source`), so the queued events are written and the plugin's pipe then ends
the response. Calling `reply.raw.end()` after `reply.sse()` let the pipe write queued events
after the end. Node raises that as an `'error'` on the response, which crashed production on
2026-12-09 ([debug note](../../../debug/sse-write-after-end-crash.md)). Every SSE stream that
closes itself uses it: the agent stream on `agent.resync_required` (both at attach and live),
and the thread-list stream. The live agent listener also removes itself after its resync and
ignores later events. `sse-stream.test.ts` runs both against a real server.

### `event-bus.ts`

Generic SSE event bus with buffering for replay.

**Classes**:
- `SseEventBus` - Base class with channel-keyed listeners and buffers
- `TerminalEventBus` - For terminal session events
- `AgentEventBus` - Legacy generic agent bus export retained for compatibility/tests; production agent-thread streaming now uses `agent-runtime-state.ts`

**Key Features**:
- **Buffering**: Stores up to 1000 events per channel for replay; `emit(..., { buffer: false })` delivers live-only (used for `terminal.grid` frames, whose state is reconstructible via watch re-arm and which would otherwise evict output events from the shared buffer)
- **Cursor-aware replay on attach**: New listeners receive buffered events, or only the events after a provided `last_event_id` / `Last-Event-ID` cursor when available
- **Replay miss fallback**: If a resume cursor is not present in the in-memory buffer, the attach falls back to live-only delivery and relies on canonical history for recovery
- **Immediate stream priming**: Any attach with zero replayable events emits a heartbeat frame so `fastify-sse-v2` opens the stream before the route returns
- **Auto-cleanup**: Empty listener sets are removed

**Methods**:

| Method | Description |
|--------|-------------|
| `emit(channelId, event)` | Broadcast event to listeners and buffer |
| `clearBuffer(channelId)` | Clear buffer (e.g., on bud disconnect) |
| `attach(channelId, reply, { lastEventId? })` | Attach Fastify reply as SSE listener with optional cursor-aware replay |
| `attachCallback(channelId, callback, { lastEventId?, replay? })` | Attach callback function as listener; `replay: false` skips the in-memory buffer replay (used by the terminal stream's byte-offset resume, which replays output from durable storage instead) |

### `agent-runtime-state.test.ts`

Standalone Node test coverage for the agent runtime snapshot and bounded-resume contract.

**Current Coverage**:
- idle snapshots expose resumable cursors
- active turns have a cursor before any visible event
- no-cursor attach is live-only
- attach after a known cursor replays only newer visible events
- stale cursors produce explicit resync
- finishing a turn returns the snapshot to idle with a fresh cursor
- context budget snapshots serialize during active turns and clear on new/final idle transitions
- environment snapshots serialize during active turns, can be updated mid-turn, and clear from runtime idle snapshots after finalization
- runtime failure snapshots serialize as `last_error`, survive failed-turn finalization, and clear when a new turn starts
- runtime snapshots expose `client_id` on both `pending_tool` and `draft_assistant`
- runtime snapshots expose `started_at` on `draft_assistant` so reconnecting clients can calculate active assistant draft duration from service timestamps
- runtime snapshots expose draft reasoning segments so reconnecting clients can recover in-flight provider reasoning before the persisted `reasoning` row is emitted
- runtime snapshots expose `started_at` on `pending_tool` so long-running tool waits remain diagnosable after reconnect
- runtime snapshots expose `pending_tool.args` exactly as the model-facing args (no effective-`wait_for` decoration; `terminal.wait` has none)
- runtime snapshots expose model-facing `terminal.send` gesture args (`command`, `raw_text`, or `key`) instead of the Bud wire `text`/`submit` fields
- runtime snapshots expose `waiting_for_user` with a pending `ask_user_questions` tool while a turn is paused for a structured response
- runtime snapshots expose `waiting_for_terminal` with a pending `terminal.wait` tool (`setPendingTerminalWait`) while a turn is parked on a terminal fact; `finishTurn` returns to `idle`
- `advanceCursor(...)` preserves in-flight runtime state while acknowledging external thread events already emitted on the shared cursor stream

### `event-bus.test.ts`

Standalone Node test coverage for the generic replay contract still used by terminal streams and shared runtime listeners.

### `terminal-session-manager.test.ts`

Standalone Node tests for the proto 0.3 terminal-session-manager composition layer.

**Current Coverage**:
- `terminal_event` routing: `mode_changed` updates runtime context, `prompt_ready` persists cwd, unknown events are ignored for processing but still forwarded verbatim as `terminal.event` SSE, `child_exited` closes the session locally
- `command_started` / `command_finished` persistence with owner stamping inherited from the session
- S-C1 ownership guard: terminal output / event / send-result / observe-result / status frames from a bud that does not own the session (or for unknown sessions) are dropped before any write, emit, or pending-request resolution
- `ensureSession(...)` forwards the durable stored end offset as `resume_from_offset`
- `getPathContextForSession(...)` returns cached cwd metadata (`reported_by: "prompt_ready_osc7"`) without daemon access

### `daemon-state.ts`

Phase 1 durable daemon-state helper for the network upgrade.

Owns:
- operation and stream lifecycle state constants/transition checks
- `DaemonStateStore` repository methods for `device_session`, `transport_session`, `bud_operation`, `bud_stream`, and `audit_event`
- optimistic state-transition updates. `transitionOperation`/`transitionStream` refuse a call when any named `from` state cannot reach `to`, before any SQL
- `failOperation`, `succeedOperation`, `closeStream`: end a row from whichever state it is in, by valid steps only (`offered` → `rejected`, `accepted`/`running` → `failed`; `offered` → `accepted` → `succeeded`; `opening` → `open` → `closed`). The proxy edges use these
- helper to mark in-flight operations/streams `unknown` when a transport session outcome is uncertain
- heartbeat/close updates for durable device and transport sessions
- reconnect-report reconciliation helpers that compare daemon-reported operations/streams with service rows and produce `reconciliation_decision` payload data
- data-plane transport finalizers use this helper to mark logical stream loss when WebSocket or HTTP/2 carriers close before runtime streams complete

### `daemon-state.test.ts`

Standalone lifecycle tests for allowed operation and stream transitions, including `unknown` reconnect-recovery paths.

### `terminal-session-manager.ts`

Thread-scoped terminal session composition root.

**TerminalSessionManager Class**:

`TerminalSessionManager` now composes the extracted `runtime/terminal/*` helpers instead of directly owning every terminal concern.

**Key Methods**:

| Method | Description |
|--------|-------------|
| `openTerminal(input)` | The one way a terminal row is created (see `terminal/terminal.spec.md`). `mode: "default"` returns the thread's default terminal, opening it on first use; `mode: "explicit"` opens another, idempotent by `requestKey`. Enforces the 8-terminal cap |
| `getSessionByHandle(threadId, handle)` / `listSessionsForThread(threadId)` / `getThreadSession(threadId, sessionId)` | Live terminal by handle (`t2`); every live terminal of a thread, oldest first; a session addressed by id that resolves only if it belongs to that thread (what thread-scoped routes use) |
| `isMachineOnline(budId)` / `getMachineTransportStatus(budId)` | Expose current daemon transport availability for route/agent environment resolution |
| `getDefaultSessionForThread(threadId)` | The thread's live default terminal: the one a tool call uses when it names none. No code looks a terminal up by thread id alone any more |
| `getSession(sessionId)` | Get by ID |
| `getPathContextForSession(sessionId)` | Return cached daemon cwd as `terminal_cwd_v1` metadata (`reported_by: "prompt_ready_osc7"`) when available |
| `getPathContextForThread(threadId)` | Return cached daemon cwd for the active thread session without querying Bud |
| `getSessionContext(sessionId)` | Daemon-reported runtime facts: `mode`, `integration`, latest `cwd` |
| `ensureSession(sessionId)` | Send `terminal_ensure` with `resume_from_offset` = highest durably stored end offset |
| `sendInput(sessionId, data, options)` | Forward raw browser input (`terminal_input { session_id, data }`) with user audit metadata |
| `sendResize(sessionId, cols, rows)` | Resize terminal |
| `closeSession(sessionId, reason)` | Close session |
| `observeTerminal(sessionId, { view, lines })` | Explicit grid-backed delta/screen/history observation request-response (results may carry the `ringNextOffset` stream watermark) |
| `sendInteraction(sessionId, { text?, submit?, key?, await? }, options)` | Request-response gesture dispatch; resolves `{ dispatched, outcome }` |
| `interruptRunningCommands(threadId)` | Send `ctrl+c` (through `interruptSession`) to each of the thread's open, not-lost terminals on an online machine whose latest `terminal_command` has not finished; returns how many. Used when a thread is stopped from another thread (`AgentService.cancelThread(…, { interruptCommands: true })`) |
| `interruptSession(sessionId)` | Send `ctrl+c` to one terminal as a dispatch-only send, reject the older waits pending on it as `interrupted`, and return dispatch metadata. `rejectPendingRequestsForThread(threadId, …)` (agent cancel, lease loss, follow-up supersession) rejects across every live terminal of the thread and only touches those with a pending request; `closeSessionsForThread` closes them all on thread delete |
| `tailOutput(sessionId, maxBytes)` | Most recent stored output (byte-budget paginated) |
| `readOutputRange(sessionId, { startOffset, endOffset?, maxBytes })` | Offset-exact range read with covering-chunk trim and explicit truncation/continuation |
| `getStoredOutputBytes(sessionId)` | Total durably stored output bytes |
| `getCommandOutput(commandId, { maxBytes? })` | Internal API for agent tools: `terminal_command` row plus output slice by byte range (tail-kept when capped), as plain text via `terminal/command-output-text.ts`; `outputBytes` counts raw bytes |
| `getLatestCommandForSession(sessionId)` | Most recent `terminal_command` row for a session (started_at order, command_id tie-break); lets still-running `terminal.run` reports carry the dispatched command_id |
| `handleTerminalGrid(budId, sessionId, payload)` | Grid-sync (§6.8): ownership-checked live forward of `terminal_grid` frames to SSE `terminal.grid`, unbuffered, through the per-session ingest queue (generation order preserved); no storage |
| `addGridViewer(sessionId)` / `removeGridViewer(sessionId)` / `hasGridViewers(sessionId)` | Grid viewer refcount: EVERY join re-arms `terminal_grid_watch enabled:true` (a newcomer to an already-watched session needs the fresh full frame — browser-E2E finding), 1→0 sends `enabled:false`; every `ready` status also re-arms while viewers exist (daemon watch state dies with its attachment) |
| `emitMachineOfflineForSessions` / `emitMachineOnlineForSessions` | Presence events emit `buffer:false` — replayed stale presence transitions caused spurious reconnects (an infinite loop for live-only grid connections; browser-E2E finding) |
| `handleTerminalStatus(budId, sessionId, payload)` | Bud reports session state (ownership-asserted) |
| `handleTerminalOutput(budId, sessionId, payload)` | Idempotently store and broadcast offset-addressed output (ownership-asserted) |
| `handleTerminalEvent(budId, sessionId, payload)` | Route proto 0.3 semantic events, persist command rows, forward `terminal.event` SSE verbatim (ownership-asserted) |
| `handleObserveResult(budId, sessionId, payload)` | Observe result received; updates runtime mode facts before resolving the pending observe (ownership-asserted) |
| `handleSendResult(budId, sessionId, payload)` | Send result received; resolves `{ dispatched, outcome }` (ownership-asserted) |
| `startIdleChecks()` / `stopIdleChecks()` | Periodic idle-state management; destructive cleanup runs only when explicitly configured |
| `rejectPendingRequestsForThread(threadId, errorMessage)` | Reject in-flight terminal waits for the active thread session |
| `rejectPendingRequestsForMachine(budId, errorMessage)` | Reject in-flight terminal waits for all active sessions on an offline Bud |

**Ownership Guard (review finding S-C1)**:
Every inbound terminal frame handler takes the authenticated connection's `budId`, resolves the session, and asserts `session.budId === budId` before any write, SSE emit, or pending-request resolution. Mismatches and unknown sessions are logged and dropped. Gateways (`ws/bud-connection.ts`, `grpc/control-gateway.ts`, `grpc/data-gateway.ts`) only invoke these handlers for authenticated (`connected` / attached) connections.

**Session States**:
```
pending → creating → ready ↔ active ↔ idle → closed
                       ↓ (holder gone)         ↑
                      lost ── restart → pending
                        └──── close ───────────┘
```

**Lost terminals** (`plan/bud-agent-architecture/phase-1b-lost-terminals.md`):
- `handleTerminalStatus` with state `lost` (the daemon found no holder, or saw one die) calls the private `markSessionLost`: the row goes to `lost` with `lost_at` / `lost_reason`, requests pending on it are rejected with `terminal_lost`, and `terminal.status` `{ state: "lost", info: { reason } }` is emitted. The generic status update is not applied. Ignored for a closed row; a repeat changes nothing.
- An observe or send result with error `session_not_found` (all a daemon without `terminal_session_report` says) does the same and fails the request as `terminal_lost`.
- `ensureSession`, `observeTerminal`, `sendInteraction`, `sendInput`, `sendResize` and grid-watch arming send nothing for a lost terminal and fail at once with `terminal_lost`.
- `reconcileReportedSessions(machineId, liveSessionIds)`: called by both gateways on `reconnect_report` when the daemon advertises `terminal_session_report`. Each open terminal of that machine that has had a shell, is not already lost and is not in the list is asked for with an attach-only `terminal_ensure`; the daemon's `lost` reply (with the reason) marks it. Nothing is started.
- `restartTerminal(sessionId)`: the only way a shell is started for a terminal that has had one. Refused unless the row is `lost` (`not_lost`) and its machine is online (`machine_offline`, row left lost). `beginRestart` takes the row to `pending` with `started_at` cleared in one conditional update, so two restarts cannot both go ahead; the ensure that follows is therefore a `start`. Emits `terminal.status` `creating`.

**Lifecycle Notes**:
- A thread may accumulate multiple historical `terminal_session` rows over time.
- Only one non-closed session may exist for a thread at once.
- Explicit close produces a closed historical row; revisiting the thread creates a fresh session row.
- Non-closed sessions persist across Bud/service reconnects.
- The daemon terminal runtime is `stem`-backed; only the service-owned `session_id` and backend-neutral status metadata survive in the contract.
- A `child_exited` terminal event closes the session locally (mark closed, reject pending waits, emit `terminal.status: closed`) without sending `terminal_close` back to the daemon.

**Terminal Event Routing (proto 0.3, docs/proto.md §6.7.3)**:

`handleTerminalEvent(...)` processes the semantic event stream:
- `prompt_ready` → latest `cwd` cached on runtime state and persisted to `terminal_session.cwd`
- `mode_changed` → runtime `mode` / `integration` facts updated
- `command_started` / `command_finished` → `terminal_command` rows minted/finalized (idempotent on daemon `command_id`)
- `output_gap` → logged as a truncation warning
- `settled` → no service-side action (awaited outcomes arrive on `terminal_send_result.outcome`)
- `child_exited` → local session close
- unknown `event` values are ignored for processing (additive evolution)

Every `terminal_event` (including unknown ones) is forwarded verbatim to the thread's terminal SSE stream as `terminal.event`.

Ctrl+C note:
- server-side callers should reuse `sendInteraction(sessionId, { key: "ctrl+c" })` rather than adding a dedicated interrupt transport
- human interrupt controls use `interruptSession(sessionId)` for the terminal the user is looking at, which sends `key: "ctrl+c"` as a dispatch-only send (no `await`) and rejects any older pending wait on that terminal as `interrupted`

**Observe Protocol (0.3)**:

1. Service sends `terminal_observe` with `request_id`, `view` (`delta` | `screen` | `history`), and `lines`
2. Bud answers from the emulator grid: full visible grid (`screen`), damage-region text (`delta`), or recent scrollback (`history`)
3. Bud sends `terminal_observe_result` with matching `request_id` plus `mode` / `integration` / `alt_screen` / cursor facts
4. Promise resolves with the decoded text and mode facts; observe never waits server-side beyond the 30s local budget

**Send Protocol (0.3)**:

1. Service sends `terminal_send` with one structured gesture: `text` with optional `submit`, or one semantic `key`, plus optional `await: "command" | "settled"`
2. Bud dispatches through `stem`; when `await` was requested it resolves the request on the terminating event (`command_finished` or `settled`)
3. Bud sends `terminal_send_result` with `dispatched`, the mirrored `outcome` event (or `null`), and `error`
4. The service owns the timeout budget locally (`timeout_ms` is gone from the wire); byte-exact output history remains a service-side read from `terminal_session_output`

**Terminal SSE Payload Notes (§6.7.7)**:
- `terminal.output` carries `data` and `byte_offset` only (no `seq`); its SSE `id` is the stringified end offset so `Last-Event-ID` is the byte-offset resume cursor
- `terminal.event` forwards `terminal_event` frames verbatim (`session_id`, `event`, `data`, `ts`); it carries no SSE id, as do `terminal.status` / `terminal.machine_offline` / `terminal.machine_online`, so the browser cursor always remains an output byte offset
- `terminal.ready` is retired along with `terminal_ready`
- `terminal.machine_offline` and `terminal.machine_online` carry `bud_id` in snake_case
- the thread history route accepts `since_offset` at the HTTP boundary and serves it through `readOutputRange(...)` with explicit `truncated` / `next_offset` continuation
- `prompt_ready.cwd` updates `terminal_session.cwd`; message writers read the cached value later and do not query the daemon when stamping message metadata
- terminal freshness compares cached output bytes and cwd through service-owned DB/runtime state before provider calls; this path never sends a daemon observe request

### `terminal/` → [terminal/terminal.spec.md](./terminal/terminal.spec.md)

Internal terminal-runtime ownership helpers extracted from the old monolithic manager.

**Ownership Notes**:
- `openTerminal()` stamps `terminal_session.created_by_user_id` (falling back to the thread's owner) and the thread's `tenant_id`
- `sendInput(..., { userId })` writes the acting human id into `terminal_session_input_log.user_id`

## Dependencies

| Import | Purpose |
|--------|---------|
| `fastify` | Logger types |
| `ulid` | ID generation |
| `drizzle-orm` | Query helpers |
| `../db/client.js` | Database access |
| `../db/schema.js` | Table schemas |
| `../config.js` | Configuration values |
| `../agent/context-budget-state.js` | Client-safe active context budget snapshot type |
| `../transport/*.js` | Daemon transport router interface and current WebSocket adapter |
| `../terminal/types.js` | Type definitions |
| `./terminal/*` | Extracted lifecycle/dispatch/output/command/runtime/idle helpers |
| `./daemon-state.js` | Phase 1 daemon operation/stream/session persistence helpers |

## Configuration Used

- `config.terminalIdleTimeoutMinutes` - Mark idle after (default: 30)
- `config.terminalIdleCleanupHours` - Close after idle only when explicitly enabled (default: 0 / disabled)
- `config.terminalIdleCheckIntervalMinutes` - Check frequency (default: 5)

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Model output activity

`output_activity` is a nullable `{ llm_call_id, state, tool? }` snapshot value, with
`working | text | awaiting_completion` states. `tool` (`AgentToolWriting`:
`name`, `bytes`, `started_at`) names the tool call the model is writing and is
kept only in `working`: `setOutputActivity` takes it as an optional argument
(omitted keeps the one already named for that call, `null` removes it), and a
change of size is published like a transition. `clearToolWriting` removes it
when the model call ends, leaving the state as it was. `setOutputActivity` publishes
`agent.output_activity` only on transitions, updating the snapshot and cursor
before listeners run. Turn/call guards reject obsolete completions. Lifecycle
handoffs clear it; clearing a draft alone preserves final-answer suppression.
Snapshot updates cannot roll their cursor behind a handoff's clear event.
See [design](../../../design/assistant-output-activity.md).

## Settled timing events

Service composition publishes `agent.turn_timing` after invocation transactions
commit, through the normal thread runtime buffer/authorized SSE attachment. Data
is `{turn_id,work_duration_ms}` (nonnegative safe integer or null). This event may
follow `final`; it changes neither execution status nor output activity. Durable
page/state reads recover timing after a replay miss. No timer or runtime ledger.

## Publication failure recovery

`AgentRuntimeStateManager.invalidateReplay()` discards prior replay continuity and
notifies live thread listeners with `agent.resync_required` /
`reason: publication_failed`. Old cursors then require canonical bootstrap. The
invocation lifecycle publisher uses this when a committed state cannot be emitted;
execution truth remains in PostgreSQL.

Tool-call events and pending-tool snapshots add the shared client presentation
projection from `agent/message-view.ts`; call args remain distinct from results.

Thread open uses `getSnapshot(threadId, true)` to insert a fresh checkpoint before
canonical queries while preserving the same synchronous overlay. Ordinary state
reads retain their existing cursor behavior. This prevents repaired transcript
invalidations replaying forever. Runtime regression tests cover the boundary.

## Machine and Bud split (agent architecture phase 2a)

See [the phase 2 plan](/Users/adam/bud/plan/bud-agent-architecture/phase-2-machine-and-bud-split.md), "Implementation notes (slice 2a)".

Everything in this folder that took a `budId` meant the device and now takes a `machineId`.
`TerminalSession.machineId` is where a terminal runs. Presence events are
`terminal.machine_offline` / `terminal.machine_online` with `machine_id`, and
`TerminalPathContext` stamps `machine_id`. `DaemonStateStore` rows (`device_session`,
`transport_session`, `bud_operation`, `bud_stream`, `audit_event`) are keyed by machine.

## Durable terminal close (agent architecture phase 2b)

`TerminalSessionManager.closeSession` marks the terminal closed (which records a pending
close) and then sends `terminal_close`; delivery no longer decides anything.
`resendPendingCloses(machineId)` runs when a machine connects (from
`emitMachineOnlineForSessions`). `handleTerminalStatus` settles a pending close on `closed`
with `info.close_confirmed`, records the error on `close_failed`, and answers an unconfirmed
`closed` with a `terminal_close`; these are handled before the session lookup, because the
terminal row may be gone. `afterSessionsClosed(sessions, reason)` finishes terminals whose
rows a revocation transaction already closed.

`terminal-session-manager.ts` passes the optional dispatch callback to
the [request dispatcher](terminal/terminal.spec.md). A durable browser
handoff can release the service's response wait without sending input or
interrupting the shell.
