# Personal data authorization checks before Phase 6

Reviewed `0c4c542` on macOS with Node 22.23.5 and a disposable local
PostgreSQL database. Only synthetic fixtures were used. No phone, external
model, remote data provider or shared web view participated. The review
used temporary variants of two fixtures without changing the test suite.
See the [review](../plan/skills-and-cli/phase-6-authorization-review.md).

## Baseline

Run from `service/` with `DATABASE_URL` pointing to a fresh local test database.

```sh
pnpm db:push
BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test --test-concurrency=2 src/personal-data/{grants,agent-queries,app-queries,app-keys,access-log,sources,contact-field-policy,automation-workout,automation-grouping,automation-scheduler,automations,location-grants}.test.ts src/agent/{personal-data-tools,terminal-cli,invocation-source-request,invocation-app-data}.test.ts
```

The initial noninteractive `pnpm db:push` stopped at the confirmation below.
The next command ran against an empty schema.

```text
❯ No, abort
  Yes, I want to execute all statements
error: 'relation "public.machine" does not exist'
error: 'relation "public.data_access_log" does not exist'
```

Repeated the push in an interactive terminal, confirmed the new schema
and reran the same command. All 53 tests passed, none skipped. For the
in-memory variants, `../../node_modules/.bin/tsx -e` from
`service/src/personal-data/` required explicit local `.ts` imports
(`MODULE_NOT_FOUND` with the fixture's `.js` imports). Renamed the added
log variable to `logEvents` after the first build reported
`/eval.ts:108:10: ERROR: The symbol "events" has already been declared`.
The disposable database was removed after verification.

## Source switched off after matching

1. Extend [automation-workout.test.ts](../service/src/personal-data/automation-workout.test.ts)
   with an isolated copy of `data_source_setting`. Enable Health and Location
   for the fixture owner before matching. Keep the original active grants.
2. After matching but before the successful admission, turn both rows off.
   Confirm `DataSources.requireOn` rejects each scope with `source_off`.
3. Run the existing admission, policy, evidence and access log assertions.

Observed the run was admitted with workout details in its message.
`checkAutomationPolicy` returned `ready`. `automationStartEvidence` included
the workout and one location observation. The existing assertions for
successful reads passed. This tested preparation of model input, without
sending it to a model.

Expected the disabled trigger to stop admission. Also check a switch turned
off between admission and first start, an optional location source turned
off by itself, and resumed work. Gate message creation and evidence assembly
as well as direct queries.

## Existing contacts selected for automation

1. Use [automation-bootstrap-proposals.test.ts](../service/src/personal-data/automation-bootstrap-proposals.test.ts)
   through the first approval. Enable Contacts. In the initial version of
   the grant, allow only `organization`. Use a contact with a distinct name,
   organization and unrelated source ID. Set the proposal search to its name.
2. Compare `ContactQueries.list` with that same field policy to an agent's
   proposed selection. Keep the existing explicit owner decision.
3. Run `BootstrapAdmission.admitNext` and `automationStartEvidence` for
   the resulting invocation. Check the projected fields and query the
   access log by the new turn ID.

Observed zero matches from normal search and one from the proposal. The
approved evidence included the organization and correctly excluded the
name. The turn had zero access log rows. These are separate defects in
matching and attribution. Use the projected fields in agent selection and
log the records supplied by each approved group in the same transaction.
