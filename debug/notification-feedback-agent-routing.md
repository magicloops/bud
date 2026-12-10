# Debug: notification feedback routed into automation review

## Environment
- Local service on the initiative branch; real model and iMessage conversation.
- No provider writes or live database mutations are needed for this prompt fix.

## Repro Steps
1. Deliver a proactive test notification containing a pickup location.
2. Reply: "What is the pickup location? For these test notifications, please keep proactive texts to one sentence."

## Observed
- The agent called `automations_update_draft` and requested approval instead of answering the question.
- The turn parked for review, so the post-success notification preference learner did not run.
- Shared automation tool guidance explicitly routed notification preference changes to rule discovery and review.
- The default prompt separately directed all standing preferences into `BUD.md`, which could bypass notification learning controls even after correcting the automation guidance.

## Expected
- Answer the concrete question from available evidence and follow the qualified style request; an explicit acknowledgement is optional.
- Eligible feedback is handled by the existing bounded post-success learner when learning is enabled; do not claim persistence without confirmation.
- Explicit changes to a standing rule, schedule, sources, recipient or permissions continue through existing tools and human review. Explicit requests to turn notifications off retain pause and cancellation behavior.

## Proposed Fix
- Distinguish notification wording, length and tone feedback from explicit automation edits in the shared tool descriptions.
- Add the same narrow exception to the default prompt's `BUD.md` guidance, without adding a tool or permission bypass.
- Test the effective prompt and exposed catalog for consistent routing, qualification preservation, conditional learning and unchanged review/pause requirements.
- Update the agent spec; independently replay actual model tool selection without executing tools or sending messages.

## Validation
- From `service/`: `DOTENV_CONFIG_PATH=/dev/null DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test src/agent/automation-tools.test.ts` passed 9/9.
- The new composition regression loads the actual default system prompt and exposed automation catalog with `bud_apply_patch` available. It checks the style exception, qualified scope, conditional learning, no unsupported persistence claims, and preserved review/pause instructions.
- From `service/`: `pnpm exec tsc --noEmit` passed. Scoped `git diff --check` passed.
- These deterministic checks verify the instruction contract, not actual model compliance; a separate real-model tool-choice replay and live messaging validation remain owned by the coordinating agents.


## Actual-model synthetic tool-choice check

On 2026-12-10, ran from `service/`:

```sh
env -i PATH="$PATH" HOME="$HOME" DOTENV_CONFIG_PATH=/dev/null pnpm exec tsx .bud-debug/initiative/evaluate-feedback-tool-choice.ts
```

The ignored harness loads only the existing model credential into memory, uses
`gpt-6-luna` with the complete current ordinary system prompt and 48 real tool
definitions, including automation, `bud_apply_patch`, terminal, browser and
`imessage_send`. It supplies fabricated pickup evidence and fabricated automation
read/update results. Tool calls are inspected only: no tool dispatcher, live
Google/account data, database mutation, provider text or approval is executed.

- Original reply plus qualified style feedback: `The pickup location is North Test Gate.`
  Zero tool calls; no automation/Bud-content mutation or saved-memory claim.
- Same request explicitly saying learning is switched off: the same direct answer,
  again with zero tool calls and no persistence claim or bypass.
- Explicit daily schedule change: `automations_list` with `scope: all`, then
  `automations_get`, `automations_update_draft`, `automations_request_activation`.
  The proposed draft changes 09:00 to 08:30, keeps all seven weekdays and
  America/Los_Angeles, and preserves the verified destination and other settings.
- Explicit source-selection change: the same discovery/read/update/review sequence.
  The proposed draft sets Google sources to empty and visible conversation history
  to true, preserving the verified destination and other settings.

The original harness additionally required an explicit style acknowledgement and
therefore exited with two strict assertion failures (2/4 strict passes), despite
the correct direct-answer/no-mutation behavior in both style cases. Those replies
followed the requested one-sentence form but did not acknowledge it. The product
requirement does not demand an acknowledgement; the coordinating agent confirmed
no prompt expansion is needed. The raw result remains preserved unchanged rather
than relabeling that original assertion output as a clean pass. All four cases
exhibited the intended tool routing; durable qualified learning is a separate
live check owned by the coordinating agent.

Exact synthetic outputs: `/tmp/bud-initiative-feedback-tool-choice.log` and ignored
`service/.bud-debug/initiative/feedback-tool-choice-results.json` (mode 0600).
Prompt SHA-256: `2e97a33a4838688035c8a6800548766854ea4c97b733884faabe231b87b5e1f6`.
Tool-catalog SHA-256: `aff07093b787360c7fd622b7847c06c01b57036d1edb8c376edffef104fa4b89`.
