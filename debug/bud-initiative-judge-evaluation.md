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
