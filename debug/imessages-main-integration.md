# Debug: Integrate two-way iMessage with current main

## Environment
- User requested latest main and a PR from `prashanth/imessages`, with commit `feat: add two-way imessage conversation via Sendblue`.
- Main is `d846e2b`, including the Bud/Machine architecture and migrations through 0085.
- The working iMessage implementation was based on `c42ba7f` and had not been published.

## Observed
- `git fetch origin main` failed with `Permission denied (publickey)` because the remote uses SSH. The existing signed-in GitHub CLI HTTPS credential fetched main successfully without changing credentials or remote settings.
- Main replaces device-shaped Buds with agent Buds and granted Machines, adds forked context and delegated invocations, and already uses migration number 0073.
- Replaying the preserved iMessage changes onto main produced conflicts in agent composition, server initialization, the auth checklist, and migration metadata. The old generated 0073 snapshot cannot replace main's historical snapshot.

## Approach
- Preserve the old branch tip in `codex/imessages-before-main-20261208` and all uncommitted work in a named stash. A detached runtime copy preserves the exact pre-update source and private ignored configuration for continued localhost testing.
- Base the unpublished iMessage work on current main, keeping the separate importance feature out of this PR.
- Reconcile agent hooks with the machine-aware and delegated-thread code, retain explicit human-only phone authority, and honor hidden transcript notices across fork context.
- Use canonical thread creation and granted default-machine presence. Allow cloud-only Buds and refuse deleted/foreign Bud recovery.
- Preserve main's migration history and generate a new messaging migration. Validate on a fresh isolated PostgreSQL database, never the live test database.

## Validation
Main integration builds and regression checks are complete. Earlier live tests and test counts are recorded separately and are not evidence for the updated architecture.

The first web install command used an incorrect relative log path and failed
before running pnpm; the corrected package-local command reached pnpm. It then
reported `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY` because main pins a different
pnpm version than the pre-update checkout. Re-running the same frozen install
with `CI=true` allows pnpm to rebuild only that package's generated dependencies.
The preserved live checkout has its own dependencies and is unaffected.

## Database validation

- Regenerated `0086_two_way_imessage.sql` with `pnpm db:generate --name two_way_imessage`; it adds only the two messaging tables. Main journal entries 0–85 and all historical snapshots are unchanged.
- Applied main migrations 0–85 to a fresh isolated baseline, cloned it, and ran `pnpm db:push` against the test clone. Independently applied 0086 to the baseline with `pnpm db:migrate`.
- Both paths have 96 application/auth tables, 21 custom triggers, and no application rows. All 34 messaging columns, 14 constraints and 10 indexes match, as do the trigger definitions. The migration metadata test passes.
- A second schema push proposed existing non-messaging metadata churn for unrelated unique keys/foreign keys/defaults, with zero messaging changes; that repeat was aborted without applying anything.
- The live test database and its Google/Sendblue credentials were not changed.

## Web validation

- Frozen dependency install with `CI=true` passes on main's pinned pnpm 10.34.9.
- `pnpm build` passes with the existing bundle-size warning.
- `pnpm exec tsx --tsconfig tsconfig.app.json --test src/features/connected-apps/imessage-settings.test.tsx src/features/connected-apps/google-connect-card.test.tsx` passes all 50 tests.
- Full web regression commands `pnpm test` and `pnpm test:render` pass 328 unit tests and 240 render tests respectively, with no skips. The first unit invocation had an incorrect relative log destination and failed before running the command; the corrected package-relative path passed.

The first post-main messaging suite passed 99/100 tests; its real-agent
conversation fixture lacked main's new runtime `clearToolWriting()` method and
failed with `AGENT_FAILED` before calling the fake model. The fixture now supplies
that method. A separate render invocation using plain `node --import tsx` lacked
`tsconfig.app.json` and failed with `React is not defined`; the package's explicit
tsx/tsconfig command above passes. These were fixture/command adaptations, not
changes to production runtime behavior.

### Agent integration checks

The focused command (run from `service/`) passed **28/28** with no skips:

```sh
DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_followup_test_20261209_01 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test src/agent/invocation-executor.test.ts src/agent/conversation-loader.test.ts src/agent/failure-message.test.ts
```

It includes human-only iMessage authority for `agent` delegation/forks, incoming
connection revocation, and hidden notice filtering across inherited and own fork
segments without breaking explicit iMessage tool/result pairing.

The broader command initially passed 31/35 against the **old-schema** scratch DB:

```sh
DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_followup_test_20261209_01 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test src/agent/model-runner.test.ts src/agent/transcript-writer.test.ts src/agent/agent-service.test.ts src/agent/bud-tools.test.ts src/agent/environment.test.ts
```

`agent-service.test.ts` has real checkpoint/ledger reads despite its mocked agent
and provider. The first failure was `automatic compaction skip stores the active
budget decision used by the trigger`: `Failed query: select ... "bud_commit" ...
from "agent_context_checkpoint" ...`, at `context-checkpoint-repository.ts:79`.
The other three failures (`final no-tool response records exactly one LLM call`,
`OpenAI tool-loop replay marks pre-tool assistant text as commentary`, and the
`thread_wait` step regression) were masked by incomplete runtime fixtures:
`TypeError: this.runtime.setLastError is not a function` at `agent-service.ts:1323`.
The old test DB predates main's Bud/Machine schema; rerun against the new schema
before treating these as code regressions. All model-runner, transcript-writer,
Bud-tools and environment cases passed. No live DB or provider was used.

### Full service regression environment

The first full serial run against the migrated isolated database completed with
1,247 passing tests, two failures and one optional TLS-streaming skip. Its command
forced `DEFAULT_MODEL=gpt-6-luna`, but two unchanged main fixtures explicitly
expect `gpt-5.6-luna` as their service default. The failures were
`submitQuestionResponse falls back to a self-contained user message without a live waiter`
and `GET /api/threads includes unread-attention fields in the serialized response`;
their actual-versus-expected differences were only that model identifier.
The complete suite is rerun with `DEFAULT_MODEL=gpt-5.6-luna`, matching those fixtures.
The optional WSS test requires local `.certs/bud-local.pem`, its key and
`BUD_STREAM_TEST_CA`; this checkout has no local certificate pair.

The corrected-environment full run covered 1,253 tests: 1,251 passed, one optional
TLS test skipped, and the newly added shared-line fixture failed because it had
not started its admitted invocation before reading model context. That fixture
now uses the real invocation worker; its focused rerun passes. Final complete
messaging suite: **103/103 passed**, with no skips. The corrected unchanged
question-response suite also passes. No unresolved regression failure remains.
See [shared-line validation](imessage-shared-line-routing.md).

Service and web builds pass. Targeted service lint reports no errors and 27
nonblocking missing-return-type warnings; targeted web lint has no findings.
Schema migration/push equivalence and ownership checks remain as recorded above.
