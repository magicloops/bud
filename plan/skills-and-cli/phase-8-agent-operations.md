# Phase 8 · Operations on Buds and threads

[Parent plan](implementation-spec.md) · Requires phases 4, 5 and 6

## 8a · Automations

**Implemented in CLI v11.** [Skill](../../service/src/agent/skills/automations/SKILL.md) · [Validation](../../debug/phase-8a-cli.md)

Use `bud automation` with JSON input. The service resolves owner, Bud,
thread, machine grant and human invocation from the bound terminal. A
worker releases one-shot reads and mutations. Complete local effects
and the child receipt together. Route the two owner decisions through
the terminal permission boundary and existing proposal cards. The
owner's authenticated automation list identifies rules missing a
machine. Preserve existing admission and retry machinery.

Update the [agent](../../service/src/agent/agent.spec.md),
[automation](../../service/src/personal-data/personal-data.spec.md),
[daemon](../../bud/src/src.spec.md) and [protocol](../../docs/proto.md)
specs. Apply 0102 before upgrading workers and service, then restart
daemons with the corresponding CLI. Validate against PostgreSQL and a
real terminal holder.

Move list, detail, history, create and update drafts, activation, pause and
existing-contact review to an automation skill. Support structured input by
stdin or file. Validate against the existing service contracts. Preserve
revision checks, owner review, bootstrap rules, trigger evidence and
data ceilings. A draft is never an activation. Keep approval and pause
semantics under service control.

Keep [automation admission](../../service/src/personal-data/automation-admission.ts)
and [bootstrap admission](../../service/src/personal-data/bootstrap-admission.ts)
as the source of the destination thread. Exercise both target modes under
[phase 2's terminal rules](phase-2-cli-foundation.md). Preserve automation
policy through retries, grouped deliveries and later human follow-ups.
Repeat the [6a regression tests](phase-6a-authorization.md#6a1--repair-existing-reads)
for CLI proposals, including permitted-field matching and attribution of
all contributing rules.

Before this phase the [invocation preflight](../../service/src/agent/invocation-executor.ts)
could run an automation on a Bud with zero grants. Inventory those rules and
inform the owner that they need a machine. Defer through the existing
scheduler when no eligible machine exists. Preserve deadlines, pauses,
cancellation and expiry. Revalidate scope before running overdue work.
Do not replay interrupted effects on reconnect.

## 8b · Delegation

**Implemented in CLI v12.** [Skill](../../service/src/agent/skills/delegation/SKILL.md) · [Validation](../../debug/phase-8b-cli.md)

Use `bud thread list-buds|start|send|wait|stop` and the delegation skill.
Authorize human and agent invocations on the bound machine. Keep inputs
in the gateway until worker release. Use a single transaction for each
effect and receipt, serialize delegation per owner before locking leases,
and interrupt stopped terminals after commit. Capture forks at the
conversation snapshot. A completed wait receipt with a wait ID ends
the step even when the response is lost. A pending registration rotates
the terminal generation, so return only a payload-free acknowledgement.

Update the [agent](../../service/src/agent/agent.spec.md),
[thread](../../service/src/routes/threads/threads.spec.md),
[database](../../service/src/db/db.spec.md), [CLI](../../bud/src/src.spec.md)
and [protocol](../../docs/proto.md) specs. Apply 0103 before upgrading
the service and workers, then restart daemons with CLI v12.
Test both carriers, a real holder, turn completion, cancellation,
replay and rollback against PostgreSQL.

Move Bud inventory, thread start, send, wait and stop to ordinary commands.
Preserve owner checks, machine grant subsets, fork and clone semantics,
attributed messages, caps, cancellation and automation restrictions.
An automation cannot delegate to work with a broader scope.

Preserve [thread wait semantics](../bud-agent-architecture/phase-3b-delegated-waits.md).
Registration ends the turn after the current step. Results arrive as an
attributed message. A browser handoff parks the turn. Keep those distinct
even when the CLI exits before either result arrives. Ensure duplicate
requests cannot start duplicate threads or deliveries.

## 8c · Bud content

Move `bud_read` and `bud_apply_patch` to content commands. Preserve fresh
reads, expected-parent conflicts, owner checks and the single acceptance
path for edits. Use the service repository and pinned revision rules.
Attribute edits to the thread, invocation and child action. Keep the mirror
read-only and preserve the automation edit prohibition. Retain `skill_load`
for discovery and revision selection.

## Exit evidence

Test all three families from scripts with multiple calls, conflicting
changes, cancellation and lost replies. Verify shell continuity in an
existing thread and independent sessions in two new-thread runs. Confirm
a delayed request never acquires a later turn's rights. Check that records
agree on the acting Bud, origin and target. Retire each corresponding
model tool after parity and update automation, thread, content, scheduler
and prompt specs.

## Phase 8b UI verification

A terminal script can start the first child during a long turn without a
thread tool event. Reuse the [started thread hook](../../web/src/features/threads/threads.spec.md)
and its visible-tab polling interval while the parent is active. The thread
belongs to the viewer's Bud. The existing authenticated session and
`requireAuthorizedThreadAccess` guard the owner-scoped started list. This is
a read with no new route, stream or row stamping. Verify discovery and
cleanup with a controlled interval.
