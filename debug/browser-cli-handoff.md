# Browser handoff and workspace identity

## Environment

macOS arm64, local PostgreSQL, service and daemon from Phase 4b.
No live provider needed.

## Reproduction and observations

Open two workspaces on one machine as the same owner. Request help in A,
take control in B and try to return via A. The resource is shared, so
`get(owner, A)` also sees B's override ID. In code inspection, `release`
checked the viewer and override but omitted the controlling session.
`returnFromChat` routed any pending prompt to the resource's current
controller. A's prompt could therefore end B's override even though
the durable agent request only binds to an override acquired in A.

## Expected and proposed fix

Require the controller's exact session for viewer releases. For explicit
agent prompts validate the associated override in addition to session and
revision before accepting a chat return. Keep resource-wide implicit waits.
Cover sibling workspaces, stale viewers and continuation cleanup in
the browser control and continuation tests. Update the browser spec.

## Validation

`cd bud && cargo test -- --test-threads=6`

```
thread 'cli_context_uses_only_the_live_holder_session' (13147416) panicked at tests/terminal_stem.rs:3721:5:
assertion `left == right` failed
  left: "5"
 right: "6"
```

The handoff case wrote to the reattachment test's status file. Use a
separate file to prevent the reattachment check from reading it early.

`cd service && BUD_DATA_DB_TEST=1 pnpm exec node --import tsx --test src/agent/{invocation-repository,invocation-worker,invocation-executor,browser-tools,terminal-cli,web-view-cli,transcript-writer,conversation-loader,context-budget-snapshot}.test.ts src/browser/{control,continuation,broker,repl,repository,image-references,image-artifacts,transport,agent-capture}.test.ts`

```
not ok 74 - durable browser wait survives restart and pairs multi-call continuations once
The expression evaluated to a falsy value:
  assert.ok(typeof stale !== "string")
TestContext.<anonymous> (/Users/adam/bud/service/src/browser/continuation.test.ts:180:16)
```

A returned resource retains its last control operation (`end`). Check
live agent authority, absence of an override and private state, and exact
control epochs. A retained receipt should not block a second handoff.

`pnpm --dir service test` before migrating the populated local database

```
not ok 1095 - trusted-origin preflight advertises the full browser API method set
Failed query: select a.generation, a.web_view_input, a.handoff_input, a.browser_images, b.shell_generation, e.generation
      from terminal_cli_action a, terminal_cli_binding b, terminal_cli_epoch e limit 0
```

Startup checks correctly require 0094. The fresh database had the new
schema from `db:push`. Apply just 0094 to local bud to preserve the
six existing receipts and unrelated tables, then rerun.

`cd service && pnpm exec eslint $(git diff --name-only --relative |grep '\.ts$') src/agent/cli-wait.ts`

```
src/browser/continuation.test.ts
16:15  error  'BrowserCarrier' is defined but never used. Allowed unused vars must match /^_/u  @typescript-eslint/no-unused-vars
```

Remove the unused type import from the updated test.
