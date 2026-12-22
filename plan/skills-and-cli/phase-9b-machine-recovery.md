# Phase 9b · Machine and model recovery

[Phase 9](phase-9-minimal-agent.md) · Uses [9a](phase-9a-prompt-and-tools.md) · [Validation](validation-checklist.md#9b--machine-and-model-recovery)

**Implemented on service, web and iOS · device walkthrough pending** · [Evidence](../../debug/phase-9-validation.md#comparison-results)

A user who loses a machine should know what still works,
which machine needs attention and how to continue the same conversation.
Give the recovery action directly in the client when the selected model
cannot answer.

## State and ownership

Start from the existing [offline contract](../bud-offline-mode/bud-offline-mode.spec.md)
and [agent environment](../../service/src/agent/environment.ts). The Bud
owns its machine grants. The thread owns its terminals and model selection.
Resolve the signed-in viewer and authorize the thread, Bud and current
grant before showing machine details. A machine the owner has never
granted to this Bud belongs in the owner's settings picker.

Use the latest authorized environment for both idle and running turns.
Treat [presence events](../../web/src/features/threads/use-machine-presence.ts)
as a reason to refresh. Reconcile after missed events, a thread switch,
a changed default or grant removal. Discard stale responses. Refresh
before the next provider step and recheck authorization at dispatch.
A connection alone establishes neither CLI compatibility nor permission.

## User experience

| State | Expected behavior and next action |
| --- | --- |
| No grant | Keep chat available when the model can respond. Link to Bud settings to grant an existing machine or connect a new one. |
| All grants offline | Identify the intended machine, OS and last seen time when known. Offer verified reconnect or daemon restart steps for that platform. Explain which work must wait. |
| Default offline, secondary online | Keep terminal tools available. Explicitly choose an eligible machine for independent work. Keep existing terminals bound to their machine. Local previews and browser operations wait for the default. Respect saved personal-data machine choices. |
| Machine online, CLI unavailable | Distinguish missing CLI access or an incompatible daemon from a disconnected machine. Explain the matching upgrade, restart or fresh terminal needed. Preserve working shells. |
| Shell lost | Preserve handle and history. Observe and wait start nothing. The first send restarts the shell without typing its input. Explain lost process and environment state before resuming. |
| Selected local model offline | Show recovery even when no assistant turn can start. Preserve the draft or already accepted message. Offer reconnect or an explicit model choice. Never change models or submit a second copy automatically. |
| Automation waiting for a machine | Show the waiting reason, deadline when present and cancel action. Respect expiry. Reuse the admitted thread and its terminal policy on retry. |

Keep general conversation, published skill instructions and owner content
editing available when their service paths work. Avoid claims about
unobserved files or processes. Keep recovery guidance short in a healthy
turn. Do not introduce a generic service command for offline Buds.

## Transitions and validation

- Disconnect before a turn, during a terminal command and while waiting
  for user action. Reconnect in the same turn and after reload. Restore
  eligible tools on the next step. Check the original receipt before
  retrying uncertain work. A canceled wait stays canceled.
- Use two owners, a revoked grant, a changed default and identical ports
  on two machines. Check that no stale status exposes a former machine
  or redirects local work. Reconnecting must preserve pane selection and
  private browser control.
- Test service snapshots, live and idle catalogs, structured failures and
  client rendering. Walk through setup and reconnect on web and mobile,
  including an offline model. Track the mobile change in its own repository.
  Validate platform instructions against the installed daemon's help.

## Exit and rollout

A user can finish setup or restore the original thread, and the agent
can complete a subsequent authorized task without duplicate effects.
Update the [agent](../../service/src/agent/agent.spec.md),
[thread UI](../../web/src/features/threads/threads.spec.md) and affected
route and client specs. Prefer existing contracts. Document any new
fields in the [protocol](../../docs/proto.md), add owner tests to the
[auth checklist](../init-auth/validation-checklist.md) for new reads and
coordinate client updates. Pass the recovery cases to [9c](phase-9c-validation.md).
