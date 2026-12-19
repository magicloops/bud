# Web view CLI validation

Local macOS arm64, PostgreSQL 17, isolated development database and synthetic owners.

```
cd service
BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test src/agent/{web-view-cli,terminal-cli,model-runner}.test.ts
not ok 21 - agent preview uses the granted machine, saved port history and observed listener state
error: 'web_view_list_too_large'
```

The first implementation rejected any list over 50 and the store test expected a returned error code instead of a validation exception. A machine with more than 50 saved views should still support browsing. Use an explicit continuation for inventory and reject oversized filtered lookups. A failed or incomplete lookup never clears a port.

The control-only gRPC setup has a terminal but no HTTP proxy data carrier.

```
cd service
SMOKE_CLI=1 TMPDIR=/tmp SMOKE_GRPC_DATA_MODE=control-fallback pnpm exec tsx src/scripts/smoke-grpc-data-terminal.ts
gRPC data terminal smoke failed
Error: Unsafe CLI port check
```

The test assumed the first lookup must always succeed. Verify the explicit
transport failure and absence of a preview in this mode. Check availability
at admission before a list can be recorded as completed.

## Results

The focused database run passed all 110 checks. The inventory test reads
two pages and verifies that an oversized single-port query fails. The
worker rejects a changed queued command and clears its arguments.

All three terminal smoke configurations in the [checklist](../plan/skills-and-cli/validation-checklist.md#phase-3-evidence)
passed. Both data carriers delivered open and detach notices and a disable
receipt. The control-only setup refused both lookup and open.

For migration validation, `pnpm --dir service db:push` ran on a disposable
local database. The populated development database had unrelated schema
drift involving `thread_creation_receipt`. Only the reviewed 0092 SQL was
applied there. The six existing CLI action records survived. A second
`pnpm --dir service db:generate` reported no changes.
