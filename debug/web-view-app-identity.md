# Web view app identity

On macOS arm64 with local Postgres, the Phase 0 fixture changes handlers without changing the listening address, PID or executable. A site, viewer session, share or installed key scoped only to the port could follow the replacement. Reproduce using `python3 spikes/web-view-connection.py`.

Use dedicated self-signed leaf registration and opt-in owner confirmation. Check TLS on the request socket and fence grants, keys and streams under the owner lock. Test a replacement before upgrade and during use. See [Phase 2](../plan/web-view-apps/phase-2-app-identity.md) and [Phase 3](../plan/web-view-apps/phase-3-consolidation.md).

## Validation notes

### 2026-12-11 · Port sharing review

Local macOS and PostgreSQL fixtures reproduced three lifecycle failures.
Expire a port site and open the endpoint again. Its viewer cookie works on
the renewed hostname. Disable a site after reading it and the final port
check still returns success. Replace a listener watch immediately after
reporting a changed registration and the queued suspension can disappear.
An inconclusive probe of an unchanged registration also retires valid keys.

Retire expired origins and all their authority under the owner lock, check
the live site after stream registration, persist negative decisions across
watch replacement and distinguish transient probe failures from mismatches.
Require verified identity for app keys. Test consent, aliases, offline link
acceptance and explicit null expiry against the [port sharing plan](../plan/web-view-apps/phase-5-port-sharing.md).

### Earlier validation

- `cd service && pnpm db:generate --name web_view_apps` initially reported
  `schema.ts:1357:19: ERROR: Expected ")" but found "'{}'"`. A replacement
  string expanded the SQL regex suffix. Restored the intended schema,
  regenerated from 0090 and reviewed both generated files.
- `cd bud && cargo fmt --all` reported `unexpected closing delimiter: }`
  at `src/proxy/mod.rs:631:1`. Removed a duplicated closing delimiter.
- `cd service && pnpm exec tsc --noEmit -p tsconfig.json` caught
  `TS2554: Expected 3 arguments, but got 4.` in two app-key checks.
  Passing the immutable request fixes both. The last watcher change also
  triggered `Type 'string' is not assignable to type '"127.0.0.1" | "localhost" | "::1"'.`
  Retained the validated observation host and copied only the watched
  generation and app ID.
- `cd service && BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test src/proxy/*.test.ts src/routes/proxied-sites.test.ts src/routes/proxied-site-shares.test.ts src/agent/web-view-tool-executor.test.ts src/proto/*.test.ts src/ws/*.test.ts src/grpc/*.test.ts src/personal-data/{app-keys,app-queries,access-log}.test.ts` initially reported
  `Failed query: insert into "data_owner_state"`, `Expected values to be strictly deep-equal:`
  and `tx.select is not a function`. The transaction fakes now include the
  owner lock and guarded grant consumption, and the route inventory includes
  confirm-app. The final run passed 155 tests.
- `cd service && pnpm smoke:ws-proxy` first failed cleanup with
  `update or delete on table "user" violates foreign key constraint "data_owner_state_created_by_user_id_user_id_fk" on table "data_owner_state"`.
  Cleaned the fixture's owner-state row before the test user. Both scripts
  now do this.
- `cd service && pnpm smoke:grpc-proxy` had two intermittent failures,
  `Error: Timed out waiting for daemon listener snapshot.` and
  `Error: Timed out waiting for daemon listener stopped delta.` The machine
  clock jumped several minutes during one run. These checks use a 15-second
  wall-clock deadline. The precise cause is unconfirmed. Both independent
  rerun and final sequential smoke passed without relaxing the assertions.
- `cd bud && cargo test --lib` passed 252 tests with 16 ignored. Clippy's
  existing `useless use of format!` warning is in `src/doctor.rs:220`.
  Web typechecking and six focused UI tests passed.

### Phase 5 validation

- `cd bud && cargo test --lib` reported
  `browser add-on installation busy; retry after prepare/remove finishes (restart Bud for startup retry)`
  and `Resource temporarily unavailable (os error 35)` at `src/browser/addon.rs:1108`.
  The parallel run had one add-on lock failure. `cargo test --lib -- --test-threads=1`
  passed 252 tests with 16 ignored. No add-on code changed.
- `cd service && pnpm smoke:grpc-proxy` initially reported
  `Error: Timed out waiting for daemon listener snapshot.` The initial
  snapshot depended on periodic watch membership refresh. An independent
  rerun passed. The smoke tests now request refresh directly without changing
  deadlines. Both `pnpm smoke:ws-proxy` and `pnpm smoke:grpc-proxy` passed
  twice in sequence including indefinite HTTP guest access and revocation.
  The previous intermittent timeout has no confirmed root cause.
- `cd service && BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test src/proxy/*.test.ts src/routes/proxied-sites.test.ts src/routes/proxied-site-shares.test.ts src/agent/{web-view-tool-executor,invocation-app-data}.test.ts src/proto/*.test.ts src/ws/*.test.ts src/grpc/*.test.ts src/personal-data/{app-keys,app-queries,access-log}.test.ts`
  initially reported `Expected values to be strictly equal: 400 !== 201`.
  The old fixture omitted `expected_target`. Updated it and added stale-target
  rejection checks. All 156 tests passed.
- Service and web TypeScript checks, focused web lint and seven focused
  web tests passed. No production traffic, configuration or schema changes.
