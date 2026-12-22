# Phase 6d validation

## Environment and checks

macOS, Node 22, disposable PostgreSQL 17 databases, synthetic HealthKit events.
Run the service and CLI tests, including a persistent terminal, before rollout.

## Observations

The existing service-only tools read Health without a terminal. The final
CLI cutover needs type checks at admission and release, permission review
for old grants and current workout evidence on resume. Large pages can
exceed the terminal response budget. A calendar night spans two dates and
can include a clock change.

## Approach

Use the existing owner, Bud, machine and invocation checks. Page workouts
by start and ID and sleep by local night. Check denial, corrections, missing
days, coverage, receipts, aggregate output and tool replay. The app API
keeps its own authority. See [Phase 6d](../plan/skills-and-cli/phase-6d-health.md).
- Service `pnpm build` reported `src/agent/personal-data-tools.test.ts(30,38): error TS2345` and `Type 'string' is not assignable to type '"tool_call"'.` Preserve the literal discriminator in the replay assertion.
- `cargo test --test terminal_stem cli` failed at `tests/terminal_stem.rs:3781:9` with empty history. Fresh output is on the visible screen before it scrolls. Inspect both the screen and scrollback, as the Contacts test does.

## Results

- `pnpm db:push` installed the schema on an empty database. `pnpm db:generate --name cli_health`
  produced 0099. `pnpm db:migrate` upgraded a second database from 0098.
  Verified the journal, snapshot chain and three constraints. The startup
  test rejects the old constraints before upgrading. No shared database changed.
- Service `pnpm build` passed. The database-backed suite ran with
  `pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`.
  All 1,207 tests passed. Web build passed with 334 unit and 234 render tests.
- Rust formatting and build passed. `cargo test --lib -- --test-threads=4`
  passed 260 tests, with 16 ignored. `cargo test --test terminal_stem cli`
  passed both tests. Clippy reported the existing `useless_format` warning
  in `src/doctor.rs:220`.
- Health queries preserved corrected and deleted samples' semantics. Local
  noon boundaries across 23-hour and 25-hour nights yielded the same totals
  across pages as an unpaged read. Tests covered empty pages and byte bounds.
- Loopback gRPC and WebSocket tests with a separate worker withheld data
  after type revocation and source disablement. Tests also exercised both
  workout thread modes, a new lease after a wait and optional location.
- The holder ran the skill's Python program against synthetic CLI responses.
  Two completed weeks produced a 30-minute mean change. A missing night
  reduced coverage. Denying the second page left stdout empty. Raw device
  fields stayed out of captured terminal output, while an explicitly printed
  workout appeared. A separate service test persisted a summary through the
  transcript writer and checked activity, action and receipt contents.
- No live model, paired phone, production deployment or Linux run. See
  [rollout checks](../plan/skills-and-cli/validation-checklist.md#personal-data--phase-6).
