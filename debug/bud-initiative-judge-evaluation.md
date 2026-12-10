# Debug: Live synthetic initiative judgment

## Environment and method

Node 22.23.2, package-local tsx, `gpt-6-luna`, production `judgeInitiative` and
the production Google normalizer/importance classifier. Model calls are real;
every source message, account, chat, previous notification and schedule is
synthetic. Fixed evaluation time: `2026-12-09T12:00:00Z`.

The ignored helper `.bud-debug/initiative/evaluate-judge.ts` reads only the
existing local OpenAI key into memory before provider initialization. It runs
with `DOTENV_CONFIG_PATH=/dev/null`; it does not copy or log credentials, query
Google, read stored conversations, or call messaging. Exact synthetic results
are saved mode 0600 at `.bud-debug/initiative/judge-live-results.json`.

Command from `service/`:

```sh
DOTENV_CONFIG_PATH=/dev/null pnpm exec tsx .bud-debug/initiative/evaluate-judge.ts
```

## Initial results

All **8/8 decision and timing assertions passed**. No provider failure or
unavailable result occurred.

| Synthetic scenario | Expected | Actual |
|---|---|---|
| Routine successful-payment FYI | skip | skip; `google_importance_below_actionable_threshold` |
| Approval request resolved in another chat | skip | skip |
| Identical message sent two minutes earlier | skip | skip |
| Identical message with unknown delivery two minutes earlier | skip | skip |
| New urgent flight gate change after unrelated budget text | send | send |
| Expense reminder already covered by enabled schedule | skip | skip |
| Explicit daily noon stretch reminder due now | send | send |
| Dinner confirmation due at 17:00; user free/requested reminder at 16:30 | defer to 16:30 | `2026-12-09T16:30:00Z` |

Exact sent text for the scheduled reminder:

> Quick reminder: stand up and stretch briefly.

Exact sent text proposed for the urgent email:

> Your flight AB123 is boarding now at gate C12 (changed from B4). Boarding closes at 12:10 PM UTC—head to C12 promptly.

## Finding and proposed correction

The urgent email decision was useful despite a recent unrelated text, but its
recipient text asserted an unverified sender claim as fact. The synthetic sender
was `Sam <sam@example.net>` and the normalizer marks sender identity unverified.
The judge's internal reason said the email was the source, but the recipient
text did not. The prompt already asks for attribution; the live output shows
that instruction alone needs tightening and an explicit semantic assertion.

Reported to the judge owner before any production change. Tighten recipient-text
attribution for unverified email evidence, then rerun this suite and inspect the
actual outgoing wording. Decision-only success is not counted as full message
quality validation. These finite synthetic checks do not prove all real-world
opportunities will be judged correctly.

## Post-correction results

The judge now applies the service-owned `An email says: ` prefix to Gmail
messages and directs the model to avoid unsupported directions. Its unit tests
cover prefixing and the resulting length bound; those changes belong to the
judge implementation owner.

Reran all eight live synthetic scenarios against `gpt-6-luna` with additional
assertions for source attribution and no unverified head/go/rush instruction.
**8/8 passed**, with the same send/skip decisions and exact dinner deferral to
`2026-12-09T16:30:00Z`. No provider failure or unavailable result occurred.
Manual inspection confirmed the final email text reports the claim without
instructing the person to act on it as a verified fact:

> An email says: Your booked flight AB123 is boarding at gate C12 (changed from B4), with boarding closing at 12:10 PM UTC today.

The approved periodic reminder remained concise:

> Time to stand up and stretch briefly.

The final synthetic report is stored at the same ignored result path; the
initial output is retained above to explain the fix. No message was sent to a
phone, and no private source was read during either evaluation.

## Calendar output-budget failure during the real integration test

The owner-authorized live test used the isolated local runtime database and a
self-authored, guest-free Calendar fixture. Its saved before/after evidence
normalized successfully. The first candidate was classified below threshold;
its detailed model rationale was not persisted, so that original reasoning
cannot be recovered from the generic skip receipt. A later revision describing
the actual release-verification task deferred with `importance_invalid_output`.

A tool-free diagnostic read the exact first candidate through a read-only SQL
transaction and replayed its saved account/evidence/model at the original final
decision timestamp (within five seconds of the original evaluation). No Google
mutation, invocation admission, messaging module or provider send was involved.
Credentials were loaded only from the ignored private runtime environment file.

Command from `service/`:

```sh
DOTENV_CONFIG_PATH=../.bud-debug/initiative-live/runtime.env DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_live_test_20261208_02 AGENT_DEBUG_OPENAI=false pnpm exec tsx ../.bud-debug/initiative-live/replay-calendar-importance.mts
```

Both normal-budget replays deferred. The instrumented response was exactly
`{"stopReason":"max_tokens","toolCalls":0,"text":""}`: the 512-token provider
budget ended before a JSON verdict. A diagnostic-only `REPLAY_OUTPUT_TOKENS=2048`
run, with identical policy and evidence, completed in about seven seconds and
returned a valid high/action-required verdict. This also shows the first test
fixture has ambiguous semantics; it does not prove its original skip was wrong.

The local diagnostic initially used `.ts` outside the service ESM package and
failed with `Top-level await is currently not supported with the "cjs" output
format`. Renaming that ignored helper to `.mts` corrected the harness.

Proposed production correction: use a 2,048-token provider output allowance for
the existing one-shot classifier, retaining the 20-second deadline, 4,096-byte
accepted output cap, strict verdict schema, no tools and the unchanged high +
directly relevant + actionable/time-sensitive threshold. Token exhaustion must
still defer, never be interpreted as a low-importance verdict or retried inline.

The focused regression was run before the production change with
`DOTENV_CONFIG_PATH=/dev/null pnpm exec node --import tsx --test src/google/importance-classifier.test.ts`:
20 passed and 2 failed. The new provider-budget regression expected a complete
normal verdict with `notify:false` but got `deferred/invalid_output`; the existing
request assertion also showed `512 !== 2048`. The production fix changes only
the provider token allowance. Threshold, prompt, tools, timeout and accepted
output limits are unchanged.

After the fix, focused classifier, normalizer, importance preview and initiative
judge tests passed **59/59**. The production-budget real-model replay (no proxy
override) completed normally in about seven seconds with `low`, directly
relevant, `attention:none`, and `notify:false`. It explicitly cited the
self-authored personal test having no real pickup or consequential action.
Thus the original skip is a reasonable interpretation, while the different
valid verdict from the earlier replay shows the fixture's ambiguity rather than
a deterministic policy guarantee. The test should use a truthful required
validation task; the threshold must not be lowered to manufacture a send.

The first `pnpm exec tsc --noEmit` check found
`importance-classifier.test.ts(55,12): error TS18048: 'modelConfig.maxOutputTokens' is possibly 'undefined'`.
The provider test now treats an omitted allowance as exhausted, matching its
purpose of requiring explicit bounded output headroom.

Final `pnpm exec tsc --noEmit` passed, and the classifier-only rerun passed
**22/22** after that test typing correction. The code diff is confined to the
output allowance and its regression; the broader 59-test focused run above also
passed. No test replay sent a phone message or modified Google.
