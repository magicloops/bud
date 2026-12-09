# Phase 1b: Terminals whose shell is gone

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Built 2026-12-01 (all slices) and committed (`6500c92`); not
deployed, daemon not released. Tested by hand 2026-12-07 (a killed holder, daemon and service
restarts, the agent meeting a lost terminal); a machine restart is still open (see the manual
test checklist).
Follows phase 1 (many terminals); independent of phases 4 and 5.

## Objective

When a terminal's holder process no longer exists (the machine restarted, or
the holder was killed), the service knows, the user sees a plain message, and the terminal restarts in
place on first use.
Nothing waits out a timeout, and no shell is replaced without the user and the
agent being told.

## Context

- Found 2026-12-01 while testing phase 4: the development machine restarted,
  and a thread with three terminals showed "Reconnecting to terminal…" in
  every pane indefinitely, with `observe_timeout` in the service log.
- Related specs: [`bud/stem/stem.spec.md`](../../bud/stem/stem.spec.md),
  [`bud/src/src.spec.md`](../../bud/src/src.spec.md),
  [`service/src/runtime/terminal/terminal.spec.md`](../../service/src/runtime/terminal/terminal.spec.md),
  [`service/src/runtime/runtime.spec.md`](../../service/src/runtime/runtime.spec.md),
  [`web/src/components/workbench/workbench.spec.md`](../../web/src/components/workbench/workbench.spec.md),
  [`docs/proto.md`](../../docs/proto.md) (§5.6 `reconnect_report`, terminal frames).
- Holders survive a daemon restart by design. They do not survive a machine
  restart, the same as a tmux server. The session directory
  (`<base>/term/<session_id>/`, including `ring.log`) does survive.

## What happens today

Read from the code on 2026-12-01; the first four were also seen happening.

1. **The daemon's answer is discarded.** For a session with no holder the
   daemon replies to `terminal_observe` with an error result
   (`session_not_found`). That frame carries no `view` or `output`;
   `TerminalObserveResultSchema` requires both, so the frame fails to parse, is
   logged at debug level and dropped. The request then times out.
2. **A resize disappears.** The daemon drops `terminal_resize` for a missing
   session (debug log only). The service logs "forwarded" and returns 200.
3. **The service does not ask.** `ensureSession` sends nothing when the row is
   `ready`, `active` or `idle` and the machine is online. The three rows were
   `idle`.
4. **The reconnect report is empty.** `reconnect_report.terminal_sessions`
   exists on the wire and is always an empty list.
5. **The other path replaces the shell silently.** When the service sees the
   daemon disconnect it sets open rows to `pending`. The next use sends
   `terminal_ensure`, and the daemon spawns a new holder under the same session
   id if none is alive. The user and the agent get a new shell with no notice
   that running programs are gone. This is what a restart of a remote machine
   does today. (In the case found, the service ran on the machine that
   restarted, so it never saw the disconnect and the rows stayed `idle`. This
   explanation is inferred, not traced.)

## Decisions already made

- **Restart on first use, in place** (reviewed 2026-12-01). A lost terminal
  keeps its session id, handle and default status. It is not restarted until
  the user asks or the agent uses it, so a machine restart does not start a
  shell for every open terminal of every old thread.
- **No history while lost** (reviewed 2026-12-01). The only history available
  without a holder is a raw tail of stored bytes, which renders badly after a
  full-screen program. Showing nothing is better than showing a broken view,
  so a lost pane shows the message only. Earlier output is shown again after
  restart if the new emulator replays the retained ring (a check in 1b.0).
- **The agent's `terminal_send` to a lost terminal fails** (reviewed
  2026-12-01): it restarts the shell, does not send the input, and returns a
  failed result that says so.
- **Nothing closes a lost terminal automatically.** The agent or the user
  closes it, or uses it, which restarts it. This matches every other open
  terminal: the idle cleanup is off by default (`TERMINAL_IDLE_CLEANUP_HOURS`
  is 0).
- **No silent replacement.** A shell is only ever started for an existing
  session by an explicit restart.

## Design

### A `lost` state

`terminal_session.state` gains `lost`: the row is open (`closed_at` null) and
its holder is known to be gone. New columns `lost_at` and `lost_reason`
(`machine_restarted`, `holder_gone`). A lost terminal:

- keeps its handle and still counts toward the eight-terminal limit;
- can be closed (the daemon confirms at once, since there is no holder);
- leaves `lost` only by restart or close.

Lifecycle becomes:

```
pending → creating → ready ↔ active → idle → closed
                       ↓ (holder gone)        ↑
                      lost ── restart → creating
                        └──── close ──────────┘
```

### Detection

