# Phase 9 · A small initial context and useful recovery

[Implementation plan](implementation-spec.md) · [Validation](validation-checklist.md#completion--phase-9-and-each-rollout)

**9a and 9b implemented · 9c local checks complete · rollout on hold** · [Evidence](../../debug/phase-9-validation.md#comparison-results)

Start from [Phase 8c.3](phase-8c3-agent-integration.md).
A Bud should discover what it can do from a short prompt and skill
catalog, work through its granted machines and help its owner reconnect
when a machine is missing.

| Step | Deliverable | Exit condition |
| --- | --- | --- |
| [9a · Prompt, tools and discovery](phase-9a-prompt-and-tools.md) | Simplify the base prompt and audit the live catalog from model request to context inspector. | The inspector and provider agree at each step, essential guidance survives and the initial context is smaller on matched fixtures. |
| [9b · Machine and model recovery](phase-9b-machine-recovery.md) | Align agent guidance and client actions with current grants, connectivity and the selected model. | Owners can identify what is unavailable and recover without losing history, silently moving work or repeating actions. |
| [9c · End-to-end validation](phase-9c-validation.md) | Compare real tasks with the baseline and reconcile outstanding rollout checks. | Results cover task outcomes, cost, latency, recovery and authorization. Remaining gaps have an explicit release decision. |

Freeze the [comparison cases](phase-9c-validation.md#comparison-baseline)
before changing the prompt in 9a. Use 9a's catalog fixtures in 9b and
repeat the same tasks after both phases. Keep evidence in the shared
checklist and link detailed runs from there.

## Final catalog

For an owned durable turn with Google disabled, target six terminal tools
when any granted machine is online, plus `skill_load` and
`ask_user_questions`. Without an online machine the last two remain.
A skill description tells the agent what to load. The service enforces
permissions at execution.

[Google](phase-7-integrations.md) remains a recorded exception. Preserve
both existing tools where eligible, keep the synthetic MCP pilot out of
the live catalog and track retirement under 7b and 7c. Phase 9 can proceed
against the deployed tool families while that work remains open.

## Missing machines and models

[9b](phase-9b-machine-recovery.md) covers adding a machine, reconnecting
one, choosing another granted machine, a lost shell, an unavailable local
model and delayed automations. Reuse the [environment](../../service/src/agent/environment.ts)
and [offline behavior](../bud-offline-mode/bud-offline-mode.spec.md).
Defer a separate machine-less operation interface and automatic model
fallback.

## Release scope

Use the [shared rollout](implementation-spec.md#contracts-and-rollout)
and existing CLI v13 deployment. No new command family, migration or wire
version is planned. Document any contract change discovered during
implementation before shipping it. Record Linux, mobile and live provider
results independently of local automated checks.
