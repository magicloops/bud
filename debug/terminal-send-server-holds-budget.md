# Debug: `terminal_send` of a server holds the turn for the whole send budget

## Environment
- macOS, daemon built from `feature/bud-agent-architecture`, local service
  (`pnpm dev:https`), `gpt-5.6-luna`
- Manual test session 2, step 2.1
  ([manual-test-session.md](../plan/bud-agent-architecture/manual-test-session.md)),
  thread `83aa8318-eba1-4d98-8c48-68f0693529b0`

## Repro Steps
1. In a thread, send: "Open a second terminal and run `python3 -m http.server
   8123` in it."
2. The agent calls `terminal_open` (t2), then `terminal_send` with the command.

## Observed
- 20:26:03 `terminal_send` dispatched; the server printed
  `Serving HTTP on :: port 8123 (http://[::]:8123/) ...` at once and then
  printed nothing.
- 20:28:03 the send returned `status: "still_running"`, `running_ms` 119935,
  `duration_ms` 120055: the full 2-minute service budget for awaited sends.
  The result itself was right (the screen, guidance to use `terminal_wait`).

## Expected
- The send returns within seconds of the server going idle, with the same
  still-running result, as the terminal tools did before `terminal_send` took
  over running commands.

## Hypotheses
- Confirmed: `await_outcome` (`bud/src/terminal/manager.rs`) resolves a
  command-await only on that command's `command_finished`, on
  `interactive_started`, or on `input_absorbed`. A `Settled` event is ignored
  for commands. A foreground server never finishes, so the only exit is the
  service's 2-minute send budget.
- `terminal_wait` had the same problem and gained an active-hold rule
  (`design/terminal-launch-proof-and-active-wait.md`): it holds while the
  visible grid changes and returns `no_activity` after `WAIT_STATIC_CAP`
  (10 s) of a static screen. Command sends never got that rule.

## Proposed Fix
- Daemon: in `await_outcome`, for command-awaits, poll the visible grid and
  resolve a new outcome `command_running` once the screen has stayed static
  for `WAIT_STATIC_CAP` after dispatch, unless an input-absorbed or
  interactive-readiness candidate is pending (those keep their own clocks).
  Exact boundaries still win. A command that keeps printing keeps holding.
- Service: map `command_running` to the existing still-running result (screen
  included), with a note that the screen has stopped changing (a server or
  watcher, or a silent step) and that `terminal_wait` continues.
- Trade-off: a silent long step (`sleep 30`, a quiet install phase) now
  returns after 10 s as still running and the model calls `terminal_wait`,
  which is the documented next step anyway.
- Rollout: the service first (it maps the new outcome; older daemons never
  send it), then a daemon release. A new daemon against an older service
  would fall through to the program-input path; the service deploys first.
- Specs: `bud/src/terminal/terminal.spec.md`, `docs/proto.md` (send
  outcomes), `service/src/agent/agent.spec.md`.
