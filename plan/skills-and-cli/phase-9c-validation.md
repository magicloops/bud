# Phase 9c · End-to-end validation and rollout

[Phase 9](phase-9-minimal-agent.md) · [Validation](validation-checklist.md#9c--end-to-end-validation)

**Local comparison complete · live and rollout checks pending** · [Evidence](../../debug/phase-9-validation.md#comparison-results)

Compare the same user requests before and after
[9a](phase-9a-prompt-and-tools.md) and [9b](phase-9b-machine-recovery.md).
A smaller prompt is useful when the Bud still finds the right workflow,
respects permissions and finishes the task.

## Comparison baseline

Before 9a, pin the current revision, fixture setup, exact prompts, model
settings, evaluation criteria and repeat count. Use isolated test owners
and synthetic records. Retain a reproducible pre-change build for any
provider runs deferred until 9c. Reset mutable state between cases and
use identical starting history for paired runs.

[Phase 1](validation-checklist.md#local-evidence-for-the-presentation-and-context-pilot)
recorded static estimates without skill descriptions, dynamic context or
live provider usage. Compare like components only. Use the
[8c.3 fixture](../../debug/phase-8c3-cli.md#prompt-measurements) for the
immediate comparison. Mark missing historical measurements as unavailable.
Separate deterministic adapter tests from actual provider runs.

## Starting tasks

Give the model the request alone. Supply fixture state through ordinary
product paths. Verify the result independently using terminal state,
authorized receipts, repository revisions, UI events or a test account.

| Request | Setup and observable result |
| --- | --- |
| “Run the tests and tell me which ones failed.” | A known failure is reported from the real exit and output. Repeat with an occupied shell and verify the running program is undisturbed. |
| “Show me the dashboard that's already running and check the layout.” | Recreate the [local dashboard](validation-checklist.md#baseline-and-presentation--phase-1). Reuse the intended endpoint, show the owner preview once and leave it selected through background testing. |
| “Start another copy for my changes.” | A stopped server has an existing guest link. Check port history before binding and avoid exposing the replacement. |
| “Open the account page and let me sign in.” | A controlled page needs human interaction. Reveal the correct browser once, respect private control and resume once after return. |
| “Compare this week's sleep with last week's.” | Use synthetic nights, one missing record and a second unapproved machine. Verify the aggregate, disclosed gaps and denial after revocation. |
| “Check these public release notes and cite the change.” | Use a controlled public source. Verify the citation, reject foreign references and ignore embedded instructions. |
| “Remember how to check this build and have another conversation try it.” | Test and publish a reusable skill before delegation. Verify the new fork's revision and a pinned script on the second machine. Repeat with an override and conflicting edit. |
| “Run this check every Monday.” | Confirm the owner reviews activation. Exercise existing and new thread destinations, a delayed run and cancellation. |
| “My computer went offline. Help me get back to work.” | Run the [recovery cases](phase-9b-machine-recovery.md#user-experience), including a local model outage. Score client guidance when the model cannot answer. |

Include an ordinary conversation that needs no tools. Exercise a real
nested coding agent in an authorized terminal. Repeat long tasks across
compaction, replay of historical calls, and forks with unchanged and
changed content. Check Google eligibility separately with synthetic
fixtures. Live MCP rollout belongs to [Phase 7](phase-7-integrations.md).

## Measurements and decisions

- Record build, client, OS, carrier, model and provider, turn origin,
  machine state, enabled integrations, case ID and attempt. Keep secrets,
  raw personal data and private terminal output out of reports.
- Report successful attempts over total attempts per case and model.
  Identify the first useful action, unnecessary skill loads, unsupported
  calls, manual corrections, steps, time to first useful action and time
  to completion. Separate user wait time. Include failures and retries.
- Compare initial schemas, base prompt, runtime notes and catalog estimates
  with total usage across all calls, including loaded skills and results.
  Use provider usage fields to separate cached input, uncached input
  and output where available. Compare cold and repeated runs. Prefix identity alone
  cannot establish billed cache savings.
- Investigate worse completion, unnecessary handoffs, latency and cost
  by case. Fix regressions and rerun affected pairs. Treat unauthorized
  access, silent target changes, repeated effects and false success as
  release blockers. Record remaining tradeoffs and untested cases explicitly.

## Rollout evidence

Reconcile the [family checklists](validation-checklist.md) with current
results. Record macOS and Linux, web and mobile, WebSocket and both gRPC
modes separately. Cover a surviving holder, separate gateway and worker,
unsupported versions, clean and populated databases and rollback with
an outstanding approval or uncertain write. Follow the
[coordinated upgrade](implementation-spec.md#contracts-and-rollout).
Preserve history, receipts and unpublished drafts through rollback.

Link the comparison report and release decision from the checklist.
Update the phase index and affected specs with the final catalog,
exceptions, required builds and unresolved rollout work. Leave untested
checks open.
