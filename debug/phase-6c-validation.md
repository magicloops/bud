# Phase 6c validation

macOS arm64, Node 22, PostgreSQL 17 in disposable databases. Use synthetic
locations, contacts and a stubbed Geoapify transport.

## Baseline and checks

- Location recent can include a visit beginning before the grant cutoff.
  Contact context uses the detection date even for hidden contacts. Exercise
  both with current readings and restrict evidence in the query.
- Visit naming selects previously collected data without checking the switch.
  Pause the first lookup, toggle Location and check both later requests and storage.
- Place creation previously shared location.read. Exercise a separate opt-in,
  ownership, automation denial and rollback on failed accounting. The owner
  review remains under the signed-in viewer on the existing Bud access routes.
  Stamp decisions and places with that owner and preserve creation attribution.
- `pnpm build` in service reported `TS2345: Argument of type '{}' is not assignable to parameter of type 'string'` on cursor unwrap and `TS2339: Property 'turnId' does not exist on type 'Authority'`. Narrow the validated string and require a non-idle scope before logging the outbound request.
- `pnpm exec node --import tsx --test --test-concurrency=4 src/agent/{terminal-cli,web-view-cli,personal-data-tools,automation-agent-loop,app-permission-tool,model-runner,assistant-completion}.test.ts src/personal-data/*.test.ts` failed at `location-visits.test.ts:121` with `Expected values to be strictly deep-equal` (missing open visit after fix). An ongoing visit within approved history remains relevant even when it started before the recent point window. Filter by grant cutoff in SQL and preserve that linkage.
- `pnpm exec node --import tsx --test --test-concurrency=4 src/agent/{terminal-cli,personal-data-tools,invocation-source-request}.test.ts` reported `'denied' !== 'DENIED'` in the automation save test. The store returns lowercase `denied` before the carrier maps it to the wire code. Check the store result directly.
- `pnpm build` in service after adding combined reads to both carriers reported `TS7022: 'request' implicitly has type 'any' because it does not have a type annotation and is referenced directly or indirectly in its own initializer.` Same diagnostic for `reply`. Extract the shared typed exchange helper.
- `pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')` stalled after `ok 1 - personal data requires the active turn and a reviewed grant for this terminal`. The last action was `places.list`, with no combined read admitted on gRPC. The test's repeated ready status schedules an asynchronous generation refresh. Wait for the current generation before sending and drain the gRPC test stream on early failure so cleanup cannot hide the error.

## Results

- Applied `pnpm db:push` to a fresh isolated schema and `pnpm db:migrate`
  through 0097 and then 0098 on a separate database. Checked the snapshot chain,
  journal and prior CLI action constraints. No shared development data changed.
- The service build passed. The tests use a separate worker with loopback
  WebSocket and gRPC for contact context, plus isolated Postgres transactions
  for machine revocation, pagination, hidden and old contacts, foreign visits,
  provider denial, quota exhaustion and audit failure. A saved-place receipt
  survives lost delivery without a second insert. A scheduled invocation
  cannot save even with both source permissions and an enabled save choice.
- The web build and both test runs passed (334 and 234 tests).
- `cargo fmt --check`, `cargo build`, `cargo test --lib -- --test-threads=4`
  (259 passed, 16 ignored) and `cargo test --test terminal_stem cli` (2 passed)
  succeeded on macOS. The real holder ran recent, nearby and a piped save
  against simulated service replies. `cargo clippy --lib --bins` reported
  the existing `useless_format` warning in `src/doctor.rs:220`.
- Geoapify was stubbed. No live provider traffic, Linux, production rollout
  or paired-device UI exercise. See the [rollout checks](../plan/skills-and-cli/validation-checklist.md#personal-data--phase-6).
- Final database-backed service run passed all 1,214 tests with no skips. `git diff --check` passed.
