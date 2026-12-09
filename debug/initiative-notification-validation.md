# Debug: Initiative notification validation

## Environment
Node 22 on local macOS; isolated PostgreSQL database `bud_initiative_delivery_test_20261209_01`, cloned from the main-plus-iMessage baseline. All provider/model responses are synthetic; no live phone sends.

## Commands and observations
- `DOTENV_CONFIG_PATH=/dev/null pnpm exec node --import tsx --test src/agent/invocation-executor.test.ts src/initiative/judge.test.ts` from `service/`: 18/18 pass after the concurrent definition edit replaced unsupported `scopes.max(0)` on an already-refined Zod schema.
- Local `pnpm db:push` reached its review prompt with closed stdin. Re-running `pnpm exec drizzle-kit push --force` against the isolated clone applied the reviewed schema. Drizzle did not modify the existing `automation_delivery_trigger_check`; the clone needed that constraint replaced with `num_nonnulls(domain_event_id, scheduled_for, initiative_item_id) = 1`. The schema/migration owner was notified to verify the checked migration includes the change.
- Initial real-DB executor suite reached all seven test bodies without assertion failures, but all cleanup hooks failed deleting `automation` before dependent delivery/evidence/revision rows. Fixture cleanup must delete those owner-scoped child rows first.

## Expected behavior
One authorized notification atomically records its decision, canonical model-visible phone message and outbox row. The existing committed transcript listener mirrors the insert to the web. Context changes trigger reconsideration; revoked policy, changed phone binding, canceled work and stale workers cannot send.

## Validation
- Recreated the disposable clone from the unchanged baseline and applied checked migration `0087_bud_initiative.sql`. Unlike `db:push`, the generated migration includes the trigger constraint replacement. The validated test database therefore uses the deployable migration, not only the pushed schema.
- Fixture teardown now deletes owner-scoped child records first. Pairing uses fresh random synthetic phone numbers and asserts the challenge succeeded, preventing leftovers from a failed test cleanup from masquerading as policy failures.
- Final command from `service/`: `DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_delivery_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/initiative/executor.test.ts src/initiative/judge.test.ts src/agent/invocation-executor.test.ts src/messaging/*.test.ts` — **134 passed, 0 failed, 0 skipped**.
- `pnpm exec tsc --noEmit --pretty false` passed. Focused ESLint on the changed executor, context, judge and messaging files passed with zero errors; existing public-return-type warnings remain.
- The database suite verifies atomic canonical message/decision/outbox and repeat safety; ordinary reply-context reload; existing committed PostgreSQL transcript publication and rollback silence; bounded owner-visible context and schedule-origin limits; original worker lease/cancel fences; policy pause and phone replacement at dispatch; concurrent judgments versus queued context; distinct immediate updates; normal reminder execution through the actual invocation worker; at most three reconsiderations; permanent incomplete Google evidence; real encrypted Google grant revocation after enqueue; and deleted/hidden source withdrawal before evaluation and dispatch.
- Inspection found revoked Google authorization surfaced `GoogleError`, which the outbox had not classified as lost notification authority. The worker now cancels that pending notification and continues later legitimate messages, covered by the real-grant regression. Final grant reads hold a narrow share lock on the selected Google connection through enqueue or dispatch claim, in owner → grant → phone lock order.
- [Live synthetic judgment checks](bud-initiative-judge-evaluation.md) are recorded separately. Gmail summaries now receive deterministic `An email says: ` attribution after model judgment and a total delivery-length check.
