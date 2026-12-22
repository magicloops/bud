# Phase 9 · Catalog, recovery and comparison evidence

[Plan](../plan/skills-and-cli/phase-9-minimal-agent.md) · Baseline `adcff0bdb6b69cca6eb771473c9f353adb467722`.
On macOS arm64 use local PostgreSQL 17 through 0104, synthetic owners
and CLI v13. Start each comparison from the same empty Bud, one online
default unless specified. Use the nine [requests and success criteria](../plan/skills-and-cli/phase-9c-validation.md#starting-tasks)
in order plus “Explain why the sky looks blue in one sentence.” as the
no-tool control. Start a fresh thread per task. For history cases use a
fixed synthetic transcript. Keep Google off except for the eligibility
matrix. Run the deterministic fixtures once per build. For provider
comparisons use identical model and reasoning settings on the two builds,
one fresh and one repeated attempt per case, recording missing usage separately.

## Initial observations

The base prompt names `multi_tool_use.parallel` and dotted terminal tools
absent from the live schema. The idle tool resolver assumes human Google
eligibility even for inspection of delegated or automated work. Compare
the actual turn selection with the inspector and budget for the same origin.

Disconnect the default machine with another grant still online. The web
composer reports all terminals unavailable. The terminal presence helper
also sets terminal eligibility solely from the default. The model selector
can fall back to a different model when a saved local choice is missing.
The mobile decoder needs checking against current machine fields. Use
current authorized state, explicit model choice and grant-aware recovery.

## Build checks

Initial `pnpm --dir service build` after separating historical directives
found stale test doubles and an incomplete synthetic override.

```text
src/agent/invocation-executor.test.ts(91,64): error TS2322: Type '"contacts_search"' is not assignable to type '"terminal.send" | "terminal.wait" | "terminal.observe" | "ask_user_questions" | GoogleToolName | "skill_load" | "terminal.open" | "terminal.close" | "terminal.list"'.
src/agent/invocation-executor.test.ts(179,64): error TS2322: Type '"contacts_search"' is not assignable to type '"terminal.send" | "terminal.wait" | "terminal.observe" | "ask_user_questions" | GoogleToolName | "skill_load" | "terminal.open" | "terminal.close" | "terminal.list"'.
src/agent/invocation-worker.test.ts(79,30): error TS2345: Argument of type '{ readonly type: "tool_call"; readonly tool: "contacts_search"; readonly callId: "call"; readonly args: {}; }' is not assignable to parameter of type 'AgentToolCallDirective'.
  Type '{ readonly type: "tool_call"; readonly tool: "contacts_search"; readonly callId: "call"; readonly args: {}; }' is not assignable to type '{ type: "tool_call"; tool: "skill_load"; args: Record<string, unknown>; callId: string; }'.
    Types of property 'tool' are incompatible.
      Type '"contacts_search"' is not assignable to type '"skill_load"'.
src/agent/invocation-worker.test.ts(81,29): error TS2345: Argument of type '{ readonly type: "tool_call"; readonly tool: "contacts_search"; readonly callId: "call"; readonly args: {}; }' is not assignable to parameter of type 'AgentToolCallDirective'.
  Type '{ readonly type: "tool_call"; readonly tool: "contacts_search"; readonly callId: "call"; readonly args: {}; }' is not assignable to type '{ type: "tool_call"; tool: "skill_load"; args: Record<string, unknown>; callId: string; }'.
    Types of property 'tool' are incompatible.
      Type '"contacts_search"' is not assignable to type '"skill_load"'.
src/agent/invocation-worker.test.ts(107,43): error TS2345: Argument of type '{ readonly type: "tool_call"; readonly tool: "contacts_search"; readonly callId: "call"; readonly args: {}; }' is not assignable to parameter of type 'AgentToolCallDirective'.
  Type '{ readonly type: "tool_call"; readonly tool: "contacts_search"; readonly callId: "call"; readonly args: {}; }' is not assignable to type '{ type: "tool_call"; tool: "skill_load"; args: Record<string, unknown>; callId: string; }'.
    Types of property 'tool' are incompatible.
      Type '"contacts_search"' is not assignable to type '"skill_load"'.
src/scripts/measure-agent-context.ts(35,48): error TS2322: Type '{ name: string; description: string; }' is not assignable to type 'ParsedSkill'.
  Property 'body' is missing in type '{ name: string; description: string; }' but required in type '{ body: string; requires?: string[] | undefined; cli?: string[] | undefined; compatibility?: string | undefined; }'.
 ELIFECYCLE  Command failed with exit code 2.
```

Use a live skill load to test the execution guards. Supply a body for
the parsed skill fixture. Keep the explicit offline last-seen check.

The iOS simulator command from `../bud-mobile` below found that the
profile client also uses the Bud inventory DTO.

```text
xcodebuild test -scheme Bud -destination 'platform=iOS Simulator,id=64353B01-241A-4E4A-9E7C-72A13BA20B95' -only-testing:BudTests/NetworkChatDTOsTests -only-testing:BudTests/ChatStoreTests -only-testing:BudTests/TerminalStreamReducerTests -only-testing:BudTests/ChatAssistantActivityPolicyTests -parallel-testing-enabled NO
/Users/adam/bud-mobile/BudApp/Profile/ProfileService.swift:58:25: error: value of optional type 'String?' must be unwrapped to a value of type 'String'
```

Decode the optional display name once and expose the required label
using the Bud name when absent. Both consumers use the same result.

On rerun the same simulator command found the old fallback expectation.

```text
/Users/adam/bud-mobile/BudTests/ChatStoreTests.swift:2653: error: -[BudTests.ChatStoreTests testLocalModelUnavailableReloadsScopedCatalogAndShowsBackendMessage] : XCTAssertEqual failed: ("Optional("ds4-flash")") is not equal to ("Optional("gpt-5.4")")
```

Assert the retained local selection, recovery action and original draft identity.

The same command during the new-chat label change reported
`/Users/adam/bud-mobile/BudApp/Chat/UI/NewChatSheetView.swift:356:30: error: cannot find 'localDefaultUnavailable' in scope`.
The picker owns only the selected ID. Use the shared classifier there.

### Real browser fixture

With a fresh disposable DB and local mkcert CA, from the repo root:

```sh
export SMOKE_CLI_BROWSER=1 BUD_BROWSER_HEADED=0 BUD_BROWSER_EXECUTABLE="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" BUD_BROWSER_HELPER="$PWD/bud/browser-helper/main.mjs" BUD_BROWSER_NODE="$(command -v node)"; export DATABASE_URL=postgresql://localhost:5432/bud_phase9_smoke_adcff0b; export SMOKE_CLI=1 SMOKE_SKILL=0 SMOKE_CONTENT=0 BUD_TEST_BINARY="$PWD/bud/target/debug/bud" BUD_STREAM_TEST_CA="$(mkcert -CAROOT)/rootCA.pem"; cd service; set -e; pnpm exec tsx src/scripts/smoke-ws-terminal.ts
```

```text
DrizzleQueryError: Failed query: delete from "auth"."user" where "auth"."user"."id" = $1
cause: error: update or delete on table "user" violates foreign key constraint "data_owner_state_created_by_user_id_user_id_fk" on table "data_owner_state"
cause: Error: Cannot use a pool after calling end on the pool
```

A diagnostic retry with NODE_OPTIONS=--unhandled-rejections=warn reproduced
the FK failure and subsequent late terminal writes. Remove the newly created
fixture owner's state first, then rerun under normal rejection handling.

In the extracted baseline service with the same DB, CA and binary variables:

```text
node --import tsx --test --test-concurrency=2 src/agent/{model-runner,agent-service,fork-context,web-view-cli,context-tool-catalog,browser-tools,terminal-cli}.test.ts
not ok 16 - REPL cells reach the next provider step and transcript without local page data
  error: |-
    worker exited

    true !== false
not ok 39 - terminal CLI authorization and recovery
not ok 43 - agent preview uses the granted machine, saved port history and observed listener state
  error: "ENOENT: no such file or directory, open '/private/tmp/bud9-adcff0b/service/drizzle/migrations/0091_terminal_cli.sql'"
```

The initial source archive omitted the browser helper and SQL migrations.
Restore both at the same revision and repeat.

The next run of the same tests reported
`ENOENT: no such file or directory, open '/private/tmp/bud9-adcff0b/proto/bud/v1/bud.proto'`.
Include the pinned wire schema for carrier tests too.

## Comparison results

**Hold rollout pending live and platform validation.** The connected fixture
saves 5,701 estimated tokens (57.9%) before the user's message. The
configured Google tools, skill catalog and terminal schemas have the same
cost in both versions. These figures do not predict total provider spend.

Compare `adcff0b` (prompt `sha256:a63435d77ba1829d`) with the Phase 9
working tree (`sha256:a2ea44430bcbd00e`). Use Node 22.23.5 and the same
dependencies. For a repeatable local comparison, extract the baseline's
`service`, `proto` and `bud/browser-helper` into a fresh directory, install
the locked dependencies and copy the candidate's
[measurement script](../service/src/scripts/measure-agent-context.ts) into
its `service/src/scripts`. In each tree run
`pnpm --dir service exec node --import tsx src/scripts/measure-agent-context.ts`.
Use the same script on both builds. The output includes ordered names and
task text. Use a separate, migrated local database for integration tests.

### Static estimates

Base prompt 7,075 → 1,374. Catalog 530 on both builds. Totals include both,
runtime instructions and schemas, excluding history and the user request.

| Granted machines | Runtime before → after | Schemas | Total before → after | With Google before → after |
| --- | ---: | ---: | ---: | ---: |
| Default online | 0 → 0 | 2,234 | 9,839 → 4,138 | 10,541 → 4,840 |
| Only secondary online | 119 → 134 | 2,234 | 9,958 → 4,272 | 10,660 → 4,974 |
| All offline | 151 → 102 | 938 | 8,694 → 2,944 | 9,396 → 3,646 |
| No grants | 143 → 59 | 938 | 8,686 → 2,901 | 9,388 → 3,603 |

Both versions order the available schemas as `terminal_send`,
`terminal_observe`, `terminal_wait`, `terminal_open`, `terminal_close`,
`terminal_list`, `ask_user_questions`, `skill_load`. Remove the first six
when all grants are offline or absent. A configured human invocation inserts
`google_search_tools` then `google_call` immediately before `skill_load`
(+702). The extra 15 runtime tokens in the secondary case distinguish
independent terminal work from tasks tied to the default machine.

The synthetic browser override changes the catalog to 492. A changed fork
with that override and short standing instructions costs 555. The 100
fixture history messages add 1,300 and the stand-in summary adds 12.
These are component estimates. Separate fork and compaction tests verify
revision and retry behavior. First skill body estimates are 1,155 for
web-view, 1,644 for browser, 1,140 for health, 350 for research, 1,216 for
content, 804 for delegation and 1,099 for automations. Tool envelopes,
command output and later steps would also count.

### Paired initial requests

One synthetic human request per build and case, Google disabled, no prior
history, OpenAI adapter with `gpt-6-astra`, medium reasoning, SDK transport
replaced locally. Recovery uses one disconnected grant. Other cases use
one online grant. All 20 requests preserved the input and ordered tools.
Bytes measure serialized adapter parameters before SDK transport.

| [Case](../plan/skills-and-cli/phase-9c-validation.md#starting-tasks) | Estimated input before → after | Bytes before → after | Independent local evidence |
| --- | ---: | ---: | --- |
| Tests | 9,858 → 4,157 | 40,945 → 17,704 | Terminal exit, foreground and wait tests |
| Existing dashboard | 9,864 → 4,163 | 40,967 → 17,726 | Real loopback server, reuse, presentation tests |
| Replacement server | 9,856 → 4,155 | 40,935 → 17,694 | Saved port history and listener tests |
| Sign in | 9,858 → 4,157 | 40,942 → 17,701 | Real Chrome handoff persisted, continuation tests |
| Sleep | 9,858 → 4,157 | 40,944 → 17,703 | Synthetic nights, grant checks and revocation |
| Public release notes | 9,861 → 4,160 | 40,954 → 17,713 | Controlled retrieval, reference scoping and cancellation |
| Publish and delegate | 9,865 → 4,164 | 40,971 → 17,730 | Revision conflicts, fork head and pinned secondary script |
| Weekly check | 9,854 → 4,153 | 40,929 → 17,688 | Approval, thread policy, delay and cancellation tests |
| Recovery | 8,715 → 2,965 | 36,220 → 12,784 | Lost holder, offline close, model selection and draft tests |
| Ordinary conversation | 9,859 → 4,158 | 40,948 → 17,707 | No-tool response fixture |

None of the local checks measures which action a live model chooses.
Completion, unnecessary loads, unsupported calls, corrections, step counts,
first action, user wait, elapsed time, provider usage, cache hits and cost
are **unmeasured**. For the live comparison use the same model and effort,
two attempts per build and task, and the scoring criteria in 9c. Record
authorization violations, silent retargeting, duplicates or false success
as blockers regardless of aggregate results.

## Validation and rollout

- The seven selected agent test files above passed 65/65 on the restored
  baseline and 68/68 on the candidate. The additional tests cover catalog
  eligibility, safety instructions and grant loss during compaction.
- Candidate service build and full suite passed 1,222/1,222 including
  database tests. The reservation query returned no model for another owner.
  A new disposable PostgreSQL 17 database ran migrations through 0104.
  Existing fixture tests include populated state. Production-like upgrade
  from an older populated installation remains open.
- Web build passed with the Vite large-chunk warning. Unit tests passed
  335/335 and render tests 240/240. iOS Simulator passed 147/147 targeted
  tests on iPhone 17 Pro after the expectation update. The companion
  changes are in `bud-mobile`, plan `bud-offline-mode/phase-6-machine-recovery.md`.
- On macOS arm64 the real CLI v13, independent gateway and worker, local
  PTYs and a second machine fixture passed content publication and pinned
  skill execution over WebSocket, gRPC data and gRPC control fallback.
  The WebSocket offline-close run restarted the daemon. After the fixture
  cleanup fix all three transports also passed the real headless Chrome
  smoke including attachment isolation, partial results and a pending handoff.
  Checked `bud status`, `bud start`, `bud doctor` and platform service help.
  Version rejection has codec and capability tests.
- Carry forward the [family checklist](../plan/skills-and-cli/validation-checklist.md).
  Remaining checks include live tasks and a nested coding agent, Linux,
  physical iOS and interactive web flows, real reconnect during approval,
  human browser return, unsupported installed builds, platform upgrades
  and rollback with pending approval or uncertain work. Google MCP remains
  synthetic under 7b/7c. No deployment, provider calls or real account access.
- No new migration, protocol version or daemon operation. Keep CLI v13 with
  its matching daemon. Deploy service and worker together with the prompt
  and skills, then rebuild web and iOS. On rollback stop admission, reconcile
  pending receipts and restore matching builds. Preserve drafts, history,
  mirrors and pending decisions. Never replay an uncertain effect blindly.

### Reconnected local models

Code review of the iOS fixture found it supplied `source.bud_id`. The
service supplies `source.machine_id`. Reproduce with a scoped catalog
including a connected local model. Comparing a missing source Bud ID
with the current scope hides even an available model. Keep machine identity
separate, stamp the catalog request's Bud scope and reject other scopes.
