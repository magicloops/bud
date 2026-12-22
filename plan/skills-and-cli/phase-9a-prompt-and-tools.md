# Phase 9a · Prompt, tools and skill discovery

[Phase 9](phase-9-minimal-agent.md) · [Validation](validation-checklist.md#9a--prompt-and-tools)

**Implemented and locally verified** · [Evidence](../../debug/phase-9-validation.md#comparison-results)

Give the agent enough information to choose its next
action safely. Load detailed workflows only when they apply.

## Establish the baseline first

Pin the pre-change build and [9c cases](phase-9c-validation.md#comparison-baseline).
Save the resolved prompt version, ordered tool names and estimates by
component for each fixture. The [8c.3 reference](../../debug/phase-8c3-cli.md#prompt-measurements)
for an empty Bud with one online default and Google disabled is 7,075
base tokens, 2,234 schema tokens and 530 catalog tokens. The base prompt
is the largest remaining component.

## Review the instructions

Read the [base prompt](../../service/src/agent/default-system-prompt.md),
[tool definitions](../../service/src/agent/tool-definitions.ts), runtime
notes, built-in [skills](../../service/src/agent/skills/skills.spec.md)
and CLI help together. Assign each instruction a home.

| Surface | Keep here |
| --- | --- |
| Base prompt | General judgment, when to ask, protection of user work and secrets, when to load skills and rules needed before the first action. |
| Runtime instructions | Current machines and constraints, including the difference between an offline default and no online grants. Use the recovery wording from 9b. |
| Tool schemas | Actual names and inputs, default terminal selection, command versus foreground input, completion and wait semantics. |
| Skill catalog | Short descriptions that distinguish similar jobs. Preserve Bud overrides and explicit loads by name after publication. |
| Loaded skills and CLI help | Domain examples, command syntax, prerequisites, testing, review, receipts and recovery steps. |

- Remove unsupported examples such as `multi_tool_use.parallel` and
  replace dotted terminal names with the live schema names. Consolidate
  repeated terminal result explanations, formatting and question rules.
  Check coding-specific advice against ordinary non-coding tasks.
- Keep the pre-bind port check and guest-link warning visible before a
  server starts. Keep background browser testing separate from user
  handoff and respect private or paused sessions. Preserve personal-data
  consent, automation restrictions, safe publication and uncertain outcomes.
- Keep skill instructions available offline. Require a ready pinned root
  for scripts in the selected terminal. Preserve the thread's catalog
  revision until compaction and explicit loads of newly published skills.

## Trace one request through the service

Compare the [catalog resolver](../../service/src/agent/tool-definitions.ts)
and [agent service](../../service/src/agent/agent-service.ts) with the
actual provider request, [context inspector](../../service/src/routes/threads/model-context.ts),
budget, compaction and retry paths. Use the same environment, invocation
origin and revision for each comparison. An idle estimate can differ
from a running request when eligibility changes. Explain that difference.

Test human, delegated and automation turns with an online default, only
a secondary online, all offline and no grant. Include a missing durable
invocation. Expect the [Phase 9 catalog](phase-9-minimal-agent.md#final-catalog)
for eligible turns and check the conditional Google pair separately.
Verify provider-specific schema conversion preserves the allowed calls.

Remove unused live routing and obsolete repair hints. Keep historical
calls, results, images, citations and outstanding continuations readable
under existing retention rules. Replay must never authorize a new call.

## Acceptance and handoff

- Extend [catalog tests](../../service/src/agent/context-tool-catalog.test.ts)
  and provider fixtures to catch unsupported names, duplicate schemas,
  retired dispatch and drift between the inspector and sent context.
- Compare estimates before and after on identical fixtures. Include a
  custom skill override, a changed fork, long history and a compacted
  thread. Record the first loaded skill's cost separately. Check a basic
  shell task still works without an unnecessary skill load.
- Update the [agent spec](../../service/src/agent/agent.spec.md), affected
  skill and provider specs, [root](../../bud.spec.md) and [operating guidance](../../AGENTS.md).
  Ship prompt and skill assets together with the service. Hand the fixture
  matrix to [9b](phase-9b-machine-recovery.md) and measurements to 9c.
