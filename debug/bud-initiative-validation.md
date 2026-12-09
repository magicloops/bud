# Debug: Bud initiative validation

## Environment
Local macOS/Node 22, current-main-based iMessage and threshold prerequisites. Isolated PostgreSQL databases and synthetic Google/model/Sendblue transports unless explicitly noted. No production deployment.

## Initial observations
- `pnpm build` in `web/` passes with the existing bundle-size warning.
- `DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_root_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test src/initiative/conversation-source.test.ts` passes the real PostgreSQL collector isolation/baseline/replay checks.
- `pnpm exec tsx --tsconfig tsconfig.app.json --test src/features/connected-apps/initiative-fields.test.tsx src/components/automation-proposal-summary.test.tsx` initially passes the six new controls tests but fails the existing summary module import: `TypeError: Cannot read properties of undefined (reading 'VITE_API_BASE_URL')` from `lib/transport.ts:3`. The new pure summary shares a module with interactive inventory loading, unintentionally importing browser configuration into server-rendered review tests.

## Proposed correction
Keep the pure immutable review summary in its own transport-free module. The interactive fields continue using authenticated inventories and their existing mount/abort tests. Rerun both suites and the web build.

## Validation
Final integration results are appended after all components are connected.

### Source worker and review UI
- Pure summary extraction corrected the browser-transport import; all 14 focused mounted/review tests pass.
- `DOTENV_CONFIG_PATH=/dev/null DEFAULT_MODEL=gpt-5.6-luna pnpm --dir service exec node --import tsx --test src/initiative/worker.test.ts` initially passed 7/8. The stop-during-claim fixture released the original constant instead of the cloned lease required by its own reference assertion (`ERR_ASSERTION: Values have same structure but are not reference-equal`). Correct the fixture to release the actual lease; behavior reached the expected stopped failure path without collection or cursor commit.
- Initial service build while parallel components were incomplete reported repository `flatMap` union inference, automation model test target-union narrowing and empty-scope `includes` inference errors. The owning implementation agent corrects those types before final validation.
- Worker runtime tests now pass 8/8. Type checking subsequently caught the fake Google collector returning a generic `InitiativePage` cursor instead of the provider-specific cursor type; use a correctly typed Google fixture. Production signatures remain strict.
- Full web validation: build passes; all 328 unit and 246 render tests pass (0 skipped). Existing Vite bundle-size warning remains.

### Conversation completion ordering
Review found a genuine late-commit gap in a moving `updated_at` keyset: transaction A can timestamp a completed turn, transaction B completes later and is collected first, then A commits behind the advanced cursor. Reproduction uses a held PostgreSQL transaction around A's completion. Keep the activation baseline fixed and select completed turns without a durable source-generation item receipt. Atomic repository page persistence supplies that receipt; an uncommitted completion becomes visible on the next page regardless of timestamp ordering. A full page reports more work for prompt continuation. This uses the existing evidence table and adds no queue or compatibility path.
- Focused web lint found two pre-existing `react-refresh/only-export-components` errors in `automation-proposal-summary.tsx` for the existing exported review helpers, plus one new `initialDraft` dependency warning. The new warning is fixed with a stable callback and explicit effect dependency. Existing helper-export lint debt is not refactored as part of initiative.
- The held-transaction fixture initially used `queued`; the actual invocation status is `pending`. Type checking caught the invalid test setup. Corrected the fixture before accepting the regression result.

### Full backend regression isolation
`DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_root_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm test` completed 1355 tests: 1339 passed, 15 failed, one optional WSS certificate test skipped. One stale trigger-enum assertion omitted the new initiative variant and is updated. The remaining failures show shared-database test-file interference: independent global messaging workers drained each other's pending fixtures (extra welcome texts or missing expected sends), and contact fixture teardown deadlocked. Re-run the complete suite with Node `--test-concurrency=1` on a fresh isolated migrated database; retain explicit multiworker concurrency inside the relevant tests. Do not change production worker routing to accommodate test collisions.
- Follow-up conversation regression passes against real PostgreSQL, including a completion deliberately committed after a later completion was collected. Service TypeScript/build passes after correcting the fixture status. All 328 web unit and 246 render tests remain green after UI copy/dependency corrections; touched web controls lint clean. Source collector/worker/judge pure tests pass.

## Final result
- Fresh database `bud_initiative_regression_test_20261209_01`, cloned from the unchanged iMessage baseline, migrated with `DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_regression_test_20261209_01 pnpm --dir service db:migrate`: successful.
- Full service command from `service/`: `DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_regression_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 $(rg --files src -g '*.test.ts')`: **1366 passed, 0 failed, 1 skipped** (1367 tests). Includes final Calendar ACL-loss retirement/recovery tests. The optional dedicated WSS test requires the absent local certificate pair; no trust-store changes were made.
- Service and web builds pass. Web unit **328/328** and render **246/246** pass. New/changed controls lint clean; service focused lint has no errors, with existing public-return-type warnings. Two existing Fast Refresh helper-export errors remain in the already-shared automation review module as recorded above.
- Independent notification/messaging suite **134/134** passes; source collectors **25/25** pass; repository **6/6** passes. [Eight live synthetic model cases](bud-initiative-judge-evaluation.md) pass including recipient-text attribution after correction. These are real model calls with fabricated inputs, not live Google reads or phone delivery.
- The committed migration independently matches the reviewed pushed schema: [schema verification](bud-initiative-persistence.md). No production deployment, live proactive texts, or user-database test fixtures.

## Product limits
Calendar controls select each account's primary calendar; collection covers the previous day through the next 30 days with silent horizon renewal. Conversation context is bounded to recent owner-visible excerpts, not a new shared-memory subsystem. Existing per-owner/rule daily work budgets apply (maximum100 opportunity checks/day, shared owner budget). Scheduled phone reminders retain the existing target-thread queue, so an unresolved human approval in that selected chat can delay that reminder; initiative evaluations use a separate internal chat. A sent provider request cannot be recalled by pausing afterward.
