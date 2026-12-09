# Debug: Initiative automation persistence

## Environment
Local macOS service workspace, PostgreSQL on loopback, synthetic Google/model transports. All schema work uses disposable databases; no live user database or provider writes.

## Observed during implementation
`DOTENV_CONFIG_PATH=/dev/null pnpm exec tsc --noEmit --pretty false` initially reported:

```text
src/personal-data/automation-management.ts(86,29): error TS2322: Type 'string' is not assignable to type '"imessage"'.
src/personal-data/automation-model.test.ts(50,85): error TS2345: Argument of type ... is not assignable to parameter of type ...
Object literal may only specify known properties, and 'thread_id' does not exist in type '{ mode: "new_thread"; }'.
```

The model fixture was typed as every automation variant, although it creates a contact rule. Initiative intentionally requires an internal execution chat. Narrow the fixture to its actual trigger; preserve that restriction. The shorthand destination needs a literal channel type. An earlier draft also called `.max` on a refined Zod scope schema (`scopes.max is not a function`); use a zero-length refinement instead.

## Validation
Migration `0087_bud_initiative.sql` was generated with `DOTENV_CONFIG_PATH=/dev/null pnpm db:generate --name bud_initiative`. It adds only the two source/evidence tables, the existing rule's internal chat pointer, and the delivery's typed initiative reference/attempt. Further commands and outcomes are appended below.


## Schema verification

- Ran `DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_schema_test_20261209_01 pnpm db:push` from `service/`, reviewed the proposal and applied it only to this disposable clone.
- Drizzle push omitted the changed existing `automation_delivery_trigger_check`, leaving the old two-column XOR. Repaired only this check on the scratch push database with `CHECK (num_nonnulls(domain_event_id, scheduled_for, initiative_item_id) = 1)`. The generated 0087 already contains the correct drop/add; no manual journal edit was made.
- Applied `service/drizzle/migrations/0087_bud_initiative.sql` using `psql ... -v ON_ERROR_STOP=1 --single-transaction -f ...` against an independent pre-change clone, `bud_initiative_migration_test_20261209_01`. All DDL succeeded. Compared normalized columns, indexes and constraints for `automation`, `automation_delivery`, `initiative_source` and `initiative_item`: identical to push plus the check repair.
- Applied the same migration successfully to the root agent's idle isolated test database before its full service suite. No production database or provider writes.

## Targeted test evidence

`DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_schema_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/initiative/repository.test.ts`

The first fixture run passed 3/5. Two assertion defects were `Missing expected exception` for a retired `bud-local:` fixture identifier (current IDs use `machine-local:`), and matching the SQL constraint against Drizzle's wrapper instead of `error.cause.constraint`. Corrected those fixtures; all five passed. A final Calendar ACL regression expands the suite to **6/6 passing**.

Additional command with `src/agent/automation-tools.test.ts src/personal-data/automation-contracts.test.ts src/initiative/repository.test.ts` passed **20/20** before the sixth repository case was added. The strict trigger enum fixture now includes initiative. Separate existing proposal-contract coverage passed with the persistence/contracts suite (**17/17** at that point).

## Calendar resource authorization

A known Calendar resource 403/404 can occur while account-level OAuth remains valid. The collector now reports the typed `initiative_source_access_lost` code. Under the shared owner lock, source failure retires its generation, clears the cursor and cancels pending items. Existing admitted/outbox authorization therefore rejects old evidence immediately. Collection can retry with current account permission; success begins a silent baseline and never revives the old candidate. The database regression verifies both admitted and pending work, continued retry authorization and baseline recovery without stale sends.
