# Web view compatibility

On macOS arm64 with Node 22 and local PostgreSQL, compare 240e001 with
6ee8a26. Migration 0091 leaves prior sites unbound and 0092 disables all of
them. The app key code also requires a verified binding. This would interrupt
ordinary private views and installed keys on service deployment.

Keep existing site and credential checks, remove the unreleased cutover and
test ordinary port sharing and app keys without an identity watch. See the
[plan](../plan/web-view-apps/implementation-spec.md). Local inspection found
zero machine_app rows and zero populated registration or binding fields.
The initial Node database check using import postgres returned
ERR_MODULE_NOT_FOUND: Cannot find package 'postgres'. The repo uses pg.

During extraction of the shared HTTP smoke helper, `cd service && pnpm smoke:ws-proxy`
reported `ReferenceError: assert is not defined` at smoke-port-share.ts:21.
`cd service && pnpm exec tsc --noEmit -p tsconfig.json` reported
`TS2304: Cannot find name 'assert'.` at lines 21, 27, 31, 32 and 34.
Restore the node:assert import in that helper and run both carriers.

The disposable upgrade fixture initially failed at
`node --import tsx --test src/personal-data/port_test_5208bb185efa4f22b439a189a6c5fea7.test.ts`
with `ERROR: The symbol "grant" has already been declared`. Renamed the
viewer bootstrap variable to distinguish it from the Bud grant fixture.

## Validation

Local `pnpm db:generate` reported no changes from 0090. The development
`pnpm db:push` preview also proposed recreating unrelated constraints and
dropping a foreign key after its referenced table. Declined that batch and
removed only unused enrollment fields and the empty table in one guarded
transaction. Checked for populated fields again under exclusive locks.

On disposable PostgreSQL, applied the chain through 0088. Used the app-key
test fixture to approve, retrieve and install a credential on an ordinary
HTTP site. Exchanged a viewer grant and populated a guest session and a
share without expiry. Ran `pnpm db:migrate` through 0090. Compared the site
row, resolved both sessions, authenticated the original credential and
confirmed current access. All passed. Both proxy smoke scripts served a
guest link without expiry, refused it on revoke and observed a stopped port.

Repeated the upgrade from 0086 before sharing tables existed. Seeded an
approved request, installed a test credential and verified access before
and after applying 0087 through 0090. The site row and owner session also
survived. A separate clean local database passed `pnpm db:push` with the
listener table present and enrollment absent. Removed the disposable databases.

On macOS arm64, 158 service tests with local PostgreSQL, 250 Rust library
tests (16 ignored) and six focused web tests passed. Service and web
TypeScript checks and Rust formatting passed. Both live proxy smoke tests
passed on repeat. Linux, mobile, real-browser and production checks remain
outside this local validation.
