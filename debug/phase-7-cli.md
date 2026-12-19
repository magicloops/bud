# Phase 7 CLI validation

macOS, Node 22, PostgreSQL 17. Isolated local databases, synthetic accounts and mocked HTTP. No real Workspace or Firecrawl traffic. See [plan](../plan/skills-and-cli/phase-7-integrations.md).

## Build

`pnpm --dir service build` caught missing narrowing of idle authority and an optional result type.

```text
> @bud/service@0.0.1 build /Users/adam/bud/service
> tsc --project tsconfig.json

src/agent/terminal-cli-store.ts(374,45): error TS2339: Property 'turnId' does not exist on type '{ invocationId: null; workerId: null; fence: null; ceiling: undefined; machine: string; threadId: string; budId: string; createdByUserId: string; tenantId: string | null; handle: string | null; } | { ...; }'.
  Property 'turnId' does not exist on type '{ invocationId: null; workerId: null; fence: null; ceiling: undefined; machine: string; threadId: string; budId: string; createdByUserId: string; tenantId: string | null; handle: string | null; }'.
src/agent/terminal-cli-store.ts(375,78): error TS2339: Property 'turnId' does not exist on type '{ invocationId: null; workerId: null; fence: null; ceiling: undefined; machine: string; threadId: string; budId: string; createdByUserId: string; tenantId: string | null; handle: string | null; } | { ...; }'.
  Property 'turnId' does not exist on type '{ invocationId: null; workerId: null; fence: null; ceiling: undefined; machine: string; threadId: string; budId: string; createdByUserId: string; tenantId: string | null; handle: string | null; }'.
src/agent/terminal-cli-store.ts(425,52): error TS2339: Property 'turnId' does not exist on type 'Authority'.
  Property 'turnId' does not exist on type '{ invocationId: null; workerId: null; fence: null; ceiling: undefined; machine: string; threadId: string; budId: string; createdByUserId: string; tenantId: string | null; handle: string | null; }'.
src/agent/terminal-cli.test.ts(224,25): error TS2339: Property 'result' does not exist on type '{ code: string; result: Record<string, unknown> | undefined; } | { code: string; }'.
  Property 'result' does not exist on type '{ code: string; }'.
 ELIFECYCLE  Command failed with exit code 2.
```

Require a positive invocation before accessing turn fields. Give the integration reply an explicit optional result.

## The fixture submitted more than 16 commands in one second. Wait for admission capacity in the test.

`cd service && pnpm exec node --import tsx --test src/agent/terminal-cli.test.ts`

```text
not ok 2 - MCP requires live consent and one-use approvals, including after elicitation
      ---
      duration_ms: 1553.045209
      type: 'test'
      location: '/Users/adam/bud/service/src/agent/terminal-cli.test.ts:5:7650'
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
        execute (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:296:14)
        process.processTicksAndRejections (node:internal/process/task_queues:103:5)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:361:19)
        async Test.run (node:internal/test_runner/test:1054:7)
        async TestContext.<anonymous> (/Users/adam/bud/service/src/agent/terminal-cli.test.ts:236:3)
        async Test.run (node:internal/test_runner/test:1054:7)
        async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
      ...
```

## Fork replay asserted the old built-in skill list. Include the research entry.

`cd service && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`

