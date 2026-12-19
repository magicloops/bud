# Phase 8a validation

macOS, local PostgreSQL 17, isolated test databases, mock provider calls.

## Tool removal

`pnpm --dir service build`

```text
src/agent/context-tool-catalog.test.ts(19,54): error TS2554: Expected 5-6 arguments, but got 8.
```

The catalog fixture passes retired activation and bootstrap options. Remove those arguments and verify the live and idle catalogs.

## small8

`cd service && pnpm exec node --import tsx --test src/agent/{context-tool-catalog,automation*,invocation-executor,invocation-automation-proposal,terminal-cli}.test.ts src/bud-content/skill.test.ts src/llm/providers/openai-tool-schema.test.ts`

```text
not ok 1 - agent parks automation.request-activation after terminal dispatch and emits committed public metadata
  ---
  duration_ms: 7.269166
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:1:754'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:
    + actual - expected

    + 'final'
    - 'agent.tool_call'

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 'agent.tool_call'
  actual: 'final'
  operator: 'strictEqual'
  stack: |-
    Object.emit (/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:24:14)
    AgentService.runAgentFlow (/Users/adam/bud/service/src/agent/agent-service.ts:1180:40)
    async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:57:18)
    async Test.run (node:internal/test_runner/test:1054:7)
    async startSubtestAfterBootstrap (node:internal/test_runner/harness:296:3)
  ...
not ok 2 - agent parks automation.request-existing-contacts after terminal dispatch and emits committed public metadata
  ---
  duration_ms: 0.945792
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:1:754'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:
    + actual - expected

    + 'final'
    - 'agent.tool_call'

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 'agent.tool_call'
  actual: 'final'
  operator: 'strictEqual'
  stack: |-
    Object.emit (/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:24:14)
    AgentService.runAgentFlow (/Users/adam/bud/service/src/agent/agent-service.ts:1180:40)
    async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:57:18)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
not ok 9 - automation names are historical only and cannot be dispatched
  ---
  duration_ms: 1.534875
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/automation-tools.test.ts:1:2703'
  failureType: 'testCodeFailure'
  error: 'Missing expected exception.'
  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  operator: 'throws'
  stack: |-
    TestContext.<anonymous> (/Users/adam/bud/service/src/agent/automation-tools.test.ts:48:12)
    Test.runInAsyncScope (node:async_hooks:214:14)
    Test.run (node:internal/test_runner/test:1047:25)
    Test.processPendingSubtests (node:internal/test_runner/test:744:18)
    Test.postRun (node:internal/test_runner/test:1173:19)
    Test.run (node:internal/test_runner/test:1101:12)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
    not ok 2 - MCP requires live consent and one-use approvals, including after elicitation
      ---
      duration_ms: 20158.871917
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:7850'
      failureType: 'testCodeFailure'
      error: |-
        The expression evaluated to a falsy value:

          assert.ok(typeof job !== "string")

      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      expected: true
      actual: false
      operator: '=='
      stack: |-
        execute (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:302:14)
        process.processTicksAndRejections (node:internal/process/task_queues:103:5)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:350:5)
        async Test.run (node:internal/test_runner/test:1054:7)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:240:3)
        async Test.run (node:internal/test_runner/test:1054:7)
        async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
      ...
not ok 26 - terminal CLI authorization and recovery
  ---
  duration_ms: 35518.524916
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:1:4066'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  code: 'ERR_TEST_FAILURE'
  ...
```

The loop mock lacked a pending terminal handler and used an offline machine. Retired model names yield no directives. Repeat the MCP test to isolate a possible rate limit.

## quick8

`cd service && pnpm exec node --import tsx --test src/agent/{context-tool-catalog,automation*,invocation-executor,invocation-automation-proposal}.test.ts src/bud-content/skill.test.ts src/llm/providers/openai-tool-schema.test.ts`

