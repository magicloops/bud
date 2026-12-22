# terminal

Daemon terminal runtime on `stem` (Bud's native terminal session manager).

## Purpose

Owns thread terminal sessions on the Bud host and implements the proto `0.3`
terminal contract (docs/proto.md §6.7). Sessions are persistent detached
holder processes (spawned by re-exec'ing the daemon binary as
`bud term-hold` through `stem::registry`); the daemon attaches with
`stem::Session`, which provides VT emulation, offset-exact ring replay, and
typed semantic events (OSC 133 command lifecycle, OSC 7 cwd, mode
classification, damage-quiet settling). The tmux backend, `TerminalBackend`
trait, capture hashing/deltas, and readiness-confidence machinery were
deleted in the Phase 2 cutover.

## Files

### `mod.rs`

Module composition; re-exports `TerminalConfig` and `TerminalManager`.

### `manager.rs`

`TerminalManager`: session lifecycle plus all `terminal_*` request handlers.

- `handle_ensure`: registry ensure (spawn or reuse holder, ring cap 8 MiB) →
  shim preparation → `Session::attach` with the service-supplied
  `resume_from_offset` (offset-exact backfill) → event pump spawn → proto 0.3
  `terminal_status` `ready` with `{pid, cwd, cols, rows, ring_next_offset,
  mode, integration}`. Re-ensure of a live session = reattach (drop the old
  attachment, attach fresh with the new resume offset). **Reattach-amnesia
  fix**: per-attachment facts are seeded from replayed stem state —
  `Session::open_command()` restores `SessionFacts.open_command` (fresh
  ULID, `open_command_screen: None` = painted) and
  `Session::saw_real_markers()` (A/B/C only; bare sentinel `D`s excluded)
  seeds `genuine_osc133`/`marker_seen` — so a reattach mid-inline-TUI no
  longer reads as "shell at a prompt" and misroutes sends into the
  command/sentinel path (debug/terminal-send-codex-endgame-
  misclassification.md). Seeding is logged. **Geometry invariant:**
  ensure `config.cols/rows` are a spawn-time hint only (used in the
  `SpawnSpec` for a fresh holder) — a surviving holder's PTY keeps its actual
  kernel winsize on reattach and is never resized from ensure config; only
  explicit `terminal_resize` changes a live PTY. The renderer owns geometry.
- `handle_send`: single gesture `{text?, submit?, key?, await?}`. Dispatch is
  serialized per session (tokio `Mutex<stem::Session>`); text goes out as an
  explicit bracketed paste when the app enabled `?2004` (`Session::paste_text`
  — chat TUIs like codex classify unbracketed burst input as a paste and
  swallow the submit), and `submit` follows with a 75ms beat + a real Enter
  keypress (the beat defeats app-side input heuristics; ordering is already
  guaranteed by the single writer). `await: "auto"` (§6.7.4, the unified
  `terminal.send`) is resolved by the daemon (`resolve_auto_await`, pure +
  unit-tested): a submitted line with no open command, no
  `interactive_foreground` evidence, in mode shell/unknown → `command`,
  otherwise `settled` (`resolved_await` on the result); the old
  `command_in_flight` refusal is gone. Every auto resolution logs its
  inputs (mode, open_command, interactive_foreground, genuine_osc133,
  submit) at info — the misroute-triage instrumentation. Input gate: while a command is open, `wait_program_ready` holds the
  write until the program is READY — painted (`SessionFacts::
  open_command_screen`, the screen at `command_started`, differs from the
  current screen) and damage-quiet — capped at `PROGRAM_READY_CAP` (10 s),
  reporting `gated_ms`/`program_ready` (raw-mode init discards pending tty
  input; typing before a TUI paints loses the text — the codex launch→send
  regression). Command-awaits likewise HOLD `interactive_started` until
  ready (or the cap: `ready:false`, `painted`). Settle-awaits use
  `await_send_settled`: the program's reaction to the gesture, settled —
  boundaries win, else damage-quiet + screen unchanged for `STALL_QUIET_MS`
  from the last change since dispatch (`data.reacted`); the old
  first-`Settled`-event rule resolved on the echo and split a chat TUI's
  reply into the next wait (the codex `exit`/`Goodbye!` misread). Command
  awaits (`await: "command"`) resolve off the pump's broadcast
  channel — settled-awaits ALSO resolve on `prompt_ready` (returning to a
  shell prompt is maximal settlement; an idle prompt never emits `settled`,
  so exits from interactive programs would otherwise ride the timeout) — *after* the session lock is released, so slow commands never block
  other sessions/heartbeats (review finding D-H1). A daemon-internal 4h
  safety cap returns `error: "TIMEOUT"`; the service owns real timeout policy.
  Command-awaits on a genuinely OSC 133 shell (`genuine_osc133` at dispatch)
  also resolve `input_absorbed` when a `settled`/`prompt_ready` arrives with
  no `command_started` since dispatch and none follows within
  `INPUT_ABSORBED_GRACE` (1.5s): the text went to a foreground program or the
  shell ran nothing — the codex-incident shape, kept as a backstop behind the
  busy guard. Sentinel command-awaits (no genuine markers) get a parallel
  backstop: a `settled`/`prompt_ready` while bracketed paste is currently
  ENABLED (`Session::bracketed_paste_active()`; shells keep `?2004` off
  while a command runs, so an enabled state at a quiet point cannot be a
  running shell command) arms the same grace and resolves `input_absorbed`
  with `bracketed_paste: true` — a misrouted send into an inline TUI fails
  in seconds with delta proof instead of riding the service budget; a fast
  real sentinel `D` still wins within the grace.
  Command-awaits also hold actively: `await_outcome` samples the visible grid
  every `COMMAND_STATIC_POLL` (250ms) and, when it has been static for
  `WAIT_STATIC_CAP` (10s, the knobless wait's `no_activity` cap) with no
  input-absorbed or interactive-readiness candidate pending, resolves
  `command_running` (`mode`, `static_ms`, `command_id` when a start marker
  arrived). A server or watcher gone idle returns in seconds instead of riding
  the service's send budget; a command whose screen keeps changing holds to
  its real `command_finished` (debug/terminal-send-server-holds-budget.md).
- Sentinel fallback (design D6c): submitted `await:"command"` text with no
  genuine OSC 133 evidence gets `; printf '\033]133;D;%s\a' "$?"` appended
  and `mark_sentinel_integration()`. The wrap decision keys off live `A`/`C`
  marker evidence (`genuine_osc133`), not the integration fact — reattach
  replay of earlier sentinel `D`s can mislabel a session `osc133`.
- `handle_observe`: emulator-grid-backed views — `screen` (full grid),
  `delta` (grid-diff v1: rows differing from the last observe/send snapshot),
  `history` (last N scrollback lines, default 200, cap 2000) — plus
  `mode`/`integration`/`alt_screen`/cursor facts. **Awaited observe**
  (`await` — values are synonyms — `quiet_ms?`; backs the knobless
  `terminal.wait`): `await_observe_outcome` races the facts, then snapshots
  (lock never held while waiting), result carries `outcome`. Boundaries
  (`command_finished`/`prompt_ready`/close) come from pump events; `stalled`
  comes from a 100ms poll over quiet+UNSEEN persistence (delta vs the
  observe baseline, window `quiet_ms` default `STALL_QUIET_MS` 1500) — an
  at-prompt shell's quiet point emits no event, so events alone cannot
  drive it; animation resets the timer.
  **Active hold**: whenever the wait would otherwise hold, a static clock
  runs against the VISIBLE grid (`screen_lines()` comparison, not damage —
  identical redraws are static, cursor blink is not content); a grid
  unchanged for `WAIT_STATIC_CAP` (10s) resolves `no_activity`
  (`data.static_ms`) — the long budget covers a visibly CHANGING terminal
  (spinner, progress bar, streaming output), never a static one
  (design/terminal-launch-proof-and-active-wait.md). Trade-off, accepted:
  a program working with no painting at all returns `no_activity` per wait
  instead of holding to its boundary.
  Start snapshot: quiet+unseen → `stalled` immediate; quiet+seen+nothing
  open → `settled` immediate; quiet+seen+open → hold with the static clock
  running. Same 4h cap.
- `handle_input`: raw browser keyboard bytes written verbatim to the PTY.
- `handle_close`: a confirmed close. It drops the in-memory session if there is
  one, then calls `stem::registry::Registry::terminate`, which finds the holder
  on disk, kills it and verifies it exited. The reply is `terminal_status`
  `closed` with `info: { close_confirmed: true, holder: "killed" | "none" }`
  only then, and `close_failed` with `info.error` otherwise. A daemon that
  restarted and has never attached to the session still kills its holder. The
  `hello` capability `terminal_close_confirmed` advertises this.
- `handle_resize`: stem resize (+ status with new geometry).
  Width SHRINKS are deferred while `SessionFacts::input_pending_at_prompt`
  is set (text/paste/raw input landed on an idle shell prompt and no
  `command_started`/`prompt_ready` followed): readline redisplays a
  multi-row line on SIGWINCH with its pre-reflow row count, duplicating the
  command and overwriting the following output rows — reproduced against
  bash 5.2/5.3 with the 75 ms paste→Enter gap (a queued shrink landed right
  after the Enter byte) and with a line composed at the prompt. The newest
  deferred geometry applies on the next `command_started`/`prompt_ready`
  (cap `RESIZE_DEFER_CAP` 3 s) via `apply_resize`, which also announces
  `ready`; grows, rows-only changes, TUI/REPL modes and open commands apply
  immediately (`debug/terminal-resize-shrink-readline-garble.md`)
  and holder kill (+ status `closed`, best-effort registry GC).
- Integration detection window: no OSC 133 marker within 5s of attach →
  `mark_no_integration()` and a daemon-emitted `mode_changed` (stem swallows
  the ModeChange from its own override methods).
- Grid watch semantics (mobile cumulative-scrollback fixes,
  debug/terminal-grid-cumulative-scrollback.md — three root-cause classes:
  unwatched backlog flush; restart-replay-ending-in-alt leaving the scroll
  watermark unanchored so the first alt-exit counted the whole replayed
  history (fixed in stem via `sync_scroll_anchor`); and duplicate holder
  delivery re-parsed by the live loop, duplicating emulator history (fixed
  in stem via the `live_cursor` clip guard; warn-logged tripwires cover any
  residual path)): `handle_grid_watch enabled`
  on a LIVE loop is an idempotent in-place re-arm (`grid_force_full` flag →
  one force-full frame; pushes survive; generation continuous); a FRESH
  watch calls `Session::reset_grid_scrollback_pending()` first so the
  backlog accumulated while unwatched (tracker runs on every feed, watch or
  not — cap 1024 + dropped counter) is never shipped as an "incremental"
  `scrollback_push` duplicating the viewer's snapshot history. Frame emission
  logs provenance (`watch_start`/`rearm`/`gate_flip`/`damage`) and warns
  with grid/anchor forensics when a frame ships ≥300 pushed rows.
- `clear_sender` drops attachments (pump/detect tasks aborted); holders
  survive and the service re-ensures with its committed offset on reconnect.
  Send/observe/input/resize can also re-attach to a surviving holder without
  spawning (resume from the current ring end).

### `session_task.rs`

Per-session event pump: `stem::Event` → proto 0.3 wire frames.

- `Output` → ≤16 KiB offset-addressed `terminal_output` chunks (no `seq`)
- `PromptReady`/`CommandStarted`/`CommandFinished` → `terminal_event`s with
  daemon-minted `cmd_<ULID>` ids; `duration_ms` from the started→finished
  interval, omitted for finish-without-start (sentinel-only)
- `ModeChanged`/`Settled`/`OutputGap` → matching `terminal_event`s
- `CwdChanged` → folded into `prompt_ready.cwd` and status info (no frame)
- `ChildExited` → `terminal_event child_exited` (+ signal name) followed by
  `terminal_status` `closed`
- feeds the internal broadcast channel (`PumpEvent`) that send-awaits
  correlate against, and keeps `SessionFacts` (mode, integration, marker
  evidence, ring offset, geometry, delta baseline) current
- `interactive_foreground`: a `BracketedPasteChanged{enabled}` with NO open
  command and no command/prompt boundary within the preceding second
  (`INTERACTIVE_FOREGROUND_SUPPRESS` — readline/zle re-enable `?2004` at
  every prompt within ms of `D`/`prompt_ready`) marks a foreground program
  that owns the terminal without a tracked command (a TUI launched from a
  sentinel shell, a reattach with an evicted ring); cleared by
  `prompt_ready`/`command_started`/`command_finished`/close.
  `await:"auto"` treats it as "not at a prompt"

### `repl_registry.rs`

`BudReplRegistry`: the injected `stem::modes::ReplMatcher` (product policy).
Conservative prompt registry — python (`>>> `/`... `), irb, psql
(single-token `=#`/`=>`), mysql/MariaDB, sqlite, gdb/lldb/pdb. Plain `> `
and `% ` deliberately unmatched.

### `shims.rs`

Shell-integration shims (design D6b): zsh `ZDOTDIR` shim (sources the user's
real zshrc, then precmd/preexec OSC 133 A/C/D-with-`$?` + OSC 7 emitters),
bash `--rcfile` shim (sources `~/.bashrc`, then `PROMPT_COMMAND` +
DEBUG-trap emitters, bash-preexec technique), fish passthrough (native
≥3.6), everything else or `BUD_NO_SHELL_INTEGRATION=1` unshimmed. Shim files
are written under `<session dir>/shim/` at ensure.

## Dependencies

- [`stem`](../../stem/stem.spec.md) — registry/holder lifecycle, `Session`,
  events, key encoding
- [../protocol.rs](../protocol.rs) — 0.3 frame types and outbound builders
- [../transport.rs](../transport.rs) — outbound frame delivery
- [../app.rs](../app.rs) — spawns the handlers per frame (never inline) and
  asks for the session cwd before file opens with terminal context

## Tests

- unit: pump event mapping (chunking/ULIDs/durations/child-exit), grid-diff
  delta, REPL registry, shim generation, env defaults, sentinel trailer shape
- integration (`tests/terminal_stem.rs`, real holders via
  `CARGO_BIN_EXE_bud term-hold`): ensure→ready, sentinel `terminal.run` exit
  codes 0/1 on `/bin/sh`, observe/resize, close kills holder, offset-exact
  reattach (no dup/no gap), two-session non-blocking concurrency (D-H1),
  zsh/bash shim marker flows (skipped when the shell is absent), awaited
  observes (`awaited_observe_resolves_immediately_when_already_quiet`,
  `awaited_observe_resolves_on_the_open_commands_finish` incl. the extra
  quiet window), `input_absorbed`
  (`command_await_reports_input_absorbed_when_nothing_starts`), and the
  command active hold (`command_send_returns_command_running_when_the_screen_goes_static`,
  `command_send_holds_while_the_screen_keeps_changing`)


## Busy guard (declared-intent enforcement)

`terminal_send` with `text`+`submit`+`await:"command"` is REFUSED with
`error: "command_in_flight"` (dispatched:false, nothing typed) while the
session has an OPEN command — `command_started` without a finish, tracked in
`SessionFacts.open_command` from OSC 133 C/D markers and healed by `A`
(prompt implies nothing is open). This is the codex-incident fix: an inline
TUI keeps mode=shell, and typing a "command" would feed the foreground
program while the await could only resolve when it exits. Integration test:
`run_refused_while_a_command_is_open` (also proves the guarded text never
reaches the PTY). Backstop for the cases the guard cannot see (lost markers,
bash 3.2 post-SIGINT): `await_outcome`'s `input_absorbed` resolution above.

<!-- SPEC:TODO -->
- bash 3.2 shim: after SIGINT of a foreground child, the test environment
  observed a settled event but NO `D`/`A` markers on the next prompt (zsh
  interrupt was validated live). Verify bash-preexec's PROMPT_COMMAND runs
  post-SIGINT under the `--rcfile` shim and emits markers; until then the
  busy guard on bash relies on the `A`-heal from the NEXT prompt cycle.

## TODOs / Technical Debt

<!-- SPEC:TODO -->
- The zsh shim does not replay the user's `.zshenv` from a custom original
  `ZDOTDIR` (only `.zshrc`); acceptable approximation until reported.
- Overlapping sentinel-wrapped commands on one session are inherently
  ambiguous to correlate; the service serializes terminal tool calls today.
- stem API gaps tracked for a follow-up: `Session` does not expose
  `integration()` or ring stats, and `mark_no_integration()` /
  `mark_sentinel_integration()` swallow their ModeChange (daemon re-emits).

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Terminal CLI

`manager.rs` gives each attachment a new binding and accepts its acknowledgement
on the control connection. A local request must match one attached shell by
Unix session ID. The manager checks the live holder's child PID and liveness
through existing stem IPC, releases all locks before waiting for the reply,
and checks the peer, attachment and holder again before returning data.
A disconnect drains pending replies. An unrelated shell, detached session
or new PTY with its own session cannot use a copied socket path. Reattachment
invalidates the previous binding even when the handle and shell survive.

`../cli.rs` checks the socket peer UID and PID and compares process birth
time using macOS proc_pidinfo or Linux /proc stat. This assumes one trusted
OS account. Software in a live terminal can act for that terminal. This
does not isolate processes against malicious code able to control the
account, the daemon, or the holder. A surviving background job in that
session can issue a fresh command under the current turn's policy.

The listener snapshots the attachment, shell PID and birth digest and
service-issued thread generation at accept. The manager rejects uncertain
state, matches replies to the original request and drops protected replies
on generation change. An interruption after dispatch returns the request ID
for receipt lookup. The stable `v1.sock` path survives upgrades. Both peers
require version 13 in the message body. Browser, content, web research
and Google calls have 65 seconds. External nearby and place detail requests
have 20 seconds. Other commands have five seconds. Replies are bounded at
256 KiB. [Content publication](../../../docs/proto.md#contentpublish)
reserves a request ID and waits for local acknowledgement before dispatch.
The caller must still match the attachment and execution generation.
For `bud content edit` the CLI keeps the service's context digest
across the local program. It opens a fresh connection for publication.
The service rejects a changed attachment, grant or execution generation.
The draft and recovery ID live outside the mirror under `term/.cli/`.
Only the original handoff caller can receive its
payload-free PENDING after the worker rotates its generation. The manager
still validates the live peer, entry, binding, shell and original reply.

New sessions receive the discovery variable `BUD_CLI_SOCKET` and a private
bin directory containing just a link to this daemon's executable. The zsh
and bash shims reassert this directory after startup files. An earlier
shell without that environment can stay open. Use a fresh terminal for
CLI work. [Wire details](../../../docs/proto.md#terminal-cli-v13).

The pending acknowledgement exception also covers source and installation
proposals. A generation rotation still prevents returning records.

The two [automation reviews](../../../docs/proto.md#automation-commands) use the same payload-free pending acknowledgement across a change in generation as app and source requests. Other automation replies require the original generation.

The manager also retains a pending `thread.wait` across execution
generation rotation. Only the payload-free PENDING acknowledgement
can complete it on a changed generation with the same live attachment.