```text
not ok 112 - fork and clone: read-through, boundaries, compaction, ownership
  ---
  duration_ms: 1069.448291
  type: 'test'
  location: '/Users/adam/bud/service/src/agent/fork-context.test.ts:1:1958'
  failureType: 'testCodeFailure'
  error: |-
    The input did not match the regular expression /^# Skills\n[\s\S]*\n- app-data: [^\n]+\n- browser: [^\n]+\n- contacts: [^\n]+\n- frontend: [^\n]+\n- health: [^\n]+\n- location: [^\n]+\n- places: [^\n]+\n- web-view: [^\n]+$/. Input:

    '# Skills\n' +
      'Instructions for particular kinds of work. Only the names and descriptions are here. Before doing work a skill covers, load it with skill_load and follow it.\n' +
      '- app-data: Set up standing personal data access for a web backend or scheduled script, or request phone source access during a user turn.\n' +
      '- browser: Use the Bud browser for interactive websites, local UI checks, screenshots and asking the user to take control. Load it before a browser task or to diagnose unavailable access.\n' +
      '- contacts: Search approved phone contacts, retrieve a contact or inspect observed revisions from a Bud terminal. Load for names, organizations, phone numbers, emails and contact automation follow-up.\n' +
      '- frontend: Building or changing a website, web app or any user interface. Covers reducing complexity, responsive and mobile layout, viewport and safe-area rules, visual design, and starting a dev server with a preview. Load it before writing or editing frontend code.\n' +
      '- health: Load for recorded workouts, activity, sleep, sleep stages, and local comparisons of Health data across dates.\n' +
      "- location: Load for the user's current or past location, nearby context, phone readings, visits and where a contact was first observed.\n" +
      "- places: Load to find nearby venues, infer a likely place, check hours or details, list saved place IDs for automations, or save a place at the user's request.\n" +
      '- research: Search the public web, verify facts against sources, read public URLs and cite pages from a connected Bud terminal.\n' +
      '- web-view: Load before starting, restarting, presenting or closing a local HTTP app. Check saved ports and show the user a direct private preview.'

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
  actual: |-
    # Skills
    Instructions for particular kinds of work. Only the names and descriptions are here. Before doing work a skill covers, load it with skill_load and follow it.
    - app-data: Set up standing personal data access for a web backend or scheduled script, or request phone source access during a user turn.
    - browser: Use the Bud browser for interactive websites, local UI checks, screenshots and asking the user to take control. Load it before a browser task or to diagnose unavailable access.
    - contacts: Search approved phone contacts, retrieve a contact or inspect observed revisions from a Bud terminal. Load for names, organizations, phone numbers, emails and contact automation follow-up.
    - frontend: Building or changing a website, web app or any user interface. Covers reducing complexity, responsive and mobile layout, viewport and safe-area rules, visual design, and starting a dev server with a preview. Load it before writing or editing frontend code.
    - health: Load for recorded workouts, activity, sleep, sleep stages, and local comparisons of Health data across dates.
    - location: Load for the user's current or past location, nearby context, phone readings, visits and where a contact was first observed.
    - places: Load to find nearby venues, infer a likely place, check hours or details, list saved place IDs for automations, or save a place at the user's request.
    - research: Search the public web, verify facts against sources, read public URLs and cite pages from a connected Bud terminal.
    - web-view: Load before starting, restarting, presenting or closing a local HTTP app. Check saved ports and show the user a direct private preview.
  operator: 'match'
  stack: |-
    TestContext.<anonymous> (/Users/adam/bud/service/src/agent/fork-context.test.ts:427:10)
    process.processTicksAndRejections (node:internal/process/task_queues:103:5)
    async Test.run (node:internal/test_runner/test:1054:7)
    async Test.processPendingSubtests (node:internal/test_runner/test:744:7)
  ...
```

## PostgreSQL identifier lengths. Give the three composite foreign keys explicit short names.

`cd service && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`

