# Handoff: unified `terminal.send` (terminal.run retired)

Date: 2026-08-29 · Audience: mobile, web · Ships with daemon v0.1.15 + service main

## What changed

The agent now has ONE way to send input to the terminal: `terminal.send`.
`terminal.run` no longer exists in the tool catalog; the daemon decides
how to wait and the service reports one of two result shapes.

### Tool call args (`agent.tool_call.args`, `pending_tool.args`)

```json
{ "text": "git status" }                 // shell command (Enter by default)
{ "text": "y" }                          // program input, submitted
{ "text": "draft…", "submit": false }    // compose without Enter
{ "key": "ctrl+c" }                      // one semantic key
```

`raw_text` is gone (old rows may still carry it — render it like `text`).
`command` only appears on historical `terminal.run` rows.

### Tool result payloads (`tool` = `"terminal.send"`)

Two shapes, discriminated by `kind`:

- `kind:"command"` — the text ran as a shell command at a prompt:
  `status` (`completed` | `still_running` | `interactive` |
  `input_absorbed`), `command_id`, `exit_code`, `duration_ms`, `output`,
  `output_bytes`, `truncated`. `status:"interactive"` means the command
  launched a program that is now ready for input, with `ready` and
  `painted` booleans (`ready:false` only when the daemon's 10 s ready window
  expired). Render exactly like the old `terminal.run` payload.
- `kind:"interaction_ack"` — the input went into a running program:
  `dispatched`, `text_sent` (was `raw_text_sent`), `submitted`, `key_sent`,
  `delta: { changed, text }`, `changed`, plus `gated_ms` (ms the daemon
  waited for the program to be ready before typing) and `program_ready`
  (`false` when it typed after the window expired).

Both carry `mode`, `integration`, `alt_screen`, `open_command`, `cwd?`,
`note?`, and the error triple (`error`, `code`, `retryable`) on failures.
`status:"terminal_busy"` no longer exists (nothing is refused).

### Why

Launching a TUI via `terminal.run` returned at the program's first escape
sequence (codex enables bracketed paste ~250 ms after exec, paints seconds
later); the next `terminal.send` typed into an uninitialized program and
the text was discarded. The daemon now holds a launch until the program is
READY (painted + quiet) and gates every later send on the same readiness,
so launch → send → wait sequences work without the model timing anything
(`plan/terminal-input-unification.md`,
`debug/terminal-run-interactive-early-return.md`).
