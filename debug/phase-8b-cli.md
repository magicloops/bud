# Phase 8b delegation validation

Local macOS, PostgreSQL 17 in disposable databases, mocked provider. See the
[plan](../plan/skills-and-cli/phase-8-agent-operations.md). Exercise CLI
authorization, registration, cancellation, fork replay and migration checks.
Use the same transaction for the effects and the receipt. Verify terminal
continuity with the Rust holder tests.

## Service type checks

`pnpm --dir service build`

```text
> @bud/service@0.0.1 build /Users/adam/bud/service
> tsc --project tsconfig.json

src/agent/invocation-repository.ts(831,78): error TS2339: Property 'threadId' does not exist on type 'InvocationLease'.
src/llm/providers/openai-tool-schema.test.ts(16,9): error TS2353: Object literal may only specify known properties, and 'threads' does not exist in type '{ google?: boolean | undefined; budContent?: boolean | undefined; budContentEdit?: boolean | undefined; }'.
 ELIFECYCLE  Command failed with exit code 2.
```

The step check needs the full invocation including the source thread. Pass the worker invocation and remove the obsolete thread option from the schema test.

## Canonical fork replay

`cd service && pnpm build && pnpm exec node --import tsx --test src/agent/{thread-handoff,terminal-cli,agent-service,bud-tools,context-tool-catalog,fork-context}.test.ts`

```text
not ok 21 - agent hand-off: start, send, wait, cycles, caps and Stop
  ---
  duration_ms: 753.221959
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/thread-handoff.test.ts:1:1219'
  failureType: 'testCodeFailure'
  error: |-
    The input did not match the regular expression /You are the new thread this call created[\s\S]*Try the other approach\./. Input:

    `Task from the thread that started this one (Bud "Alpha", thread 8050b6a1-1fdd-4c54-ae48-06d9b2d4b773: your user's own agent, delegating work to you). Do it; your final reply is your result, delivered to that thread when it waits for it, so there is no need to send it back with bud thread send:\n` +
      'Try the other approach.'

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
  actual: |-
    Task from the thread that started this one (Bud "Alpha", thread 8050b6a1-1fdd-4c54-ae48-06d9b2d4b773: your user's own agent, delegating work to you). Do it; your final reply is your result, delivered to that thread when it waits for it, so there is no need to send it back with bud thread send:
    Try the other approach.
  operator: 'match'
  stack: |-
    TestContext.<anonymous> (/Users/adam/bud/service/src/agent/thread-handoff.test.ts:414:10)
    process.processTicksAndRejections (node:internal/process/task_queues:103:5)
    async Test.run (node:internal/test_runner/test:1054:7)
    async startSubtestAfterBootstrap (node:internal/test_runner/harness:296:3)
  ...
```

One canonical replay assertion still expected the retired provider call. Both replay paths should receive the attributed CLI task and a normal fork note.

## Assistant completion

`export BUD_STREAM_TEST_CA="$(mkcert -CAROOT)/rootCA.pem"; export BUD_TEST_BINARY="$PWD/bud/target/debug/bud"; cd service && pnpm build && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`

```text
not ok 23 - assistant completion: intermediate before persistence
  ---
  duration_ms: 3.368458
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/assistant-completion.test.ts:1:596'
  failureType: 'testCodeFailure'
  error: |-
    The input did not match the regular expression /injected persistence failure/. Input:

    'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n' +
      '+ actual - expected\n' +
      '\n' +
      "+ 'final'\n" +
      "- 'intermediate'\n"

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
  actual:
  error: |-
    Expected values to be strictly equal:
    + actual - expected

    + 'final'
    - 'intermediate'

  stack: |-
    NodePgDatabase.failPersistence (/Users/adam/bud/service/src/agent/assistant-completion.test.ts:55:14)
    Object.apply (node:internal/test_runner/mock/mock:765:20)
    recordLlmCall (/Users/adam/bud/service/src/llm/provider-ledger.ts:133:12)
    AgentService.runAgentFlow (/Users/adam/bud/service/src/agent/agent-service.ts:756:15)
    async waitForActual (node:assert:644:5)
    async Function.rejects (node:assert:767:25)
    async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/assistant-completion.test.ts:81:10)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  operator: 'rejects'
  stack: |-
    async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/assistant-completion.test.ts:81:10)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
```

The intermediate completion fixture and the automation sibling fixture need an offered tool after retiring bud_list. Use terminal_list to keep the intermediate response and park tests meaningful.

## Fork snapshot

`pnpm --dir service exec node --import tsx --test src/agent/thread-handoff.test.ts`
reported `[conversation_loader] repaired orphaned tool calls in replay (crashed turn left function calls without outputs)`.
A snapshot taken while the source's terminal command is running legitimately
lacks its result. Mark unfinished inherited calls at the fork boundary so
the fork sees that work may still be running in its source. Preserve actual
crash repair for calls in the current thread.

## Grant and attribution checks

The existing clone query read source grants without locking them. An
owner could concurrently revoke an additional grant during the copy.
Hold a share lock on the source grants until commit and exercise grant
replacement after CLI worker release. Cross-check the audit origin, Bud,
thread and invocation with the admitted input. Use the actual stored
`terminal.send` spelling for the source's completed fork command.

## Grant removal and timing

`export BUD_STREAM_TEST_CA="$(mkcert -CAROOT)/rootCA.pem"; export BUD_TEST_BINARY="$PWD/bud/target/debug/bud"; cd service && pnpm build && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`

```text
not ok 1 - web research is invocation bound across carriers and suppresses canceled responses
      ---
      duration_ms: 955036.03575
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:5913'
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
    not ok 10 - delegation commits once, ends the step on registration and delivers one attributed result
      ---
      duration_ms: 3357.703916
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:48700'
      failureType: 'testCodeFailure'
      error: |-
        The expression evaluated to a falsy value:

          assert.ok(current)

      code: 'ERR_ASSERTION'
      name: 'AssertionError'
      expected: true
      operator: '=='
      stack: |-
        Object.input (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:171:14)
        process.processTicksAndRejections (node:internal/process/task_queues:103:5)
        async task (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:931:55)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:994:31)
        async Test.run (node:internal/test_runner/test:1054:7)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:925:3)
        async Test.run (node:internal/test_runner/test:1054:7)
        async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
      ...
