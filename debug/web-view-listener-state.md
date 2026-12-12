# Web views outlive their listeners

## Environment and observation

macOS arm64, local PostgreSQL, Rust daemon and Node service. No LLM needed.
The existing gateway resolves a saved host and port. A local app can stop
while the web view stays ready and the next program can reuse that address.
HTTP send errors and WebSocket upgrade errors both map to LOCAL_CONNECT_FAILED.

## Reproduction and expected behaviour

Open a local development app, stop it, then refresh the site list. The saved
site is still ready. The owner should see listener availability separately
from the site's permission state. An availability report cannot prove identity.

## Approach

Follow [the app plan](../plan/web-view-apps/implementation-spec.md). Measure
loopback observation with isolated fixtures. Keep evidence scoped to the current
authenticated control session and never infer continuity from a process name.

## Validation notes

- `cd service && pnpm db:push` on the existing developer database proposed
  adding `thread_creation_receipt_owner_key` and asked whether to truncate
  49 existing rows. Cancelled at the prompt (`Error: drizzle-kit push exited with code 1`).
  Applied only the reviewed additive 0090 SQL locally. Both `pnpm db:push`
  and `pnpm db:migrate` succeeded in separate disposable databases.
- `pnpm smoke:ws-proxy` and `pnpm smoke:grpc-proxy` initially returned
  `Error: Bud state is already in use at /Users/adam/.bud; select a separate base, identity and terminal directory`
  and `Error: Timed out waiting for Bud enrollment.` Set the smoke daemon's
  base to its temporary identity directory. Both reruns passed.
- `pnpm exec tsc --noEmit -p tsconfig.json` reported `TS2345` for passing
  `assert.fail` as an unknown error callback. The test now throws the error.
- `BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test src/proxy/listener-watch.test.ts`
  initially failed with `the stopped report must be waiting for the site lock`.
  Checking blocking PIDs through a separate connection outside the locking
  transaction makes the wait observable. The restart and retirement checks pass.
