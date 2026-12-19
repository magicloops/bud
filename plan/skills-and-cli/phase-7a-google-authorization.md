# Phase 7a · Google authorization review

[Phase 7](phase-7-integrations.md) · [Next · Reads](phase-7b-google-reads.md) · [Validation](validation-checklist.md#integrations--phase-7)

**Review completed on 18 December 2026.** [Decisions and open questions](phase-7a-review.md)
· [Operation inventory](phase-7a-operations.md) · [Test evidence](../../debug/phase-7a-google.md).
No runtime change. The sections below describe the original brief.

## Trace the current path

Follow [invocation eligibility](../../service/src/agent/invocation-executor.ts),
[discovery and execution](../../service/src/google/agent-executor.ts),
[connections](../../service/src/google/connections.ts) and
[owner routes](../../service/src/google/routes.ts) through web and mobile.
Use the [Google spec](../../service/src/google/google.spec.md) and
[concurrency design](../../design/google-connection-concurrency.md) to
check these boundaries against the code.

- Inventory the Calendar, Gmail and Drive catalogs by declared access.
  Capture account choice, required scopes, limits, preconditions, result
  shape, potential external effects and safe recovery for each operation.
  Free/busy is a read even though its provider method is POST.
- Reproduce zero, one and multiple connections, explicit Add, targeted
  reconnect, incorrect account, partial upgrades and per-service revoke.
  Trace grant epochs, refresh leases and account removal during a call.
- Compare a current human chat, including one without a connected machine,
  with a delegated turn and an automation. Document what moving output
  into a terminal exposes to programs, local files and retained history.
  Include a server surviving into the next human turn.

## Direct APIs or MCP

Check Google's published requirements for Bud's specific use of Calendar,
Gmail and Drive before implementing 7b. Record the sources and review date.
Recheck the published effective date and applicability at implementation.
Distinguish published restrictions from proposals and record any specific
clarification from Google.

Compare keeping the existing API calls with running an MCP client in the
Bud service that connects to Google's MCP server. For each operation, record
whether the connection supports the required scopes, account selection,
preconditions and recovery. Flag gaps before promising CLI support.

Decide separately which operations to expose as typed CLI commands. The
service can allow a smaller set than the provider offers. Enforce that
selection on the service, including when the provider adds tools. Keep
credentials, authorization, approvals and audit records there. Avoid a
generic MCP passthrough or building two production paths speculatively.

## Decisions to record

| Question | Proposed starting point | Trade-off to evaluate |
| --- | --- | --- |
| Which Bud may use a connected account? | Keep OAuth owner-scoped. Grant a Bud access per connection and service, capped by local access and live scopes. | More owner choices, less unintended access across Buds. |
| Where can results go? | Use [6a machine selection](phase-6a-authorization.md). Include a sole machine, preselect the default among several and save the approved grants. | Existing connections need a local decision before first machine delivery. Preserve credentials and connection IDs. |
| What can discovery reveal? | Show only permitted account identities in the terminal. Let the owner choose additional accounts in signed-in UI. | The agent may need an owner decision to resolve ambiguity. |
| What authorizes a write? | Evaluate a separate owner decision for each CLI mutation, including draft and label edits. Compare with standing permission for selected low-impact actions. | Every program in the terminal can act during a human turn. More reviews can interrupt routine tasks. |
| What happens on loss of access? | Stop new requests and withhold pending results. Specify when reconnect, machine regrant or scope restoration needs renewed review. | Preserve useful settings without silently expanding access. |

Google currently has **no per-action approval layer**. Distinguish account
consent, Bud and machine permission, and evidence of intent for one action.
Keep human-origin eligibility throughout. An installed Phase 6 app key
conveys no Google authority.

## Exit evidence

Use [synthetic Google responses](../../service/src/google/test-fixture.ts)
and isolated owners. Record expected and observed behavior, gaps and the
chosen policy in the decision record. Identify the owning rows, SQL checks,
decision actors, UI, migration and rollback for each change. Include a safe
transition for the shared discovery/call tools during 7b. Update both
downstream plans and the [Google spec](../../service/src/google/google.spec.md)
where current behavior needs clarification. No live sends or edits are
needed for this review.