not ok 184 - terminal CLI authorization and recovery
  ---
  duration_ms: 979691.987875
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:1:4508'
  failureType: 'subtestsFailed'
  error: '2 subtests failed'
  code: 'ERR_TEST_FAILURE'
  ...
```

Several tests experienced a wall-clock jump of over 950 seconds, exceeding the web research fixture timeout. The delegation fixture also attempted a new call after grant removal, which correctly retires the binding. Exercise cancellation before revocation and start a separate turn for the replacement test.

## Started thread polling

`pnpm --dir web test && pnpm --dir web test:render`

```text
not ok 221 - started threads: read on open, read again while one is moving, and no more once all are settled
  ---
  duration_ms: 121.786458
  type: 'test'
  location: '/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:5:1112'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected

      [
        '/api/threads/t_parent/started',
    +   '/api/threads/t_parent/started'
      ]

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
    0: '/api/threads/t_parent/started'
  actual:
    0: '/api/threads/t_parent/started'
    1: '/api/threads/t_parent/started'
  operator: 'deepStrictEqual'
  stack: |-
    <anonymous> (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:44:12)
    async withFetch (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:30:9)
    async TestContext.<anonymous> (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:35:3)
    async Test.run (node:internal/test_runner/test:1054:7)
    async startSubtestAfterBootstrap (node:internal/test_runner/harness:296:3)
  ...
not ok 222 - started threads: a turn starting or ending, and refresh(), read the list again; a failed read keeps the last list
  ---
  duration_ms: 27.229333
  type: 'test'
  location: '/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:5:2021'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly equal:

    3 !== 2

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected: 2
  actual: 3
  operator: 'strictEqual'
  stack: |-
    <anonymous> (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:72:12)
    async withFetch (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:30:9)
    async TestContext.<anonymous> (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:59:3)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
not ok 223 - listing a thread: PATCH listed, the returned row goes to the caller, and a refusal is shown
  ---
  duration_ms: 11.075917
  type: 'test'
  location: '/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:5:3128'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected
    ... Skipped lines

      [
        [
          'PATCH',
          '/api/threads/t_child/listed',
          {
    ...
        [
    +     'GET',
    +     '/api/threads/t_parent/started',
    +     null
    +   ],
    +   [
          'PATCH',
          '/api/threads/t_child/listed',
          {
            listed: true
          }

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
    0:
      0: 'PATCH'
      1: '/api/threads/t_child/listed'
      2:
        listed: true
    1:
      0: 'PATCH'
      1: '/api/threads/t_child/listed'
      2:
        listed: true
    2:
      0: 'PATCH'
      1: '/api/threads/t_child/listed'
      2:
        listed: false
  actual:
    0:
      0: 'PATCH'
      1: '/api/threads/t_child/listed'
      2:
        listed: true
    1:
      0: 'GET'
      1: '/api/threads/t_parent/started'
      2: ~
    2:
      0: 'PATCH'
      1: '/api/threads/t_child/listed'
      2:
        listed: true
    3:
      0: 'PATCH'
      1: '/api/threads/t_child/listed'
      2:
        listed: false
  operator: 'deepStrictEqual'
  stack: |-
    <anonymous> (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:109:12)
    async withFetch (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:30:9)
    async TestContext.<anonymous> (/Users/adam/bud/web/src/features/threads/use-started-threads.test.tsx:87:3)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
```

The first render test assumed five milliseconds of wall time always elapsed before a twenty millisecond interval. Under load an extra poll fired. The assertion prevented unmount and the interval leaked into two following tests. Use controlled interval ticks and teardown. Exercise the first CLI child while a parent is still active, since terminal commands no longer emit a thread tool result.

## Validation results

- Applied migrations through 0102 to an isolated local PostgreSQL database,
  generated `0103_cli_delegation.sql` and ran `pnpm --dir service db:migrate`.
  Ran `pnpm --dir service db:push` on a separate fresh database. Verified
  both action constraints in each database. Removed both after testing.
- Service build and full PostgreSQL suite passed all 1,218 tests. The
  [CLI integration test](../service/src/agent/terminal-cli.test.ts)
  exercises both carriers, one-shot effects, rollback, attribution,
  canceled and replaced authority, duplicate waits and early delivery.
- `cargo build`, `cargo test --lib -- --test-threads=1` and
  `cargo test --test terminal_stem cli_` passed in `bud/` on macOS.
  263 library tests passed, 16 ignored. Both selected terminal tests passed.
  A holder script used simulated service replies for list, start and wait.
- Ran both `smoke-ws-terminal.ts` and `smoke-grpc-data-terminal.ts`
  from `service/` with `SMOKE_CLI=1 TMPDIR=/tmp pnpm exec tsx`.
  Real daemon, live service and separate worker verified inventory.
- Web unit and render suites passed 334 and 238 tests respectively.
  A controlled interval discovers a CLI child before the parent finishes.
- Live model and Linux rollout checks remain open in the
  [checklist](../plan/skills-and-cli/validation-checklist.md).