```text
not ok 1 - agent parks automation.request-activation after terminal dispatch and emits committed public metadata
  ---
  duration_ms: 7.755709
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:1:754'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:
    + actual - expected

    + 'final'
    - 'agent.tool_call'

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 'agent.tool_call'
  actual: 'final'
  operator: 'strictEqual'
  stack: |-
    Object.emit (/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:24:14)
    AgentService.runAgentFlow (/Users/adam/bud/service/src/agent/agent-service.ts:1180:40)
    async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:57:18)
    async Test.run (node:internal/test_runner/test:1054:7)
    async startSubtestAfterBootstrap (node:internal/test_runner/harness:296:3)
  ...
not ok 2 - agent parks automation.request-existing-contacts after terminal dispatch and emits committed public metadata
  ---
  duration_ms: 0.973792
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:1:754'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:
    + actual - expected

    + 'final'
    - 'agent.tool_call'

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 'agent.tool_call'
  actual: 'final'
  operator: 'strictEqual'
  stack: |-
    Object.emit (/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:24:14)
    AgentService.runAgentFlow (/Users/adam/bud/service/src/agent/agent-service.ts:1180:40)
    async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/automation-agent-loop.test.ts:57:18)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
```

The terminal loop now exercises online dispatch with a pending-tool handler and simulated worker notification. Both events passed.

## cli8

`cd service && pnpm exec node --import tsx --test src/agent/terminal-cli.test.ts`

```text
not ok 10 - only the issuing human terminal can settle management work, including after a lost reply
      ---
      duration_ms: 1198.592834
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:48501'
      failureType: 'testCodeFailure'
      error: |-
        The expression evaluated to a falsy value:

          assert.ok(current)

      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      expected: true
      operator: '=='
      stack: |-
        Object.input (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:165:14)
        process.processTicksAndRejections (node:internal/process/task_queues:103:5)
        async create (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:922:38)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:978:34)
        async Test.run (node:internal/test_runner/test:1054:7)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:919:3)
        async Test.run (node:internal/test_runner/test:1054:7)
        async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
      ...
    not ok 11 - CLI reviews freeze exact drafts and only match contacts through permitted fields
      ---
      duration_ms: 1080.659959
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:52224'
      failureType: 'testCodeFailure'
      error: |-
        Failed query: insert into "automation_bootstrap_proposal_member" ("proposal_id", "ordinal", "contact_revision_id", "created_by_user_id", "tenant_id") values ($1, $2, $3, $4, $5)
        params: bp_01MA7GD3GE5V87Y38TF38RTGRZ,0,01MA7GCNYBE1QF26T8FCWWAJWP,owner,tenant
      code: 'ERR_TEST_FAILURE'
      stack: |-
        NodePgPreparedQuery.queryWithCache (/Users/adam/bud/service/node_modules/.pnpm/drizzle-orm@0.44.7_@types+pg@8.15.6_kysely@0.28.12_pg@8.16.3/node_modules/src/pg-core/session.ts:73:11)
        process.processTicksAndRejections (node:internal/process/task_queues:103:5)
        async AutomationBootstrapProposals.requestInTransaction (/Users/adam/bud/service/src/personal-data/automation-bootstrap-proposals.ts:123:5)
        async <anonymous> (/Users/adam/bud/service/src/agent/invocation-repository.ts:684:28)
        async NodePgTransaction.transaction (/Users/adam/bud/service/node_modules/.pnpm/drizzle-orm@0.44.7_@types+pg@8.15.6_kysely@0.28.12_pg@8.16.3/node_modules/src/node-postgres/session.ts:295:19)
        async <anonymous> (/Users/adam/bud/service/src/agent/invocation-repository.ts:668:25)
        async <anonymous> (/Users/adam/bud/service/src/agent/invocation-timing.ts:68:18)
        async NodePgSession.transaction (/Users/adam/bud/service/node_modules/.pnpm/drizzle-orm@0.44.7_@types+pg@8.15.6_kysely@0.28.12_pg@8.16.3/node_modules/src/node-postgres/session.ts:258:19)
        async invocationTimingTransaction (/Users/adam/bud/service/src/agent/invocation-timing.ts:65:18)
        async review (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:1019:22)
      ...
not ok 3 - terminal CLI authorization and recovery
  ---
  duration_ms: 19807.409208
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:1:4290'
  failureType: 'subtestsFailed'
  error: '2 subtests failed'
  code: 'ERR_TEST_FAILURE'
  ...
```

Removing the grant also removes the terminal binding. Test the later turn before revoking access. Clone the proposal member table into the fixture. The MCP test passed on rerun.

## all8

`export BUD_STREAM_TEST_CA="$(mkcert -CAROOT)/rootCA.pem"; export BUD_TEST_BINARY="$PWD/bud/target/debug/bud"; cd service && pnpm build && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`