```text
ionTrackerIfCurrent ignores stale tracker cleanup after replacement
ok 1142 - deleteSessionTrackerIfCurrent ignores stale tracker cleanup after replacement
  ---
  duration_ms: 0.099834
  type: 'test'
  ...
# Subtest: getActiveSessionTracker only returns the currently registered tracker
ok 1143 - getActiveSessionTracker only returns the currently registered tracker
  ---
  duration_ms: 0.070833
  type: 'test'
  ...
# Subtest: sendFrameToMachine refuses sessions without BudEnvelope binary support
ok 1144 - sendFrameToMachine refuses sessions without BudEnvelope binary support
  ---
  duration_ms: 0.392042
  type: 'test'
  ...
# Subtest: sendFrameToMachine uses protobuf envelope carrier for capable sessions
ok 1145 - sendFrameToMachine uses protobuf envelope carrier for capable sessions
  ---
  duration_ms: 1.91775
  type: 'test'
  ...
# Subtest: sendFrameToMachine refuses closed sockets and unknown machines
ok 1146 - sendFrameToMachine refuses closed sockets and unknown machines
  ---
  duration_ms: 0.130667
  type: 'test'
  ...
# Subtest: sendFrameToMachine refuses new long-lived work during gateway drain
ok 1147 - sendFrameToMachine refuses new long-lived work during gateway drain
  ---
  duration_ms: 0.144709
  type: 'test'
  ...
# Subtest: identity frames accept the machine id under its new and its previous name
ok 1148 - identity frames accept the machine id under its new and its previous name
  ---
  duration_ms: 2.719291
  type: 'test'
  ...
# Subtest: frames sent to a daemon name the machine both ways
ok 1149 - frames sent to a daemon name the machine both ways
  ---
  duration_ms: 0.069708
  type: 'test'
  ...
# Subtest: an error-only terminal_observe_result parses (the daemon had no holder to observe)
ok 1150 - an error-only terminal_observe_result parses (the daemon had no holder to observe)
  ---
  duration_ms: 1.972209
  type: 'test'
  ...
1..1150
# tests 1223
# suites 0
# pass 1220
# fail 3
# cancelled 0
# skipped 0
# todo 0
# duration_ms 352787.401292
```

## The Bud routes fixture also lists built-in skills. Include research.

`cd service && pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')`

```text
not ok 822 - Bud content: the Bud's tools and the owner's routes
  ---
  duration_ms: 1462.334125
  type: 'test'
  location: '/Users/adam/bud/service/src/routes/bud-content.test.ts:1:1260'
  failureType: 'testCodeFailure'
  error: |-
    Expected values to be strictly deep-equal:
    + actual - expected
    ... Skipped lines

      [
        'app-data',
        'browser',
        'contacts',
        'deploy',
    ...
        'places',
    +   'research',
        'right',
        'web-view'
      ]

  code: 'ERR_ASSERTION'
  name: 'AssertionError'
  expected:
    0: 'app-data'
    1: 'browser'
    2: 'contacts'
    3: 'deploy'
    4: 'frontend'
    5: 'health'
    6: 'left'
    7: 'location'
    8: 'places'
    9: 'right'
    10: 'web-view'
  actual:
    0: 'app-data'
    1: 'browser'
    2: 'contacts'
    3: 'deploy'
    4: 'frontend'
    5: 'health'
    6: 'left'
    7: 'location'
    8: 'places'
    9: 'research'
    10: 'right'
    11: 'web-view'
  operator: 'deepStrictEqual'
  stack: |-
    TestContext.<anonymous> (/Users/adam/bud/service/src/routes/bud-content.test.ts:184:10)
    async Test.run (node:internal/test_runner/test:1054:7)
    async startSubtestAfterBootstrap (node:internal/test_runner/harness:296:3)
  ...
```

## Concurrent Rust profile fixture reported a transient lock at reacquisition. Check serially.

`cd bud && cargo build && cargo test --lib && cargo test --test terminal_stem cli_`

```text
failures:

---- browser::profile::tests::appearance_is_seeded_once_and_restored_after_reset stdout ----

thread 'browser::profile::tests::appearance_is_seeded_once_and_restored_after_reset' (16065045) panicked at src/browser/profile.rs:352:85:
called `Result::unwrap()` on an `Err` value: browser_profile_in_use


failures:
    browser::profile::tests::appearance_is_seeded_once_and_restored_after_reset

test result: FAILED. 262 passed; 1 failed; 16 ignored; 0 measured; 0 filtered out; finished in 6.10s

error: test failed, to rerun pass `--lib`
```

## Use Unicode control categories in IDs and remove the unused import.

