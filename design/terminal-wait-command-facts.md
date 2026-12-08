# Design: `terminal_wait` reports what the service knows about commands

Status: proposed, not built (2026-12-08). Picked up after the agent architecture refactor
(`plan/bud-agent-architecture/`). Tracked in [`TODO.md`](../TODO.md).

## Problem

`terminal_wait` (`TerminalToolExecutor.executeWait`, `service/src/agent/terminal-tool-executor.ts`)
turns the daemon's awaited-observe outcome (`docs/proto.md` §6.1) into the tool result. The
daemon's wait reacts to facts that arrive *during* the wait; the service already records command
lifecycle in `terminal_command`, but uses it only for the separate `open_command` field. The
summary and note come from the daemon outcome alone, which is wrong in two ways.

1. **A quiet running command is called idle.** `sleep 60 && echo done` paints nothing, so after
   the daemon's 10s static cap the wait resolves `no_activity`: "Waited 10s; nothing happened —
   the program looks idle", with a note to wait again only "if you have a concrete reason", while
   the same result carries `open_command: {running_ms: 59990}`. Seen in manual test step 2.6
   (thread `bb344d43`, and every wait in `aa89fad6` and `191e0ac2`'s started threads). The model
   kept waiting, but the wording invites it to give up or poke the terminal.
2. **A command that ends between two waits loses its exit code.** In thread `9e7a86e1`
   (2026-12-08) a wait returned `no_activity` at `running_ms: 59990`; the command ended 10 ms
   later with exit 0 (`terminal_command` row `cmd_01M9BQKCHNEYXYWEKPXFXRYSZW`); the next wait
   started after the finish, saw the unseen `done` line, and resolved `stalled` at once: "output
   stopped changing — look at it", `open_command: null`, no exit code. The thread reported exit 0,
   which was right, but it had to infer it.

## Fix 1: a running command is "still running" (no state)

When the daemon outcome is `no_activity` and the session has an open command
(`resolveOpenCommand`, already called for every result), report a new outcome `command_running`:

- Summary: "Waited 10s; command still running (1m 0s so far), no new output".
- Note: "The command has not finished; it printed nothing during the wait. Wait again if it is
  expected to take this long; otherwise look at the screen, or interrupt it with ctrl+c."
- `stalled` with an open command keeps its wording: something printed and went quiet, which is
  often a question.
- Web: `terminal-run.tsx` labels the outcome (today it maps `no_activity` to "no activity —
  program looks idle").

## Fix 2: report a command ending the model has not been told about

### Where the fact belongs

"The model has been told this command finished" is a fact about the conversation, so the service
owns it, durably. Options considered:

| Option | Why not |
|---|---|
| In-memory map in `TerminalToolExecutor` (last open command reported per session) | Lost on restart; wrong with more than one service instance (the service should scale horizontally) |
| Daemon: compare command finishes with the observe baseline (`last_observed_screen`) | Every observe moves the baseline, including the web snapshot route (`routes/threads/terminal.ts`), so a person opening the terminal hides the finish from the agent; and a send that returns `command_finished` is not followed by an observe, so the next wait would report that command again |
| Daemon: track "finish reported to a caller" (set when an awaited send/observe resolves `command_finished`) | The daemon cannot know the result reached the model: the service abandons requests (`superseded` by a user message, interrupt, its own wait or send budget) while the daemon's await runs on, so a later `command_finished` to a dead request would mark it reported and the bug returns in exactly those cases. Also needs a daemon release |
| **Service: a `reported_at` column on `terminal_command`** | Chosen. Durable, works with several instances, no daemon change |

### Design

- **Schema.** `terminal_command.reported_at timestamptz null`: when a tool result told the agent
  this command finished. The migration backfills `reported_at = command_finished_at` for existing
  rows so nothing old is reported after deploy. Checked-in Drizzle migration per AGENTS.md §6.1.
- **Stamping.** A result that reports a finish stamps it: a send that returns the finished command
  (`buildFinishedCommandResult`) and a wait whose daemon outcome is `command_finished`. Stamping a
  command also stamps older unreported finished commands in the same session.
- **Reporting.** When a wait's daemon outcome is anything else and nothing is open, the service
  claims the session's latest finished, unreported command in one statement
  (`UPDATE … SET reported_at = now() WHERE … AND reported_at IS NULL RETURNING …`), so with two
  instances only one reports it. If it gets a row, the result becomes `command_finished` with the
  row's exit code ("Waited 6ms; command finished (exit 0)"); the delta output already holds the
  command's output.
- **Commands a person typed** into the terminal are reported the same way at the agent's next
  wait: they finished since the agent last looked, which is true and useful.
- **Cost.** One small `UPDATE` per reported finish (not per tool call), plus the wait's claim
  query.
- **Not covered.** `terminal_observe` keeps reporting only what it sees; it could use the same
  claim later. A wait while a newer command is open does not report an older unreported finish
  (the newer command's own finish will be reported).

## Tests

- `terminal-tool-executor.test.ts`: `no_activity` with an open command gives `command_running`;
  `no_activity` with none keeps today's wording; a send that returns still running, then the
  command finishes, then a wait resolving `stalled` reports `command_finished` with the exit code;
  a second wait does not report it again; a send that returns `command_finished` stamps it, so the
  next wait does not report it.
- DB test (`BUD_DATA_DB_TEST=1`) for the claim: two concurrent claims, one row.
- Web render test for the `command_running` label.

## Docs to update when built

`docs/proto.md` (wait outcomes, changelog), `service/src/agent/agent.spec.md`,
`service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`,
`web/src/components/message-renderers/tools/tools.spec.md`, and remove the `TODO.md` entry.
