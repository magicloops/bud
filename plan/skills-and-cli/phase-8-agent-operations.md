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

**8c implemented** · [CLI v13 protocol](../../docs/proto.md#bud-content-operations) · [Validation](../../debug/phase-8c1-cli.md).
[Local validation](../../debug/phase-8c2-cli.md) covers checkout and publication. [Agent validation](../../debug/phase-8c3-cli.md) covers fork snapshots, the live catalog and pinned scripts across machines.

The goal is for a Bud to write and test its own files with Unix tools.
Publish a complete edit to the service before delegating work that needs
it. Other machines catch up through the [existing mirror](phase-5-scripts.md).
The owner can still inspect, edit and restore published content with all
machines offline.

| Step | Deliverable | Done when |
| --- | --- | --- |
| [8c.1 · Publication](phase-8c1-content-publication.md) | Revision reads and atomic, attributed publication | Concurrent edits, revoke and lost replies leave one unambiguous history. |
| [8c.2 · Local editing](phase-8c2-local-editing.md) | `bud content read`, `checkout`, `status`, `diff`, `publish` and `edit` | A real terminal can author and test a skill, publish it once and recover a failed draft. |
| [8c.3 · Agent integration](phase-8c3-agent-integration.md) | Skill, guidance, fork revision selection and tool retirement | A new chat and a fork on the same Bud discover the change while running scripts keep their pins. |

These are implementation steps for one coordinated release. Keep
`skill_load` and the read-only mirror. Exclude continuous filesystem
watching, automatic merging, publication on reconnect or turn completion,
and direct Git credentials on machines. The CLI handles file changes
without asking the model to construct a patch.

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
