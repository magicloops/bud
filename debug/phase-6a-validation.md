# Phase 6a validation

macOS arm64, Node 22.23.5 and disposable local PostgreSQL 17 databases.
All service test commands below run in `service/` with `DATABASE_URL`
pointing to those databases and `BUD_DATA_DB_TEST=1`.

- `pnpm exec node --import tsx --test --test-concurrency=3 src/personal-data/automation-{workout,bootstrap-proposals}.test.ts`
  reproduced the [original findings](personal-data-authorization-review.md).
  The name yielded `'proposal'` instead of `'no_work'`, the bootstrap log
  yielded `[]` instead of one record and the location omission assertion
  failed. These are now permanent regression cases.
- The first schema draft used a new composite unique constraint on
  `bud_machine`. During `pnpm db:push` Drizzle removed that constraint
  before adding the referencing FK. PostgreSQL reported `42830`,
  `transformFkeyCheckAttrs`. Use the existing composite primary key for
  cascade and compare the random grant ID separately. Regenerated 0096
  through Drizzle. Retest the push, fresh migrations and populated upgrade.
- The contact processor fixture originally matched before enabling the
  source (`'suppressed'` instead of `'pending'`). Once authorized,
  `assert.ok(capped)` failed because September 4 fell outside the 90-day
  window. Use a relative date. The first name clashed with an existing
  variable (`ERROR: The symbol "baseline" has already been declared`).
  Renamed it to `scanTime`.
- `pnpm test:render` in `web/` failed on
  `assert.ok(tree.root.findAllByType('button').some(button => button.children.join('') === 'Turn on Health'))`.
  Updated the fixture to include an actual reviewed machine and assert that
  clearing the selection disables Allow.
- `pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`
  failed in `invocation-timing.test.ts` with `Failed query: select "agent_invocation"."id" from "agent_invocation"`
  during claim. The test replaces the current browser schema with 0039's,
  which predates the `browser_session.machine_id` column from 0075 now
  read by claim. Exercise 0039's two timing ALTERs while retaining the
  current browser tables in the isolated fixture.
- The same command on a push-only database failed server startup with
  `browser_state_migration_required_0072`. The server checks browser
  triggers installed by the deployment migrations. Retested the full
  suite on a clean `pnpm db:migrate` database. Also verified `pnpm db:push`
  separately and replayed 0096 on a populated fixture.
- After extending checks to scheduled runs with requested scopes, the
  same suite failed in `terminal-cli.test.ts:126` with
  `assert.ok(typeof action !== "string")`. The schedule fixture relied
  on the account grant alone. Check denial first and seed the Bud's
  Contacts permission explicitly before expecting a queued action.

## Verification

On the migrated database the full service command above passed all 1,212 tests
with `BUD_STREAM_TEST_CA="$(mkcert -CAROOT)/rootCA.pem"`. Both TypeScript builds
passed. Web passed 334 unit and 234 render tests. The iPhone 17 Pro simulator
passed 19 focused tests in the sibling checkout. Physical-device and live
shared-server checks remain in the [rollout checklist](../plan/skills-and-cli/validation-checklist.md#personal-data--phase-6).
