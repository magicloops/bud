# Debug: explicit notification preference persistence

## Environment
- macOS local checkout, Node/tsx and PostgreSQL at 127.0.0.1; synthetic model providers and isolated test owners only.
- Isolated DB `bud_initiative_preferences_test_20261209_01`, cloned from main+0086 baseline, then exact generated migrations 0087 and 0088 applied transactionally.
- No live texts or third-party account reads in these tests.

## Design and reproduction
- Existing owner state gains one bounded JSON preference object, with version and learning switch. Each of at most 20 entries keeps a direct human quote and source message/thread/invocation attribution.
- Learning runs only for successful human turns while the original invocation lease is held, and only with a currently enabled notification rule authorizing the verified phone conversation or conversation history. It ignores old history, delegated/automated/hidden/deleted/foreign inputs, and quoted third-party requests.
- A strict tool-free classifier has an eight-second deadline. Preference persistence rechecks live sources, rule authority, lease and settings version. A durable input-message receipt survives reset/forget so replay cannot recreate forgotten entries.
- Existing standing instructions and Google importance/recipient/source authority win over preference text.

## Schema validation
`DOTENV_CONFIG_PATH=/dev/null pnpm db:generate --name notification_preferences` generated `0088_notification_preferences.sql`: only one additive JSONB column with an empty/default-on-learning state. Default-on does not authorize any rule or historical learning.

Exact generated SQL applied successfully in the isolated database. `DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_preferences_test_20261209_01 pnpm db:push` proposed unrelated historical unique/FK/primary-key recreation and a semantically equal JSONB default reformat. Its confirmation default was No; stdin was closed, so it could not apply. No pending column/table difference exists. No deployment.

## Validation
The initial focused preference, classifier, route, judgment and invocation-hook suites passed 50/50 with no skipped tests. A final concurrency regression showed why automatic learning must not use the same revision as manual controls: simultaneous human feedback should merge, while an edit/reset/disable still fences inference started earlier. An internal control revision now distinguishes those cases under the existing owner lock. Both updated real-DB suites pass 24/24, including the new simultaneous-learning case and queued-notification cancellation after feedback changes. `pnpm exec tsc --noEmit` passes.

The live synthetic extraction check then found a provider-contract failure: requesting JSON mode requires the word JSON in the input. The provider rejected every extraction with `Response input messages must contain the word 'json' in some form to use 'text.format' of type 'json_object'.` Those null outputs are not semantic evidence. The prompt now explicitly requests one JSON object, and its regression asserts that instruction.

Final focused command, from `service/`:

```sh
DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_preferences_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/initiative/preferences.test.ts src/initiative/preference-judge.test.ts src/initiative/preference-routes.test.ts src/initiative/executor.test.ts src/initiative/judge.test.ts src/agent/invocation-executor.test.ts
```

Result: **51/51 passed**, zero failures/skips. This includes the awaited human-only completion hook, current source/rule/lease checks, owner isolation, simultaneous learning, replay after reset, and dispatch cancellation when applied feedback changes. `pnpm exec tsc --noEmit` and `git diff --check` pass. The independent live `gpt-6-luna` extraction rerun passes **10/10**: explicit one-sentence and no-flight-notification preferences retain exact quotes; praise, ordinary task, silence, forwarded feedback, quoted injection, account connection, recipient change and importance-gate lowering all return null (714–1639 ms). These finite synthetic cases test actual provider semantics, not real-user delivery or complete prompt-injection resistance.

## Browser review

`pnpm exec eslint src/features/connected-apps/notification-preferences.tsx` (from `web/`) reported one `react-hooks/exhaustive-deps` warning at 25:54: the `generation.current` cleanup reference may change before cleanup. The cleanup already sets the visit inactive and aborts the pending write; read-effect cleanup independently aborts its request. Remove the redundant generation increment while preserving those guards.

Review also found that focus or cached-page restoration during a pending mutation clears the current inventory but leaves the old request generation valid. Its response can therefore render old feedback before the queued fresh read starts. Invalidate responses immediately on the browser event, defer the new read until the mutation settles, and test every committed render across that sequence.

`pnpm exec tsx --tsconfig tsconfig.app.json --test src/features/connected-apps/notification-preferences.test.tsx` reproduced the issue before the fix: 6 passed, 2 failed (both focus and pageshow during a write) with `AssertionError: no committed render may resurrect feedback from the invalidated write`. The regression records each React Profiler commit, rather than inspecting only the final settled state.

After the generation fix, the same command passes **8/8**. `pnpm exec eslint src/features/connected-apps/notification-preferences.tsx src/features/connected-apps/notification-preferences.test.tsx` exits 0 with no warnings. The independent automation UI review found that historical phone links use the exact authorized destination and suppress links when that destination is unavailable; they do not expose the hidden execution chat.

## Hidden prior notification review

The learner's optional previous-notification query checks owner, thread, role and initiative metadata, but omitted the `model_visible` predicate used by ordinary context and direct feedback reads. An assistant row with `initiative:true, model_visible:false` can therefore be sent to extraction to resolve an ambiguous reference. Current initiative creation marks rows visible; that does not replace the reader's visibility contract. Add the existing visibility predicate and a real PostgreSQL regression that chooses an older visible notification over a newer hidden one, then returns no previous context when every notification is hidden.

Before the predicate, the isolated `--test-name-pattern='learning reference context' src/initiative/preferences.test.ts` run failed with actual `Hidden notification must not reach the classifier` instead of expected `Visible notification`. After the one-predicate fix, the full `preferences.test.ts`, `preference-judge.test.ts` and `preference-routes.test.ts` set passes **15/15**, zero skipped, under the same isolated database/environment above. The regression also proves an all-hidden history supplies null context. Focused ESLint passes.
