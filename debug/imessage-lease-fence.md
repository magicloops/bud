# Debug: iMessage dispatch authority after lock waits

## Environment
- macOS, local PostgreSQL 17, Node/TypeScript service.
- Isolated database `bud_imessage_service_test_20261208_01`; synthetic owners and phones, no provider requests.

## Repro Steps
1. Verify a synthetic connection and create a running human invocation with a one-second lease.
2. Hold the connection row's `FOR NO KEY UPDATE` lock from another transaction.
3. Start `sendFromTool`, wait 1.5 seconds, and release the row lock.
4. Separately, keep an incoming invocation running, disconnect, and verify a new phone on the same Bud/thread before calling `sendFromTool` for the old invocation.

## Observed
- The blocked send returned `pending` 521 ms after its lease expired.
- The old incoming invocation queued to the replacement connection after relinking (`sameThread: true`, `redirectedToReplacement: true`).

## Expected
- Dispatch checks the current lease after authorization locks are acquired.
- Incoming invocations retain their original verified connection; relinking cannot redirect already-admitted input.
- Linking challenges cannot activate after expiry while waiting on database locks.

## Cause and Fix
- PostgreSQL `now()` is the transaction start time. Use `clock_timestamp()` for expiry checks and recheck the lease after obtaining its row lock.
- Resolve the invocation's owned input message inside the enqueue transaction. Reject an iMessage input whose recorded connection differs from the locked current connection.
- Atomically require the challenge to remain unexpired during its final activation update.
- Match Sendblue's standalone opt-out commands when revoking local channel authority.

## Validation
- Add real PostgreSQL regressions for connection/invocation row waits, relinking, delayed challenge verification, and standalone opt-outs.
- Run messaging service/route tests, TypeScript and targeted lint.
- `DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_service_test_20261208_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-6-luna pnpm exec node --import tsx --test src/messaging/service.test.ts src/messaging/routes.test.ts`: 26 pass, zero failures/skips.
- Service TypeScript passes. Targeted ESLint has zero errors and 13 nonblocking explicit-return-type warnings.
