# Phase 8c.3 · Content across conversations

[Plan](../plan/skills-and-cli/phase-8c3-agent-integration.md) · macOS arm64,
Node 22, local PostgreSQL 17 with two disposable databases migrated through
0104. Terminal probes run the debug daemon against a separate gateway
and worker. No production data.

## Implementation checks

The initial `SMOKE_CLI=1 SMOKE_CONTENT=1 SMOKE_SKILL=1 pnpm exec tsx src/scripts/smoke-ws-terminal.ts`
from `service/` failed while loading the simplified skill path helper.

```
Error [TransformError]: Transform failed with 1 error:
/Users/adam/bud/service/src/bud-content/machine-paths.ts:53:28: ERROR: Expected ";" but found "await"
```

Remove the duplicated call prefix at the hold insertion and rerun with
both carriers.

`pnpm --dir service build` and the initial database-backed focused run
from `service/` with
`pnpm exec node --import tsx --test src/agent/{bud-tools,context-tool-catalog,fork-context,conversation-loader,model-runner,terminal-cli}.test.ts src/bud-content/*.test.ts src/routes/bud-content.test.ts`
reported the following errors.

```
src/agent/terminal-cli.test.ts(1165,77): error TS2339: Property 'thread_id' does not exist on type '{}'.
src/agent/terminal-cli.test.ts(1166,35): error TS2339: Property 'thread_id' does not exist on type '{}'.
terminal-cli.test.ts:338:12
Expected values to be strictly equal:
+ actual - expected

+ undefined
- 'dXBkYXRlZA=='
terminal-cli.test.ts:1478:14
The expression evaluated to a falsy value:
  assert.ok(lease && lease.id === delivery.invocationId)
skill.test.ts
The input did not match the regular expression /Before doing work a skill covers, call skill_load/.
```

The transport response needs a typed thread ID. The fork test left
its child queued, so the subsequent automation test could claim that
work. Cancel the fixture child at teardown. Keep explicit load guidance
in the shorter prompt. The content subtest took 30.4 seconds during
the concurrent build and smoke runs. Check its response code separately
and repeat without changing the authorization deadlines.

## Results

The build and all 76 focused tests passed on rerun. The read failure
did not recur in either full run. Its cause remains unconfirmed. No
deadlines changed. With `BUD_DATA_DB_TEST=1`, the local database URL,
test daemon and stream CA configured, the final checks from `service/`
passed all 1,219 tests with none skipped.

```sh
pnpm build
pnpm exec node --import tsx --test --test-concurrency=4 $(find src -name '*.test.ts')
```

From `web/`, `pnpm exec tsx --tsconfig tsconfig.app.json --test src/components/bud-content-screen.test.tsx src/lib/bud-content.test.ts`
passed all 17 tests. The service replay test preserves calls, arguments
and results for both retired tools. The model runner ignores new requests
for them, and direct dispatch returns a refusal.

With `SMOKE_CLI=1 SMOKE_CONTENT=1 SMOKE_SKILL=1`, the real terminal
probes passed on WebSocket and gRPC with attached data and control
fallback. They ran the checkout and publication checks including a stale
parent, lost reply and retained draft. The holder ran `bud content edit`
for revisions A and B, then ran both pinned scripts. WebSocket also
loaded B on a second granted machine. The combined
`SMOKE_WS_TERMINAL_MODE=offline-close` run checked the final revision
after daemon restart, offline draft review and refusal to publish the
retained draft through another terminal. The expected restart revision
is recorded after the skill edits.

## Prompt measurements

Working tree based on `aceb35e`. The service estimators measured the
base prompt, canonical schemas and built-in skill catalog independently.
The fixture has one connected default machine, an owned durable human
turn, Google disabled and no Bud-specific content.

| Fixture | Live tools | Schema tokens | Base tokens | Catalog tokens | Sum |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before | 10 | 2,691 | 7,637 | 496 | 10,824 |
| After | 8 | 2,234 | 7,075 | 530 | 9,839 |

This saves an estimated 985 tokens before loading a skill. The offline
fixture exposes `skill_load` and `ask_user_questions`. Google tools remain
conditional.

[The fork test](../service/src/agent/fork-context.test.ts) isolates
Bud content without built-ins. Changing one instruction and adding a
skill increased this category from 72 to 125 estimated tokens. The parent
kept A, the fork kept B after C was published and new chats and nested
forks used C. The context inspector and runtime produced identical
messages before and after compaction.

A separate local check intercepted the OpenAI adapter's `responses.create`
with synthetic inputs including built-ins, one user message and a fork
note. An unchanged fork shared all three source input items online and
all four offline. With changed content, the first difference was the
Bud message, after one shared item online and two offline. The user
message still matched. No live provider was called. Natural-language
completion rates, billed cache use across providers, Linux and a rollback
with a pending publication remain [open](../plan/skills-and-cli/validation-checklist.md#agent-operations--phase-8).
