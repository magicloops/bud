# terminal

Extracted terminal-runtime ownership units used by `runtime/terminal-session-manager.ts`.

## Purpose

Splits the old all-in-one terminal session manager into narrower internal ownership seams:
- session-record lifecycle
- pending send/observe request dispatch (proto 0.3 shapes)
- offset-addressed output persistence and replay
- command lifecycle rows minted from `terminal_event` frames
- daemon-reported runtime facts (mode / integration / cwd)
- idle monitoring

All wire handling follows the terminal proto `0.3` contract (docs/proto.md §6.7): the
0.2 readiness/confidence/hints vocabulary, `terminal_ready`, `seq`, and `wait_for`
are gone from this layer.

## Files

### `session-types.ts`

Shared `SessionState` and `TerminalSession` types for the terminal runtime, including the cached daemon-reported `cwd` used by file-viewer path context and the owner-stamping fields (`createdByUserId`, `tenantId`) inherited by `terminal_command` rows.

### `session-store.ts`

Database-backed session-record lifecycle. A thread can hold several live terminals, each named by a per-thread handle (`t1`, `t2`, …) with one marked default.

- `openTerminal(input)` is the only place a terminal row is created. REST (`POST /terminals`), the agent tool (`terminal_open`) and the implicit first-use open all call it. In one transaction that locks the thread row it: returns the existing default (`mode: "default"`) or the row a previous attempt made for the same `requestKey` (`mode: "explicit"`); enforces `MAX_OPEN_TERMINALS_PER_THREAD` (8), throwing `TerminalOpenError("terminal_limit_reached")`; takes the next handle from `thread.terminal_handle_seq`, which only increases, so a closed terminal's handle is never reused; inserts the row; and marks it default when the thread has no live default. The request-key check runs before the cap, so a retry at the cap returns the original terminal. A forked thread's first terminal, when the call names no machine, starts where its source's default terminal was (`thread.fork_terminal_machine_id`, if the Bud still holds a grant to it, and `fork_terminal_cwd`); otherwise the Bud's default machine and no directory. The fork's handle counter starts at its source's, so a handle in the inherited history is never reissued.
- `getDefaultSessionForThread`, `getSessionByHandle` (live only) and `listSessionsForThread` (live, oldest first) replace the old lookup by thread alone.
- `markClosed` closes the row under the same thread-row lock and, if it was the default, promotes the oldest remaining live terminal; a thread may be left with none. A daemon-announced close (`updateStatus` with `closed`) goes through the same promotion.
- `ensureSession` sends `config.cwd` in `terminal_ensure` when the row has one: the directory given at open, or the last directory the shell reported if its holder has to be recreated.

The rest of this entry is the earlier description:
`getBudCapabilities(budId)` returns the bud row's last `hello` capabilities (the §6.7.4 `terminal_send_auto` compatibility gate reads it via `TerminalSessionManager.supportsTerminalSendAuto`).