```text
not ok 5 - Health scopes, whole nights, attributable pages and revocation on both carriers
      ---
      duration_ms: 84247.400625
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:31599'
      failureType: 'testCodeFailure'
      error: |-
        Command failed: /Users/adam/.nvm/versions/node/v22.23.5/bin/node --import tsx --input-type=module --eval
            import { TerminalCliStore } from "./src/agent/terminal-cli-store.ts";
            import { pool } from "./src/db/client.ts";
            const store = new TerminalCliStore();
            try {
              for (let i = 0; i < 100; i++) {
                if (await store.work(process.env.FIXTURE_WORKER)) break;
                if (i === 99) throw Error("CLI action missing");
                await new Promise(resolve => setTimeout(resolve, 30));
              }
            } finally { await pool.end(); }


      code: 'ERR_TEST_FAILURE'
      stack: |-
        genericNodeError (node:internal/errors:983:15)
        wrappedFn (node:internal/errors:537:14)
        ChildProcess.exithandler (node:child_process:417:12)
        ChildProcess.emit (node:events:519:28)
        maybeClose (node:internal/child_process:1101:16)
        ChildProcess._handle.onexit (node:internal/child_process:304:5)
      ...
    not ok 9 - automation authority is shared across existing terminals, and confined to the admitted thread
      ---
      duration_ms: 18.606375
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:43651'
      failureType: 'testCodeFailure'
      error: |-
        Failed query: insert into "agent_data_grant" ("created_by_user_id", "tenant_id", "scopes", "contact_fields", "health_types", "version", "history_days", "updated_at", "updated_by_user_id") values ($1, default, $2, default, default, $3, default, default, $4)
        params: owner,["contacts.read","location.read"],1,owner
      code: 'ERR_TEST_FAILURE'
      stack: |-
        NodePgPreparedQuery.queryWithCache (/Users/adam/bud/service/node_modules/.pnpm/drizzle-orm@0.44.7_@types+pg@8.15.6_kysely@0.28.12_pg@8.16.3/node_modules/src/pg-core/session.ts:73:11)
        process.processTicksAndRejections (node:internal/process/task_queues:103:5)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:865:5)
        async Test.run (node:internal/test_runner/test:1054:7)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:852:3)
        async Test.run (node:internal/test_runner/test:1054:7)
        async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
      ...
    not ok 11 - CLI reviews freeze exact drafts and only match contacts through permitted fields
      ---
      duration_ms: 783.766875
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:52224'
      failureType: 'testCodeFailure'
      error: |-
        Expected values to be strictly equal:
        + actual - expected

        + 'DENIED'
        - 'PENDING'

      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      expected: 'PENDING'
      actual: 'DENIED'
      operator: 'strictEqual'
      stack: |-
        TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:1034:14)
        process.processTicksAndRejections (node:internal/process/task_queues:103:5)
        async Test.run (node:internal/test_runner/test:1054:7)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:986:3)
        async Test.run (node:internal/test_runner/test:1054:7)
        async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
      ...
not ok 184 - terminal CLI authorization and recovery
  ---
  duration_ms: 98995.062583
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:1:4290'
  failureType: 'subtestsFailed'
  error: '3 subtests failed'
  code: 'ERR_TEST_FAILURE'
  ...
not ok 314 - operation-driven media idles across heartbeat windows, coalesces credit, and revokes idle viewers
  ---
  duration_ms: 91848.832417
  type: 'test'
  location: '/Users/adam/bud/service/src/browser/media-idle.test.ts:1:510'
  failureType: 'testCodeFailure'
  error: |-
    idle first viewer retains sizing authority

    false !== true

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: true
  actual: false
  operator: 'strictEqual'
  stack: |-
    TestContext.<anonymous> (/Users/adam/bud/service/src/browser/media-idle.test.ts:83:10)
    runNextTicks (node:internal/process/task_queues:64:5)
    process.processTimers (node:internal/timers:518:9)
    async Test.run (node:internal/test_runner/test:1054:7)
    async startSubtestAfterBootstrap (node:internal/test_runner/harness:296:3)
  ...
```

Two long pauses during concurrent tests exceeded both carrier and idle deadlines. The first interrupted fixture left a Health grant in place. Seed contacts independently for the CLI review and recheck the full suite.

