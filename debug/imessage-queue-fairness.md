# Debug: iMessage queue fairness

## Environment
- Local PostgreSQL clone `bud_imessage_fairness_test_20261208_01` on macOS.
- Real messaging service/worker and PostgreSQL transactions, injected fake send provider, no external calls.

## Repro Steps
1. Create 50 old waiting invocations whose connections remain marked connected, then soft-delete their thread or transfer their Bud's ownership.
2. Create a later waiting invocation with a valid owned thread/connection and call `queueWaitingNotices()` twice.
3. Separately, put an outbox head into `sending` or a fresh retry backoff, enqueue 20 successors, then enqueue one message on another connection and call `drain()`.
4. Run `BUD_DATA_DB_TEST=1 DATABASE_URL=postgresql://sp@127.0.0.1:5432/bud_imessage_fairness_test_20261208_01 pnpm exec node --import tsx --test src/messaging/worker.test.ts` from `service/`.

## Observed
- Notice eligibility checks connection identity before `LIMIT 50`, but validates current thread/Bud ownership only after selection. Rejected rows receive no receipt and can occupy every later scan indefinitely.
- Outbox eligibility checks retry time before `LIMIT 20`, but checks predecessor/sending blockers only after selection. Blocked successors can occupy the batch and delay ready messages on other connections.
- Initial notice regressions reproduced `0 !== 1` for deleted threads and changed Bud ownership. A direct thread-owner change was rejected by the existing composite `agent_invocation_thread_owner_fk`; that impossible fixture was removed rather than weakening constraints.
- Outbox test timestamps explicitly place the independent message after all 20 blocked successors; fixture sequence offsets alone can otherwise interleave it into the first batch and hide the bug.

## Expected
Ineligible waiting rows and outbox rows known to be blocked must not consume the bounded candidate batch. Transactional claim-time authority/order checks must remain.

## Proposed Fix
- Join current live, owned thread and Bud in the notice eligibility SQL before its limit.
- Exclude outbox candidates with a sending predecessor or an earlier pending message in retry backoff before the outbox limit, without removing ready successors that this batch can send in order.
- Add real PostgreSQL regressions for deleted threads, changed thread/Bud ownership, sending blockers, and backoff blockers; rerun the full worker suite and TypeScript.

## Resolution and validation
- Added current thread/Bud ownership and live-thread joins before the notice scan limit.
- Added a correlated exclusion for already-sending or backoff-blocked predecessors before the outbox scan limit; preserved transactional ordering and authorization checks.
- All four valid-state regression cases failed before the fix and passed after it.
- Full isolated PostgreSQL worker suite: 20 passed, 0 failed, 0 skipped.
- `pnpm exec tsc --project tsconfig.json --noEmit` passed.
- `pnpm exec eslint src/messaging/worker.ts src/messaging/worker.test.ts` passed with 0 errors and 7 nonblocking missing-return-type warnings.
- `git diff --check` passed. No live provider calls were made.