Proto 0.3 notes:
- `ensureSession(sessionId, { resumeFromOffset })` includes `resume_from_offset` on the outbound `terminal_ensure` frame when a positive stored end offset is supplied, so the daemon backfills ring-buffered output from exactly that offset.
- `ensureSession` sends `mode: "start"` only while `started_at` is null (the terminal has never reported `ready`, or was just restarted) and `mode: "attach"` otherwise, so a reconnect can never replace a shell. For a `lost` row it sends nothing and returns `terminal_lost`.
- Lost terminals: `markLost(sessionId, reason)` sets `state = 'lost'`, `lost_at`, `lost_reason` on an open row that is not already lost and reports whether it changed anything. `beginRestart(sessionId)` is the conditional update `lost → pending` that also clears `lost_at`, `lost_reason` and `started_at`; it returns null if the row was not lost. `listStartedSessionIdsForMachine(machineId)` lists open rows with `started_at` set that are not lost: what a reconnecting machine should hold a holder for. `updateStatus` with `ready` clears the lost columns (a late `lost` that crosses a restart is undone by the shell reporting ready); closing clears them too. `suspendSessionsForMachine` and the idle monitor leave lost rows alone. `session-types.ts` adds `lost` to `SessionState`, `TerminalLostReason`, and the `TERMINAL_LOST` rejection string; `request-dispatcher.ts` rejects observe/send for a lost row before any frame is sent.
- **Geometry ownership**: the stored `cols`/`rows` on the session row are a last-known CACHE, sent on `terminal_ensure` only as a spawn-time hint (continuity for sessions ensured with no viewer attached). They are never authoritative — the live renderer (browser xterm) owns geometry and re-asserts its dimensions whenever `terminal.status` reports ready/active, and the daemon never resizes a surviving PTY from ensure config. Do not promote this row back to a source of truth.
- `updateStatus(...)` consumes the stem-backed `info` shape (`pid`, `cwd`, `cols`, `rows`, `ring_next_offset`, `mode`, `integration`); `output_log_bytes`/`started_at` are retired from the wire and `started_at` is stamped on the first `ready` transition instead.
- `updateCwd(...)` persists `prompt_ready.cwd` (OSC 7) into `terminal_session.cwd`.

### `request-dispatcher.ts`

Owns send/observe request orchestration, pending registries, result routing, and cancel/offline/session-close rejection. It receives a daemon send function from the composed transport router instead of importing the WebSocket gateway directly.

Proto 0.3 contract:
- outbound `terminal_send` carries `{ text?, submit?, key?, await? }` only; `wait_for`, `timeout_ms`, `observe_after_ms`, and the one-entry `keys` alias are gone.
- `await: "command" | "settled"` requests an awaited outcome; omitted `await` resolves on dispatch (transport ack only).
- the service owns the timeout budget locally: awaited sends use the two-minute `TERMINAL_AWAITED_SEND_TIMEOUT_MS` (long-running commands surface as actionable still-running results instead of silently pending turns), awaited observes (`terminal.wait`) use the thirty-minute `TERMINAL_WAIT_TIMEOUT_MS` (the model pays one provider call per wake, so a short budget only converts waiting into polling; the turn stays cancellable and a follow-up message supersedes it), dispatch-only sends and plain observes use `TERMINAL_DEFAULT_REQUEST_TIMEOUT_MS` (30s), and trusted callers may pass an explicit `timeoutMs`.
- outbound `terminal_observe` carries `{ view, lines, await?, quiet_ms? }` (default view `screen`); `await` (`settled` | `command`, synonyms under the knobless wait) makes it an awaited observe; `quiet_ms` is the stall window (unseen-output-quiet duration that returns control) and rides along only with `await: "settled"`.
- `terminal_send_result` resolves to `{ dispatched, outcome }` where `outcome` mirrors the terminating `terminal_event` (or `null`); `terminal_observe_result` resolves to grid-backed `{ view, output, linesCaptured, changed?, mode?, integration?, altScreen?, cursorRow?, cursorCol?, ringNextOffset?, outcome? }` — `ringNextOffset` is the stream watermark the daemon's emulator reflected at observe time, used by the snapshot route as the stream-resume cursor; `outcome` is the terminating fact of an awaited observe (absent on plain snapshots and pre-wait daemons).
- human interrupt sends can reject older pending waits as `interrupted` while excluding the new `ctrl+c` send request, avoiding an orphaned interrupt result.
- send and observe pending state still tracks output activity (latest offset, event count) for long-wait diagnostics; rejection/timeout/result logs include request id, await mode, and elapsed timing.

### `output-store.ts`

Owns terminal output persistence, byte-offset tracking, replay/tail/range queries, and terminal-output SSE emission. Reads and writes go through a small `TerminalOutputPersistence` seam (Drizzle by default, in-memory in tests).

