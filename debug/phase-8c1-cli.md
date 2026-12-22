# Phase 8c.1 · Publication validation

[Plan](../plan/skills-and-cli/phase-8c1-content-publication.md) ·
macOS arm64, local PostgreSQL 17, Node 22.23.5 and synthetic owners.
No live model. Worktree based on f015aad.

## Test setup

Started with disposable databases on localhost. Used
`DATABASE_URL=postgresql://localhost:5432/bud_phase8c_f015aad`,
`BUD_DATA_DB_TEST=1`, `TMPDIR=/tmp`, `BLOB_STORE=local` and
`BLOB_DIR=/tmp/bud8c-f015aad-blobs` for local testing.

Running `pnpm --dir service exec node --import tsx --test src/agent/terminal-cli.test.ts src/bud-content/*.test.ts src/routes/bud-content.test.ts`
from the root failed before pnpm ran.

```text
zsh:1: no matches found: src/bud-content/*.test.ts
```

The shell expands globs before changing directory. Ran from `service/`
with `pnpm exec node --import tsx --test src/agent/terminal-cli.test.ts src/bud-content/*.test.ts src/routes/bud-content.test.ts`.

## Full service run

```sh
export BUD_STREAM_TEST_CA="$(mkcert -CAROOT)/rootCA.pem" BUD_TEST_BINARY="$PWD/bud/target/debug/bud"
cd service && pnpm build && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')
```

The first run passed 1,221 of 1,222 tests. The Google startup fixture
inherits the test runner's environment and sets NODE_ENV to production.
The local storage override caused startup to fail before callback validation.

```text
not ok 432 - Google connection construction does not prevent startup with an unusable callback
  ---
  duration_ms: 563.360209
  type: 'test'
  location: '/Users/adam/bud/service/src/google/config.test.ts:1:239'
  failureType: 'testCodeFailure'
  error: |-
    Command failed: /Users/adam/.nvm/versions/node/v22.23.5/bin/node --import tsx --input-type=module -e
          import assert from "node:assert/strict";
          import { googleConnections } from "./src/google/connections.ts";
          import { googleConfigured } from "./src/google/config.ts";
          assert.equal(googleConfigured(), false);
          await assert.rejects(googleConnections.begin("fixture-owner", "fixture-session"), /google_invalid_redirect_uri/);

    /Users/adam/bud/service/src/config.ts:167
        if (production) throw new Error("BLOB_STORE=local is not allowed in production: the disk does not survive a deploy. Use BLOB_STORE=s3.");
                              ^

    Error: BLOB_STORE=local is not allowed in production: the disk does not survive a deploy. Use BLOB_STORE=s3.
        at resolveBlobStoreKind (/Users/adam/bud/service/src/config.ts:167:27)
        at <anonymous> (/Users/adam/bud/service/src/config.ts:196:11)
        at ModuleJob.run (node:internal/modules/esm/module_job:343:25)
        at async onImport.tracePromise.__proto__ (node:internal/modules/esm/loader:282:26)
        at async ModuleLoader.executeModuleJob (node:internal/modules/esm/loader:278:20)
        at async asyncRunEntryPointWithESMLoader (node:internal/modules/run_main:117:5)

    Node.js v22.23.5
```

Remove the smoke run's `BLOB_STORE` override before rerunning the suite.
Keep the production check and the fixture unchanged.

## Results

- The service build and all 1,222 service tests passed on rerun with
  `unset BLOB_STORE`. [CLI tests](../service/src/agent/terminal-cli.test.ts)
  exercise two machines, owner edits and restore, historical pagination,
  another Bud's revision, changed ownership, invalid batches, both automation
  terminals, lease replacement, cancellation, regrant, deadline expiry,
  rollback on audit failure and duplicate delivery.
- Applied migrations through 0103, generated `0104_cli_content.sql` with
  `pnpm --dir service db:generate --name cli_content` and applied it with
  `pnpm --dir service db:migrate`. Ran `pnpm --dir service db:push` on a
  second empty database. Confirmed both action constraints in both databases.
  The schema fixture also rejects startup on 0103 and preserves a preexisting
  receipt across the upgrade.
- In `bud/`, `cargo build`, `cargo fmt --check`, `cargo test --lib -- --test-threads=1`
  and `cargo test --test terminal_stem cli_` passed. 264 library tests passed,
  16 ignored, both selected holder tests passed. `cargo clippy --lib` reported
  one pre-existing `useless_format` warning in `src/doctor.rs:220`.
- Ran these commands from `service/` against the migrated disposable database
  with a debug daemon and a separate worker process.

```sh
export SMOKE_CLI=1 SMOKE_CONTENT=1 TMPDIR=/tmp
pnpm exec tsx src/scripts/smoke-ws-terminal.ts
pnpm exec tsx src/scripts/smoke-grpc-data-terminal.ts
SMOKE_GRPC_DATA_MODE=control-fallback pnpm exec tsx src/scripts/smoke-grpc-data-terminal.ts
```

All three passed. The [Python fixture](../service/src/scripts/smoke-content-cli.py)
calls the v13 Unix socket in a real terminal. Refusing the initial
acknowledgement left the parent unchanged. Published exactly 1 MiB of
replacement bytes, including control characters and a UTF-8 character across
the 128 KiB boundary. Verified a stale-parent response and read both pages,
checked the digest and compared the held file on disk after a later commit.
Dropped the later publication's reply body and recovered its completed
receipt with the original request ID.

User-facing checkout, edit and publish commands remain in 8c.2. Existing
model tools and fork behavior stay in place until 8c.3. Linux and live
model checks remain open.