| Source | Change | Catches |
|---|---|---|
| Error replies | The service accepts `terminal_observe_result` and `terminal_send_result` frames that carry only an error. `session_not_found` from the daemon marks the row lost and fails the caller at once with `terminal_lost`. | Any use of a lost terminal, with today's daemon |
| Frames with no reply | The daemon answers `terminal_resize`, `terminal_input` and `terminal_grid_watch` for a session with no holder with `terminal_status` state `lost`. | A pane that only resizes or types |
| Connect | The daemon fills `reconnect_report.terminal_sessions` with the sessions whose holder answers. The service marks every other open row of that machine lost. | A restart, before anyone opens the thread |
| Reason | The holder records the machine's boot id in `meta.json`; the daemon reports `machine_restarted` when it differs from the current one, else `holder_gone`. | Only improves the message |

An older daemon also sends an empty `terminal_sessions`, which would read as
"every terminal is lost". The daemon therefore advertises a capability in
`hello` (`terminal_session_report`), and the service reconciles only when it is
present. Remove the gate once the daemons we run are upgraded (AGENTS.md §4.7).

### `terminal_ensure` stops creating by accident

`terminal_ensure` gains `mode`: `attach` (default) or `start`.

- `attach` to a session with no holder replies `terminal_status` `lost` and
  spawns nothing.
- `start` spawns a holder. The service sends it for a terminal's first start
  and for an explicit restart, never on reconnect.

This closes the silent replacement in item 5 above.

### Restart

One service operation, `restartTerminal(sessionId)`, used by the web route and
the agent path:

1. Only from `lost`. Sets `creating`, clears `lost_at`.
2. Sends `terminal_ensure` with `mode: "start"`, the last reported `cwd`
   (the daemon's default directory if that one no longer exists), and
   `resume_from_offset`.
3. The new holder writes one line into its output before the shell starts,
   for example `[shell restarted: the machine restarted; running programs were
   lost]`. Because the line is ordinary output at ordinary byte offsets, the
   stored output, the emulator, the pane and the agent's `history` view all
   agree on where the old shell ended.
4. Byte offsets continue from the surviving `ring.log`. See the checks in
   slice 1b.0 for the case where the directory is gone.

### The agent

- `terminal_list` reports a lost terminal as `lost` with the reason. So does
  the list in the error `terminal_open` returns at the eight-terminal limit,
  so the agent can see which ones to close.
- `terminal_observe` and `terminal_wait` on a lost terminal return a normal
  tool error saying the shell is gone and that the next `terminal_send` will
  restart it. They do not restart it.
- `terminal_send` on a lost terminal restarts it and **does not send the
  input**. The result is a failed one (`ok: false`, error `terminal_restarted`)
  so it cannot be read as the command having run. It says the input was not
  sent, the shell was restarted and in which directory, and that running
  programs and shell state (environment, virtualenv, background jobs) are
  gone. The agent then decides what to run. Sending the input anyway would put a keystroke meant for a running
  program (an answer to a prompt, `ctrl+c`) into a fresh shell.
- One sentence in the base prompt's terminal section says the same.

### The web pane

In `lost` the pane shows a message ("This terminal ended when the machine
restarted. Programs that were running in it are gone.") and two buttons:
**Restart** and **Close**. It shows no history and makes no `/snapshot`,
stream or resize request. The terminal switcher marks the terminal.

Showing accurate history for a lost terminal would mean replaying `ring.log`
through an emulator with no holder. That is not in this phase.

### Ownership

No new resource. The restart route is
`POST /api/threads/:threadId/terminals/:sessionId/restart`, authorized with
`requireAuthorizedThreadAccess` and the thread's machine grant like the other
terminal routes. The agent path resolves the terminal from its own thread.
`lost_at` and `lost_reason` are written only by the service.

## Slices

### 1b.0: checks before building

- What the daemon reports when a holder dies while the daemon is connected
  (the output pump ends), and whether that should become `lost` instead of
  today's unconfirmed `closed`, which the service answers with a close.
  A shell the user ended with `exit` should stay a close.
- What a new holder does when `ring.log` is missing but the service holds a
  stored offset above zero (the directory was removed, for example by
  `bud doctor`'s stale cleanup). Offsets must not go backwards; if they would,
  the holder needs a starting offset.
- Whether attaching after a restart replays the retained ring into the new
  emulator, so `terminal_observe` `history` and `/snapshot` include output from
  before the restart.
- Confirm the explanation given for the rows staying `idle`.

### 1b.1: the service hears the daemon

`lost` state, columns and migration; tolerant parsing of error results; mark
lost on `session_not_found`; callers fail at once with `terminal_lost`. Works
against today's daemon. After this slice the reported case shows a lost
terminal within one request instead of timing out.

### 1b.2: the daemon reports

Session list in `reconnect_report` and the `hello` capability; service
reconciliation on connect; `terminal_status` `lost` for frames to a missing
session; `terminal_ensure` `mode`; boot id and reason. Needs a daemon release.

### 1b.3: restart

`restartTerminal`, the route, the restart line written by the holder, the
agent tool behaviour and the prompt sentence.

### 1b.4: the pane

Lost state in the pane and switcher (message only, no history), Restart and
Close.

## Spec files to update

- [x] `bud/stem/stem.spec.md`, `bud/src/src.spec.md`, `bud/bud.spec.md`
- [x] `service/src/runtime/terminal/terminal.spec.md`, `service/src/runtime/runtime.spec.md`
- [x] `service/src/ws/` and `service/src/routes/threads/threads.spec.md`
- [x] `service/src/agent/agent.spec.md`
- [x] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [x] `web/src/components/workbench/workbench.spec.md`
- [x] `AGENTS.md` §4.2 (lifecycle) and §4.3 (tool results); `bud.spec.md`
- [x] `plan/init-auth/validation-checklist.md` (restart route)

## Impacted contracts

- [x] WSS protocol (`reconnect_report.terminal_sessions`, `hello` capability,
  `terminal_ensure.mode`, `terminal_status` `lost`, error-only results)
- [x] SSE events: no new event. `terminal.status` carries `state: "lost"` with
  `info.reason`, and `creating` on restart
- [x] DB schema (state value, `lost_at`, `lost_reason`)
- [x] Agent tools (results for a lost terminal)
- [x] Web UI

## Test plan

- Service: error-only results parse and mark the row lost; reconciliation marks
  only rows missing from the report, only with the capability; restart is
  refused outside `lost`; `terminal_send` on a lost terminal restarts and does
  not send; close of a lost terminal completes.
- Daemon (`tests/terminal_stem.rs`, real holders): kill a holder, then check
  the report omits it, `attach` returns `lost` and spawns nothing, `start`
  spawns, the restart line is first in the output, and offsets continue.
- Web: pane and switcher in `lost`; Restart and Close.
- By hand, added to [manual-test-checklist.md](./manual-test-checklist.md)
  when built: restart the machine with three terminals open; kill one holder
  with the daemon running; restart with an agent turn in flight.

## Rollout

- Daemon release with 1b.2. Deploy the service first: it treats a daemon
  without the capability as today. Phase 2's daemon release is also pending,
  so the two can go together.
- One migration (new columns; no data change). Rows already stranded become
  lost the first time they are used or their machine reconnects.

## Not in scope

- Bringing back running programs or shell state after a restart.
- History in a lost pane (see "The web pane").
- Closing lost terminals automatically.
- An agent turn that was running when the machine went down; that is the
  existing machine-offline path.
- Mobile (deferred with the rest of this plan).

## As built (2026-12-01)

Answers to the 1b.0 checks:

- **A holder that dies while the daemon is attached** used to be announced as
  a bare `closed`, which the service answered by closing the terminal. It is
  now reported `lost` (`holder_gone`). A shell that exits still reports
  `child_exited` and closes.
- **A missing ring** would have restarted offsets at 0, below what the service
  has stored, and the output would have been taken for bytes already seen. The
  holder now takes a minimum offset (`--min-offset`, the service's
  `resume_from_offset`).
- **Replay**: attaching replays the retained ring through the new emulator, so
  after a restart the screen and scrollback hold the earlier output, the
  restart line, then the new shell. Covered by a daemon test with real holders.
- **The rows staying `idle`**: not traced further. Both paths are now covered:
  a row left `idle` is found lost on first use or at the next connect.

Differences from the design above:

- **Restart goes to `pending`, not `creating`,** with `started_at` cleared. The
  existing `ensureSession` then moves it to `creating` and sends the frame, and
  "has this terminal ever had a shell" (`started_at`) is what picks `start`
  over `attach`. No separate flag.
- **Reconciliation asks instead of inferring.** For each started terminal the
  daemon did not report, the service sends an attach-only `terminal_ensure`
  and lets the daemon's `lost` reply mark it. That is one marking path, and
  the daemon supplies the reason.
- **The reason needs no boot id in the holder's metadata.** The daemon compares
  the holder's recorded start time with the machine's boot time.
- **The pane keeps its event stream while lost.** The design said it would make
  no stream request. The stream touches nothing on the machine, and without it
  an open pane would not see the agent restart the terminal. It still makes no
  snapshot, input or resize request.
- **The restart line also resets the terminal** (leaves the alternate screen,
  clears colours, shows the cursor, turns off mouse reporting and bracketed
  paste). Without that, a shell restarted after the machine went down inside
  vim would be drawn inside vim's dead screen.
- **`terminal_send` waits up to 8 seconds** for the new shell to report ready
  before returning its failure, so the agent's next call meets a running shell.
- **Close in the lost pane does not ask for confirmation.** Nothing is running
  in it.

Not done:

- The daemon is not released, so `machine_restarted` as a reason, detection at
  connect and the restart line are in the branch only. With the released
  daemon the service still finds a lost terminal on first use and can restart
  it, with reason `holder_gone` and no line in the output.

Fixed alongside: the daemon's terminal tests left holder processes running in
temp directories (eight per run; each test's shell stayed alive). Every test
in `bud/tests/terminal_stem.rs` now takes its directory from `TestDir`, which
stops the holders under it when it is dropped, pass or fail.
