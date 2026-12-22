# Skill script mirror verification

macOS arm64, local PostgreSQL and service workspace.

## cd service && pnpm exec tsc --noEmit

```text
src/grpc/control-gateway.ts(265,41): error TS2345: Argument of type 'GrpcSessionTracker' is not assignable to parameter of type 'SessionTracker'.
  Property 'socket' is missing in type 'GrpcSessionTracker' but required in type 'SessionTracker'.
src/grpc/control-gateway.ts(903,19): error TS2345: Argument of type 'GrpcSessionTracker' is not assignable to parameter of type 'SessionTracker'.
  Property 'socket' is missing in type 'GrpcSessionTracker' but required in type 'SessionTracker'.
src/grpc/control-gateway.ts(965,16): error TS2345: Argument of type 'GrpcSessionTracker' is not assignable to parameter of type 'SessionTracker'.
  Property 'socket' is missing in type 'GrpcSessionTracker' but required in type 'SessionTracker'.
```

The gRPC tracker has no WebSocket. Both transports supply a machine and transport ID. Limit the mirror dependency to those fields.

## cd service && TMPDIR=/tmp SMOKE_CLI=1 SMOKE_SKILL=1 pnpm exec tsx src/scripts/smoke-ws-terminal.ts

```text
WebSocket terminal smoke failed
Error: Mirror unavailable {"tool":"skill_load","call_id":"8594b898-b125-4502-b145-2fd2e1e856cf","args":{"name":"preview"},"kind":"bud_content","ok":true,"bud_id":"bud_01M9RQZPGAVWTRQWC7XP5B9MM1","name":"preview","source":"bud","commit":"6f04e4544a076b70f1ade4b16d424bc824a66a57","description":"Check candidate web view ports or show an existing loopback page with a known marker.","instructions":"Load web-view first for the port safety rules. Use the pinned root from this load when ready. Set ROOT to that absolute directory, quoted. Write generated files elsewhere.\n\n```sh\nprintf '%s\\n' 5173 5174 | python3 \"$ROOT/preview.py\" check\npython3 \"$ROOT/preview.py\" show http://localhost:5173/dashboard --expect Dashboard\n```\n\nCheck all candidates before starting a server. Only a successful check with no saved endpoints on that port clears the saved-link check. Verify local availability separately. Never replace a service on a saved port without the user's explicit agreement. Show verifies the existing service and opens the requested page. Preserve the exact returned web_view.view_url.\n\nUse pipefail when available. Stop on any error. Exit 5 is pending human input. Exit 6 means an effect may have happened. Keep the original request_id, check bud receipt REQUEST_ID --json and inspect the attachment before deciding whether to make another request. A restart creates new requests. Earlier commands can succeed independently.","files":["skills/preview/preview.py","skills/preview/version.sh"],"machine":"bud-ws-terminal-smoke-01M9RQZNATD38E64PCRWZRHMM9","on_machine":false,"mirror_state":"failed","mirror_error":"io_error","terminal":null,"ready":false,"root":"/private/tmp/bud-ws-terminal-smoke-kiw9S7/buds/bud_01M9RQZPGAVWTRQWC7XP5B9MM1/commits/6f04e4544a076b70f1ade4b16d424bc824a66a57/skills/preview","machine_path":"/private/tmp/bud-ws-terminal-smoke-kiw9S7/buds/bud_01M9RQZPGAVWTRQWC7XP5B9MM1/commits/6f04e4544a076b70f1ade4b16d424bc824a66a57/skills/preview/SKILL.md","root_in_terminal":"\"$BUD_CONTENT_DIR/commits/6f04e4544a076b70f1ade4b16d424bc824a66a57/skills/preview\"","unmet_requirements":null,"missing_cli_operations":[],"compatibility":"Run on the Bud's default machine with the terminal CLI.","note":"Do not run scripts yet. Check the machine, mirror and prerequisites, then reload. Instructions and files remain available through bud_read at this commit.","summary":"Loaded the preview skill"}
    at load (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:156:38)
    at async verifySkill (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:169:15)
    at async <anonymous> (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:59:54)
    at async inTurn (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:97:27)
    at async verifyTerminalCli (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:46:3)
    at async <anonymous> (/Users/adam/bud/service/src/scripts/smoke-ws-terminal.ts:129:3)