Key behaviors:
- **Idempotent at-least-once ingest**: `(session_id, byte_offset)` is the idempotency key; inserts use `onConflictDoNothing` and stats bumps plus SSE emission are gated on the row actually inserting, so redelivered frames never double-count or re-emit.
- **`readRange(sessionId, { startOffset, endOffset?, maxBytes })`**: includes the chunk that *contains* `startOffset` (leading bytes trimmed), paginates internally in bounded batches, and reports explicit `truncated` + `nextOffset` continuation instead of silently capping row counts.
- **`tailOutput(sessionId, maxBytes)`**: serves the byte budget across as many rows as needed (backward keyset pagination), trimming mid-chunk at the budget boundary; returns `totalBytesStored` from a SUM query.
- **`getStoredEndOffset(sessionId)`**: max stored end offset, used as `terminal_ensure.resume_from_offset`.
- **SSE**: `terminal.output` payloads are offset-only (`{ data, byte_offset }`, no `seq`) and carry `id: String(byte_offset + bytes.length)` so the SSE `Last-Event-ID` doubles as the byte-offset resume cursor.
- **retention cap** (`terminalOutputSoftCapBytes`, default 100 MiB): new output is ALWAYS stored and emitted; the oldest stored chunks are pruned past the cap (the durable store is a service-side ring mirroring the daemon ring). It is NOT a lifetime cap — a lifetime cap permanently muted long-lived sessions (§A validation finding).

### `terminal-command-store.ts`

Persists `terminal_command` rows from `terminal_event` `command_started` / `command_finished` frames (daemon-minted `command_id` ULIDs). Owner stamping (`thread_id`, `bud_id`, `created_by_user_id`, `tenant_id`) inherits from the owning terminal session per AGENTS.md §4.6.

- `recordCommandStarted(...)` inserts with `onConflictDoNothing` (idempotent on redelivery).
- `recordCommandFinished(...)` finalizes `command_finished_at` / `exit_code` / output byte range; tolerates finished-without-started by inserting a complete row (started time derived from `duration_ms` when present).
- `getCommand(commandId)` backs the manager's `getCommandOutput(...)` internal API.
- `getLatestCommandForSession(sessionId)` returns the session's most recent command row (by `command_started_at`, `command_id` ULID tie-break); the manager exposes it so a timed-out/interrupted `terminal.run` can report the command_id it dispatched.
- Uses a `TerminalCommandPersistence` seam (Drizzle by default, in-memory in tests).

### `command-output-text.ts`

`commandOutputText(raw)`: a command's raw output range as the plain text a person would read, for agent tool results (applied by the manager's `getCommandOutput`). Drops escape sequences whole (OSC/DCS/APC/PM/SOS strings, including the closing OSC 133 `D` marker and ones cut off by the range end; CSI; two-byte `ESC x`) and other control characters; applies `\r` (overwrite from the line start), `\b`, CSI `K` (erase in line) and `G` (column); trims trailing spaces and blank edge lines. Not an emulator: cursor moves between lines (multi-line progress displays) are ignored. Tests: `command-output-text.test.ts` (zsh partial-line mark plus the `D` marker from a real command, colour, progress redraws, cut-off sequences, unicode).

### `runtime-state.ts`

Owns per-session daemon-reported runtime facts: `mode` (`shell|tui|repl|unknown`), `integration` (`osc133|sentinel|none`), and the latest `cwd`. Updated from `mode_changed` / `prompt_ready` terminal events, `terminal_status.info`, and observe results. The 0.2 readiness cache, pending-REPL-command tracking, and known-program heuristics are deleted.

### `idle-monitor.ts`

Periodic idle-state management wrapper.

### `request-dispatcher.test.ts`

Direct seam tests for pending observe/send rejection behavior, 0.3 frame shapes (`await` present, `wait_for`/`timeout_ms` absent), awaited-vs-dispatch timeout budgets (sends and observes, including the long `TERMINAL_WAIT_TIMEOUT_MS` for awaited observes and `quiet_ms` only on settled awaits), outcome resolution for sends and awaited observes, `ringNextOffset` watermark passthrough (present and omitted), error rejection, interrupt-excluding-self behavior, and single-gesture validation.

