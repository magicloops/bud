# Phase 6e validation

## Environment and reproduction

macOS, local PostgreSQL 17, isolated migration and schema push databases.
Start at migration 0099, request a personal data permission and try to
review the affected links or distinguish a disabled destination in Data.

## Observations and approach

The app request requires a site ID. A valid key with a blocked binding and
a malformed query both exit before activity is recorded. The permissions
card lacks a snapshot of links that approval will pause. Keep site IDs and
keys, explicitly identify scripts, check the reviewed link set under the
owner lock, and log only after credential verification.

The signed-in human owns requests, decisions, app keys and activity.
Use the session or first-party bearer viewer before SQL reads or writes.
Scope Bud, machine, share, request and history joins to that owner. Copy the
invocation owner and tenant onto proposals and the approving viewer onto
decisions. The app API uses a separate verified credential. It cannot
decide or list permissions. Exercise CLI, review, activity and migration tests.

## app

Run `cd service && pnpm exec node --import tsx --test src/personal-data/{app-*,access-log,sources}.test.ts src/agent/invocation-app-data.test.ts src/proxy/proxied-site-share.test.ts`. Two test definitions lack the site destination. The route now forwards the client label.

```
not ok 3 - the access log lists, groups and names reads per owner, and shows what changed
not ok 14 - human approval and app query/setup routes use separate authentication boundaries
not ok 34 - share links: one browser per use, revocable, paused by new app data, and ended with the site and machine
```

## build

`cd service && pnpm build` found the former app tool option and a browser-only type assertion.

```
src/agent/invocation-worker.test.ts(308,24): error TS2339: Property 'handoff_id' does not exist on type 'CliPermission | CliHandoff'.
src/llm/providers/openai-tool-schema.test.ts(16,58): error TS2353: Object literal may only specify known properties, and 'appPermissions' does not exist in type '{ google?: boolean | undefined; webRetrieval?: b
```

## core

`cd service && pnpm exec node --import tsx --test src/agent/{terminal-cli,invocation-source-request,invocation-app-data,source-request-tool,invocation-worker,context-tool-catalog}.test.ts` returned `actual 'failed', expected 'park_permission'`. Use a human turn in the worker fixture.

```
not ok 12 - a parked app permission releases execution without renewing or completing
```

## term

`cd service && pnpm exec node --import tsx --test src/agent/terminal-cli.test.ts` returned `actual undefined, expected PENDING`. Await the generation notification after changing the turn origin, as the existing carrier tests do.

```
    not ok 8 - CLI consent is a human-only wait and a decision resumes the original terminal call once
not ok 3 - terminal CLI authorization and recovery
```

## term2

The same CLI test now parks. `Failed query: with expired as (delete from bud_commit_hold …)` on resume. Include the normal skill hold table in the isolated schema.

```
    not ok 8 - CLI consent is a human-only wait and a decision resumes the original terminal call once
not ok 3 - terminal CLI authorization and recovery
```

## full

`cd service && pnpm build && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')` caught stale skill catalog expectations, an empty fixture definition and a preview fixture at 0097 without permission_input. Include the newer terminal migrations and a bound site.

```
    not ok 1 - finish
    not ok 2 - expiry
    not ok 3 - unexpected
not ok 128 - Stop releases uncertain work without a second acknowledgement
not ok 281 - agent preview uses the granted machine, saved port history and observed listener state
not ok 387 - built-in skills: the guidance moved out of the base prompt, with the safety rule left in it
not ok 807 - Bud content: the Bud's tools and the owner's routes
```

## Command help and audit timestamps

`bud app contacts search --help` showed "Requires a running Bud turn and an approved machine."
App and source commands also passed through daemon environment loading. Route both
through the standalone parser and give the app API its own limits and instructions.
The activity query used installation time for approval and included setup failures
as revocations. Use the owner's decision time and explicit revocation state.

## Final local validation

All failures above were resolved. Used separate PostgreSQL databases for
`pnpm --dir service db:push`, migration tests and the upgrade fixture.
Generated `0100_app_installations.sql` with `pnpm --dir service db:generate`.
Seeded 0099 with an installed app, pending review and live link. Applying
0100 preserved the grant and review, the credential authenticated, and
the link remained active.

Commands run from the workspace root with the isolated DATABASE_URL,
BUD_DATA_DB_TEST=1 and BUD_STREAM_TEST_CA pointing to the local test CA.
Run each line in a new shell.

```sh
cd bud && cargo fmt --check && cargo build && cargo test --lib -- --test-threads=4 && cargo test --test terminal_stem cli && cargo clippy --lib --bins
export BUD_TEST_BINARY="$PWD/bud/target/debug/bud"; cd service && pnpm build && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')
cd web && pnpm build && pnpm test && pnpm test:render
cd ../bud-mobile && xcodebuild test -project Bud.xcodeproj -scheme Bud -destination "platform=iOS Simulator,name=iPhone 17 Pro" -only-testing:BudTests/AppDataPermissionTests -only-testing:BudTests/ChatAppPermissionTests -only-testing:BudTests/DataSourceTextTests -only-testing:BudTests/SourceAccessTests
```

- Rust formatting and build passed. 262 library tests passed, 16 ignored.
  Both selected terminal integration tests passed. Clippy reported the
  existing `useless_format` warning in `doctor.rs` line 220.
- The service built and all 1,204 tests passed. With no terminal socket,
  both installed identities queried contacts, location and health through
  the helper and compiled CLI in completed, canceled and running turn
  states. Checked grant removal and restoration, revocation, invalid
  credential attribution and cross-owner history.
- Web build passed with 334 unit and 236 render tests. Xcode's result
  bundle reports 27 passed across the four selected iOS simulator suites.
- Both worktrees passed `git diff --check`. See the
  [rollout checklist](../plan/skills-and-cli/validation-checklist.md#personal-data--phase-6)
  for physical device, paired daemon and Linux checks still to run.
