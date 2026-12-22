# Daemon executable tests

- `content_cli.rs` runs the installed command against a controlled local socket. It checks pinned reads, withheld corrupt output, editor eligibility, safe cleanup, pre-dispatch persistence, locking, lost replies and changes made during publication.
- `doctor.rs`: real CLI preflight and holder smoke against temporary state.
- `instance.rs`: selected configuration defaults/precedence, preserved identity
  on backend mismatch, and isolated lifecycle actions using fake platform
  managers and temporary HOME; never edits the developer's real services.
  Covers cleanup lasting longer than the old launchd five-second timeout before
  unload/bootstrap, unload confirmation, narrow bootstrap retries and unrelated
  instance preservation. The gated child fixture acquires a real instance lock
  and handles SIGTERM; platform managers remain fake.
- `term_hold.rs`: hidden single-binary holder entrypoint tests.
- `terminal_stem.rs`: daemon/holder terminal integration and persistence checks.

Parent: [daemon spec](../bud.spec.md).

The terminal suite also runs the packaged `bud context` against real sh
holders, including copied discovery hints, detached sessions, stale replies,
a child in a new PTY, a watcher across generation changes, shell composition,
unsafe paths, malformed framing and offline exits for context and receipt.

`terminal_stem.rs` also checks the v3 socket and offline web view commands. The CLI module tests literal loopback targets, selected pages and rejected aliases.

`terminal_stem.rs` exercises CLI v13 framing and the payload-free handoff acknowledgement after generation rotation, rejects extra browser authority fields and checks offline help and invalid files. `cli_browser.rs` tests UTF-8 source limits and safe terminal display.

The live holder test runs a local HTTP server that invokes `bud contacts`
with JSON stdin twice. It checks empty stdout on denial and observes the
terminal history and screen after an aggregate and a printed page.

`terminal_stem.rs` also runs the v8 Location and Places executable in a
real holder, checking the recent, nearby and stdin save requests and JSON replies.

`terminal_stem.rs` runs the [Health example](../../service/src/agent/skills/health/SKILL.md)
with Python 3.9+ and zoneinfo. It checks complete weeks, missing nights,
denial on the second page and the difference between printed and piped
output in terminal history.

The CLI holder test also runs both permission commands, verifies public-only
proposals and checks stderr-only exit 5 across a generation change.

The live holder test also checks public search arguments, error-only stderr for a refused read and an unavailable Google CLI.

`terminal_stem.rs` runs a file-based draft and a piped activation request in one shell script. A pending decision must prevent the next command.

The CLI holder test scripts inventory, start and wait together and
rotates the generation before the registration acknowledgement.