### `session-store.test.ts`

PostgreSQL test (`BUD_DATA_DB_TEST=1`, isolated schema) for `openTerminal`: handle allocation without reuse, default selection and promotion on close (including a daemon-announced close), request-key retries, two concurrent first uses producing one default, and two opens racing for the last slot under the cap (exactly one wins; handles stay distinct).

### `output-store.test.ts`

In-memory persistence matrix for the output store: idempotent re-insert (stats + SSE gated on first insert), mid-chunk `since_offset` reads, explicit byte-range slicing across chunks, large-range internal pagination with `truncated`/`nextOffset` continuation, tail budget reads without row caps, and offset-id SSE emission.

### `terminal-command-store.test.ts`

Command ingest matrix: started→finished flow with owner stamping, started redelivery idempotency, finished-without-started complete-row insert, finished redelivery idempotency, latest-command-for-session lookup ordering.

## Notes

`terminal-session-manager.ts` now acts as a thin composition layer over these helpers rather than directly owning every terminal concern itself, and enforces the S-C1 ownership assertion (`session.budId === authenticated budId`) before any of these helpers see an inbound frame.

---

*Parent spec: [../runtime.spec.md](../runtime.spec.md)*

## Machine and Bud split (agent architecture phase 2a)

`TerminalSessionStore.openTerminal` takes an optional `machineId`. Omitted, the terminal
opens on the default machine of the thread's Bud; named, the Bud must hold a grant to it
(`../../machines/grants.ts`). Both are resolved inside the open transaction. New
`TerminalOpenError` codes: `no_machine` (the Bud has none) and `machine_not_granted`.

## Durable terminal close (agent architecture phase 2b)

See [the phase 2 plan](/Users/adam/bud/plan/bud-agent-architecture/phase-2-machine-and-bud-split.md), "Implementation notes (slices 2b and 2c)".

- `pending-close.ts`: the `terminal_pending_close` store. `recordPendingClose` (inside a
  caller's transaction), `listPendingCloses(machineId)`, `confirmPendingClose`,
  `notePendingCloseAttempt`, `hasPendingClose`. A row is the debt "this holder must still be
  killed on this machine". It is keyed by machine and session id only, so it outlives the
  terminal row, the thread and the Bud.
- `session-store.ts`: `closeTerminalRow(tx, sessionId, { reason, holderGone })` is the one
  place a terminal row is closed. It records the pending close in the same transaction,
  unless the daemon has just proved the holder is gone, and only on the transition to closed.
  `markClosed` and `updateStatus` use it; revocation calls it inside its own transaction.
- `pending-close.test.ts` (PostgreSQL): a terminal closed while its machine is offline is
  refused at once, the close is sent on reconnect (also after a service restart), survives
  `close_failed` and a bare `closed`, cannot be settled by another machine, and is cleared by
  `close_confirmed` even after the terminal row is gone.

## Terminal CLI identity

The [CLI store](../../agent/terminal-cli-store.ts) resolves a session by its
machine and session ID. Only a live ready, active or idle terminal with
a handle and matching owner on a granted machine is eligible. It creates
no terminal or invocation. A new attachment requires a new acknowledgement.
Automations keep the destination thread's default and named terminals.
The execution generation changes separately from the shell. Existing
threads keep their shells and newly admitted threads open their own on demand.

`request-dispatcher.ts` offers a service-only callback after dispatch of
a send or awaited observe. A committed CLI handoff can detach just that
pending response and clear its timeout. Late replies cannot complete it.
`request-dispatcher.test.ts` checks that unrelated waits remain active.

## Bud content directory

`session-store.ts` supplies `BUD_CONTENT_DIR` to new shells after resolving
the session's machine grant and mirror capability. This path names the Bud
directory. Use the skill load's pinned root for execution. Existing holders
retain their environment across reconnects.