`cd service && pnpm exec eslint src/google/{mcp*,retention,oauth,credentials,routes}.ts src/agent/{integration-cli,terminal-cli,terminal-cli-store,cli-version}.ts src/web-retrieval/{retrieval,repository}.ts`

```text
/Users/adam/bud/service/src/google/mcp-commands.ts
   4:52  error    Unexpected control character(s) in regular expression: \x00, \x1f  no-control-regex
  36:8   warning  Missing return type on function                                    @typescript-eslint/explicit-module-boundary-types
  59:46  warning  Missing return type on function                                    @typescript-eslint/explicit-module-boundary-types
  85:8   warning  Missing return type on function                                    @typescript-eslint/explicit-module-boundary-types

/Users/adam/bud/service/src/google/mcp-routes.ts
  22:8  warning  Missing return type on function  @typescript-eslint/explicit-module-boundary-types

/Users/adam/bud/service/src/google/mcp-tasks.ts
    2:19  error    'gt' is defined but never used. Allowed unused vars must match /^_/u  @typescript-eslint/no-unused-vars
```

## Local upgrades

`pnpm --dir service db:push` on the migrated 0100 sandbox proposed
the new tables but omitted both changed CLI constraints. The new startup
check would reject that database with terminal_cli_requires_migration_0101.
Reuse only 0101's terminal_cli_action statements when the new tables exist
and the constraints are still old. Apply them together. Preserve subsequent
upgrades and skip this step on fresh pushes and normal migrations.

## Final evidence

19 December 2026. Local macOS, PostgreSQL 17, isolated databases and
synthetic owners. No real sign-in, message, event, file or external
research request. The [integration plan](../plan/skills-and-cli/phase-7-integrations.md)
describes remaining release gates.

- `pnpm --dir service db:generate --name cli_integrations` generated
  0101. Exercised `pnpm --dir service db:migrate` through 0101 and
  `pnpm --dir service db:push` on a fresh database and on the old CLI
  constraint definitions. The CLI fixture preserves an earlier receipt.
  The staged account, grant and task tables are empty after migration.
- Service build and the full test command above passed 1,223 tests with
  BUD_DATA_DB_TEST=1. [CLI tests](../service/src/agent/terminal-cli.test.ts)
  cover both carriers, a worker in another process, OAuth, two accounts,
  duplicate decisions, late data, a lost mutation and the original receipt
  after disconnection. [MCP tests](../service/src/google/mcp.test.ts)
  cover the 12 supported operations, JSON/SSE, size limits and refusal.
  [Repository tests](../service/src/web-retrieval/repository.test.ts)
  cover restart, Unicode, references, retention and simultaneous reservations.
- `pnpm --dir web build` and the connected-app render suite passed
  (39 tests). The build reports the existing large bundle warning.
  The review card renders synthetic provider text without loading an image.
- `cargo fmt --check`, build and serial library tests passed in bud.
  263 passed and 16 environment-dependent tests were ignored. Two real
  holder CLI tests passed. Clippy reported an existing doctor.rs formatting
  warning. Targeted TypeScript lint passed with five return type warnings.
- Compared the base prompt with HEAD using the service context estimator.
  7,866 to 7,684 estimated tokens. The two retired schemas contributed
  358 tokens when enabled. The new skill listing adds about 32. Estimated
  savings are 508 tokens for an enabled catalog before skill load, excluding
  dynamic context and provider caching. Parsed the pilot skill separately.
  Matched all 39 operation names in the service, daemon and protocol.
  New local Markdown links pass. The broader link scan also found the
  pre-existing missing TEMP_BACKEND_AGENT_STREAM_RESPONSE.md in bud.spec.md.

The staged Google routes and transport require injected test dependencies.
There is no live MCP rollout, automatic turn wake-up, background account
sync or historical purge. Reconcile existing retention, approved OAuth,
Google challenges, mobile and Linux before enabling real accounts. For
rollback disable research and coordinate service, worker and daemon
versions together. Preserve tables and deny new staged work. Keep all
completed or uncertain receipts. Never replay a pending pipeline.
