# Render durable-mode cutover

## Observation

After PR #120, Render runs `pnpm start` and fails in acquireInvocationMode with
`agent_invocation_mode_conflict`. The new binary always selects durable mode.
The database advisory-lock conflict means another connection still holds the
opposite (legacy) mode lock; this is not a migration or feature-flag parse error.

## Cause

Render's rolling deployment starts the candidate before stopping the live old
instance. An old legacy instance and a new durable instance cannot overlap under
the existing admission guard. Repeated normal deploys do not resolve the cycle.

## Cutover

Stop the old legacy service instances before bringing up the latest durable
revision. Use a brief planned service suspension/maintenance cutover; verify the
resumed/deployed revision is main commit 10e30cc or later, not the old revision.
Do not drop the guard or terminate arbitrary database connections. Check for
`Agent admission ready` with `admission_mode: durable` and enabled capabilities,
then verify readiness and a new chat's automation tools.

If startup next reports legacy_questions_require_drain, inspect and resolve those
pending legacy questions separately. No automatic deletion/reconciliation is
authorized or performed here. Once all instances use durable mode, same-mode
rolling deployments are supported by shared locks.

Reference: https://render.com/docs/deploys (zero-downtime deployment sequence).
No production operations or code changes performed in this investigation.

## Follow-up: pending legacy questions

After suspension, startup reports `legacy_questions_require_drain`. This means
the opposite-mode lock was cleared, but pending question requests remain in the
database without a matching durable invocation (same thread and turn). Restarting
does not clear these persisted records.

If these old unanswered forms may be abandoned, the following one-time cleanup
uses the same status transition as `markPendingAgentQuestionRequestsCanceled`
in `service/src/agent/user-question-repository.ts`. Run against the production
database while legacy instances remain stopped. It preserves requests and chat
history, and excludes questions belonging to durable invocations. Review the
returned IDs before committing; use `ROLLBACK` instead to undo the transaction.

```sql
BEGIN;
UPDATE agent_question_request AS q
SET status = 'canceled', updated_at = now()
WHERE q.status = 'pending'
  AND NOT EXISTS (
    SELECT 1 FROM agent_invocation AS i
    WHERE i.thread_id = q.thread_id AND i.turn_id = q.turn_id
  )
RETURNING q.question_request_id, q.thread_id, q.turn_id;
-- After reviewing the returned rows:
COMMIT;
```

Redeploy the durable revision after committing. These forms can no longer be
answered; users can send a new message in their existing conversations. This
cleanup does not answer forms, grant permissions, or enable automations.
The production cleanup has not been executed from this workspace.

## Authorized cleanup attempt

User authorized the temporary production cleanup using dotenv to load
`service/.env.production` without inspecting or displaying credentials.
Created `/tmp/bud-cancel-legacy-questions.cjs`; `node --check` passed.
Execution with `node /tmp/bud-cancel-legacy-questions.cjs` connected successfully,
but returned `{"stage":"lock","reason":"legacy_service_still_running"}`.
The script acquires the startup serialization lock and attempts an exclusive
transaction lock on legacy mode before changing records. An existing legacy-mode
session still holds a conflicting lock, so the transaction rolled back before
any question update. No forms were canceled. Stop the legacy service instance(s)
and rerun this script; it commits only after verifying zero pending legacy forms.

After the user suspended Render again, the first retry still found the legacy
session lock. A read-only lock inspection confirmed one remaining shared legacy
lock. After a 20-second shutdown grace period, rerunning the script succeeded:
`{"committed":true,"canceled":1,"remaining_legacy_pending":0}`.
The production transaction committed; exactly one old pending question was
canceled, with no pending legacy questions remaining at verification. Chat
history was preserved. The latest durable service revision can now be deployed.