## build8c

`pnpm --dir service build`

```text
> @bud/service@0.0.1 build /Users/adam/bud/service
> tsc --project tsconfig.json

src/agent/terminal-cli.test.ts(1163,18): error TS2554: Expected 3 arguments, but got 2.
 ELIFECYCLE  Command failed with exit code 2.
```

The new scheduler fixture must supply the outcome code to finish.

## cli8c

`cd service && pnpm exec node --import tsx --test src/agent/terminal-cli.test.ts`

```text
not ok 13 - two scheduled admissions with new_thread select independent terminals across deferral
      ---
      duration_ms: 146.640792
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:60138'
      failureType: 'testCodeFailure'
      error: |-
        Failed query: select distinct "thread_wait"."id" from "thread_wait" inner join "thread_wait_target" on ("thread_wait_target"."wait_id" = "thread_wait"."id" and "thread_wait_target"."created_by_user_id" = "thread_wait"."created_by_user_id") where ("thread_wait"."created_by_user_id" = $1 and "thread_wait"."status" = $2 and "thread_wait_target"."target_invocation_id" in ($3)) order by "thread_wait"."id" asc
        params: owner,pending,01MA7JEVPK7QKJPDSRV745D2NN
      code: 'ERR_TEST_FAILURE'
      stack: |-
        NodePgPreparedQuery.queryWithCache (/Users/adam/bud/service/node_modules/.pnpm/drizzle-orm@0.44.7_@types+pg@8.15.6_kysely@0.28.12_pg@8.16.3/node_modules/src/pg-core/session.ts:73:11)
        process.processTicksAndRejections (node:internal/process/task_queues:103:5)
        async <anonymous> (/Users/adam/bud/service/node_modules/.pnpm/drizzle-orm@0.44.7_@types+pg@8.15.6_kysely@0.28.12_pg@8.16.3/node_modules/src/node-postgres/session.ts:154:19)
        async deliverThreadWaits (/Users/adam/bud/service/src/agent/thread-waits.ts:241:22)
        async InvocationRepository.deliverWaitsFor (/Users/adam/bud/service/src/agent/invocation-repository.ts:853:5)
        async <anonymous> (/Users/adam/bud/service/src/agent/invocation-repository.ts:515:7)
        async <anonymous> (/Users/adam/bud/service/src/agent/invocation-timing.ts:68:18)
        async NodePgSession.transaction (/Users/adam/bud/service/node_modules/.pnpm/drizzle-orm@0.44.7_@types+pg@8.15.6_kysely@0.28.12_pg@8.16.3/node_modules/src/node-postgres/session.ts:258:19)
        async invocationTimingTransaction (/Users/adam/bud/service/src/agent/invocation-timing.ts:65:18)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:1163:7)
      ...
not ok 3 - terminal CLI authorization and recovery
  ---
  duration_ms: 23169.409542
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:1:4364'
  failureType: 'subtestsFailed'
  error: '1 subtest failed'
  code: 'ERR_TEST_FAILURE'
  ...
```

Include thread_wait_target in the isolated fixture so that completion can check for waiting threads.

## Final evidence

Migration 0102 applied over 0101 on a disposable local database.
A separate fresh database accepted `pnpm --dir service db:push`. Restoring the 0101 checks there and repeating the push installed both 0102 checks.
The generated snapshot changes only terminal_cli_action. The new schema
check rejects a service start at 0101.

The full service build and 1,217 tests passed on rerun, including the
cross-process CLI fixture, both owner decisions, field filtering, rollback
of a failed receipt and the two scheduled admissions. The web build,
334 web unit tests and 237 render tests passed. Both review cards replace
the synthetic terminal row with the same client ID.

On macOS, `cargo build`, `cargo test --lib -- --test-threads=1`
(263 passed, 16 ignored) and `cargo test --test terminal_stem cli_`
(two passed) exercised file input, stdin and stopping on a pending review.
The terminal test simulates service replies. The service tests use real
PostgreSQL and local carriers. Live owner and Linux validation remain open.

Deploy migration 0102, upgrade gateways and workers together, install
CLI v11 and restart the daemon. Refresh the web app. Roll back binaries
together if needed, retaining the additive checks and existing decisions.
Reconcile pending reviews and interrupted scripts before retrying.