```

The first live mirror reported io_error before advertising a usable path. Inspect the underlying daemon filesystem error without logging download URLs or tickets. The harness should attribute the second edit to a separate thread invocation.

Daemon trace from the repeat run

```text
2026-12-13T22:22:41.525665Z  WARN mirror update failed error=Some(Os { code: 13, kind: PermissionDenied, message: "Permission denied" }) code="io_error"
```

macOS refused a cross-directory rename of the sealed staging directory. Stage beside the destination. Remove partial staging on the next sync.

Retrying the same smoke in one parent returned the same PermissionDenied error. An isolated rename of a mode 0555 directory reproduced it even within one parent. Leave only the staging root writable until rename, seal before switching current and acknowledging readiness, and seal on recovery too.

## cd service && TMPDIR=/tmp SMOKE_CLI=1 SMOKE_SKILL=1 pnpm exec tsx src/scripts/smoke-ws-terminal.ts

```text
WebSocket terminal smoke failed
Error: timed out waiting for pinned second-machine script
    at waitFor (/Users/adam/bud/service/src/scripts/smoke-ws-terminal.ts:523:9)
    at async verifySecondMachine (/Users/adam/bud/service/src/scripts/smoke-ws-terminal.ts:322:5)
    at async verifySkill (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:181:5)
    at async <anonymous> (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:61:54)
    at async inTurn (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:99:27)
    at async verifyTerminalCli (/Users/adam/bud/service/src/scripts/smoke-terminal-cli.ts:48:3)
```

The nested temporary base lengthened the holder.sock path past the macOS Unix socket limit. The daemon logged terminal_ensure failed with error=holder ensure and then holder_gone. Use a short independent base for each daemon, check terminal readiness, and keep preview operations restricted to the default machine.

## pnpm --dir service test

```text
not ok 408 - latest Drizzle snapshot avoids PostgreSQL identifier round-trip traps
  ---
  duration_ms: 9.068625
  type: 'test'
  location: '/Users/adam/bud/service/src/db/schema-metadata.test.ts:1:965'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected

    + [
    +   'bud_commit_hold foreign key bud_commit_hold_bud_id_created_by_user_id_bud_bud_id_created_by_user_id_fk is 74 bytes'
    + ]
    - []

  code: 'ERR_ASSERTION'
```

Generate 0095 again from the 0094 baseline with short, explicit foreign key names and a composite key binding the thread to its Bud and owner. Reconcile the two local constraints without touching other tables.

## cd bud && cargo test --lib

```text
failures:

---- browser::addon::tests::startup_upgrades_reuses_repairs_and_rolls_back_without_touching_profiles stdout ----

thread 'browser::addon::tests::startup_upgrades_reuses_repairs_and_rolls_back_without_touching_profiles' (13782700) panicked at src/browser/addon.rs:1108:14:
called `Result::unwrap()` on an `Err` value: browser add-on installation busy; retry after prepare/remove finishes (restart Bud for startup retry)

Caused by:
    Resource temporarily unavailable (os error 35)
note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace


failures:
    browser::addon::tests::startup_upgrades_reuses_repairs_and_rolls_back_without_touching_profiles

test result: FAILED. 255 passed; 1 failed; 16 ignored; 0 measured; 0 filtered out; finished in 6.27s

error: test failed, to rerun pass `--lib`
```

Parallel tests contended for a browser add-on installation lock. Run the full library suite serially to isolate it. All three mirror tests passed in this run.

## pnpm --dir web test:render

```text
not ok 228 - thread waits: read on open, polled while one is pending, and no more once delivered
  ---
  duration_ms: 172.087792
  type: 'test'
  location: '/Users/adam/bud/web/src/features/threads/use-thread-waits.test.tsx:5:942'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected

      [
        '/api/threads/t_parent/waits',
    +   '/api/threads/t_parent/waits'
      ]

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
    0: '/api/threads/t_parent/waits'
  actual:
    0: '/api/threads/t_parent/waits'
    1: '/api/threads/t_parent/waits'
  operator: 'deepStrictEqual'
  stack: |-
    <anonymous> (/Users/adam/bud/web/src/features/threads/use-thread-waits.test.tsx:43:12)
    async withFetch (/Users/adam/bud/web/src/features/threads/use-thread-waits.test.tsx:29:9)
    async TestContext.<anonymous> (/Users/adam/bud/web/src/features/threads/use-thread-waits.test.tsx:34:3)
    async Test.run (node:internal/test_runner/test:1054:7)
    async startSubtestAfterBootstrap (node:internal/test_runner/harness:296:3)
```

One timing-sensitive thread-wait assertion failed under concurrent builds and left the test process polling. Stopped that test process and repeated the suite alone. All 234 tests passed. No change to unrelated thread waits.

## Expired holds on a returning thread

Age a hold past 24 hours and start another invocation of the same thread.
The sync query protects every hold during a live lease. Pruning only at the
next skill load would briefly restore expired trees and could also remove a
still-running invocation's old revision on another load. Prune expired rows
when work begins, together with the refresh of unexpired rows.

## Final verification

The service build and suite passed (1,073 passed, 71 skipped), as did 80
focused database tests. After the retention change, the invocation and
content database suites passed again, including pruning expired holds at
turn start. Verified 0095 against an isolated schema with the composite FK.
The shared local database had unrelated push changes, so only the generated
migration was applied there. The full push ran against a disposable database.

The daemon build and serial library suite passed. The four mirror tests
also passed after adding corrupt-download recovery. Both terminal smoke
commands in the [checklist](../plan/skills-and-cli/validation-checklist.md#phase-5-evidence)
passed again after the final service changes. The web build, unit suite and
render suite passed. Removed the disposable database and temporary smoke
directories.
