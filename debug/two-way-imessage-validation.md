# Debug: Two-way iMessage validation

## Environment
- macOS, local PostgreSQL 17, Node/TypeScript service and React web.
- Branch `prashanth/imessages` (renamed from `codex/two-way-imessage` at the user's request), based on Google/threshold; Sendblue HTTP and model outputs mocked for automated tests.
- No live Sendblue account or phone configured yet; user requested setup instructions when ready.

## Repro Steps and Observations
- `git ls-remote --heads origin main feature/bud-agent-architecture` failed with `git@github.com: Permission denied (publickey)`. Existing `gh` HTTPS credentials successfully fetched the named refs without changing remotes or exposing credentials.
- `pnpm exec tsc --project tsconfig.json --noEmit` from `service/` during integration reported `service.ts:120 TS2339: Property 'getTime' does not exist on type 'string'` for provider timestamp usage and `service.ts:183 TS2769` for a message insertion missing required `clientId`.
- `DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_test_20261208_01 BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test --test-concurrency=1 src/messaging/worker.test.ts` initially failed all 12 fixtures while inserting `auth.user`. Inspection with `psql ... -c '\d auth.user'` showed `emailVerified` is required without a database default. Set `emailVerified: false` in synthetic users; no production schema change is needed.

## Hypotheses and Fix
- Full service command from `service/`: `DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_full_test_20261208_01 DOTENV_CONFIG_PATH=/dev/null BUD_DATA_DB_TEST=1 BUD_STREAM_TEST_CA=../.certs/bud-local.pem DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 $(rg --files src -g '*.test.ts')`. Result: 1,125 pass, one failure, zero skipped. The failure was `Postgres contact scans publish complete generations once, suppress baseline and rebuild actions`, `contact-processor.test.ts:274`, `assert.ok(capped)` (`ERR_ASSERTION`, expected true, actual false). Investigating separately from messaging before final reporting.
- The adapter deliberately normalizes provider time as ISO text; parse it at the admission boundary and reject invalid values.
- All canonical messages require server-generated client IDs; use the existing `generateMessageClientId()` helper for outgoing transcript entries.
- Validation continues with isolated PostgreSQL and fake provider transport; real delivery remains a separate gate.

## Results
- Provider adapter fixtures: 19 pass.
- Latest migration metadata fixture: pass.
- Messaging service/route fixtures: 26 pass; real database worker fixtures: 20 pass, including lock waits, reconnect fencing and fairness regressions.
- Agent messaging/failure/preflight fixtures: 21 pass; existing selected agent/Google regressions: 63 pass.
- Connected-apps UI render tests: 49 pass (11 iMessage, 38 Google), including delivery states and uncertainty warnings.
- Full web unit suite: 285 pass; final full render suite: 151 pass, zero failed or skipped. Production web build and targeted UI lint pass.
- Final service production build passes. Targeted lint reports zero errors and 24 nonblocking explicit-return-type warnings.
- Isolated PostgreSQL `db:push` applied the complete current schema successfully; generated migration is `0073_two_way_imessage.sql`. Notification trigger migrations 0042/0049/0050 were installed in the full-suite scratch database because schema push cannot derive SQL triggers.
- Checked migration executed independently in `bud_imessage_migration_test_20261208_01`: clone the schema, drop only the two new messaging tables, then `psql <scratch-url> -v ON_ERROR_STOP=1 -f service/drizzle/migrations/0073_two_way_imessage.sql`. Both tables, six foreign keys, four checks and six explicit indexes (ten total including primary/unique constraints) are present with the expected partial uniqueness predicates.
- The unrelated contact scan failure reproduces without messaging. September 4 evidence is now outside the fixture's 90-day grant, causing `contact_evidence_unavailable` before the expected work cap. A test-only relative anchor preserves the timing relationships and passes independently; see [diagnosis](contact-scan-relative-fixture-dates.md).
- Final full service command above, including the new conversation and concurrency regressions: **1,137 passed, zero failed, zero skipped**. This supersedes the initial run's single stale-fixture failure.
- Real agent-loop conversation fixture passes with fake model and Sendblue transports; a fresh service sees the previous user/assistant history after a simulated three-hour gap. See [fixture debugging](imessage-conversation-test.md).
- Live provider delivery, real model quality and physical phone acceptance remain unverified until Sendblue is configured.

## Actual service composition smoke
- Booted `node --import tsx --import /tmp/bud-imessage-smoke-guard.mjs src/server.ts` from `service/`, port 3347, with `NODE_ENV=production`, `DOTENV_CONFIG_PATH=/dev/null`, an isolated `bud_imessage_smoke_test_20261208_01` clone, local auth/app origins, synthetic Sendblue credentials, and fresh local secrets that were never logged. The temporary preload blocked all external fetch/HTTP/HTTPS requests and was removed afterward.
- Verified all messaging, invocation, automation, personal-data and push queues were empty before starting. No external request was attempted.
- Initial readiness reported `browser_state_migration_required_0042` because `db:push` does not install custom notification triggers; applying the existing checked-in 0042/0049/0050 SQL to this scratch clone resolved it. No production code changed.
- `/readyz`: 200 with database/auth-schema healthy; anonymous `/api/imessage/connection`: 401; invalid-secret provider webhook: 403; malformed status callback: 400.
- Observed the real messaging worker start, idle, and stop on SIGTERM. Service exit was 0 and the test port closed.
- Final review regressions and fixes: [lease/link authority](imessage-lease-fence.md), [queue fairness](imessage-queue-fairness.md). The implementation remains uncommitted on `prashanth/imessages`.
