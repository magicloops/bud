# Machines

*Parent: [../src.spec.md](../src.spec.md)*

## Purpose

The one place that answers "may this thread use this machine". A machine is a
claimed daemon install and belongs to a user's account. A Bud (the agent a
thread talks to) reaches a machine only through a grant row in `bud_machine`.
Owning both the thread and the machine is not enough.

## Files

### `grants.ts`

Every query also matches the machine's owner to the Bud's owner, so a stray
grant row could not hand out another user's machine. Each function takes an
optional reader, so it can run inside a caller's transaction.

| Export | Purpose |
|--------|---------|
| `getThreadMachine(threadId, machineId)` | The machine, when the thread exists (not deleted), its Bud holds a grant to it, and thread, Bud and machine share an owner; otherwise null |
| `threadMayUseMachine(threadId, machineId)` | Boolean form of the above. Call it wherever a thread touches a machine |
| `listGrantedMachines(budId)` | The Bud's machines, default first, each with `isDefault` |
| `getDefaultMachine(budId)` / `getDefaultMachineId(budId)` | The machine tools use when a call names none; null when the Bud has no machine |
| `getDefaultMachineForThread(threadId)` | The default machine of the thread's Bud |

Callers: terminal open (`../runtime/terminal/session-store.ts`), the agent
environment and invocation preflight (`../agent/`), file and proxy sessions
created through a thread, thread web views, thread file open, the model
catalog and local-model checks, the machine-local LLM provider, and the
browser state stream. The browser repositories and app keys make the same
check in SQL as part of larger statements.

### `grants.test.ts`

PostgreSQL test (gated on `BUD_DATA_DB_TEST`): granted, not granted, another
owner's machine, deleted thread, and a Bud with no default.

## Dependencies

- `../db/client.js`, `../db/schema.js` (`budMachineTable`, `budTable`, `machineTable`, `threadTable`)

## Revocation (agent architecture phase 2b)

### `revocation.ts`

Ends what a Bud's threads hold on a machine when the grant goes. Each entry point runs in
the caller's transaction and returns `RevocationEffects` for the caller to finish after
commit (`resetRevokedStreams`, then `TerminalSessionManager.afterSessionsClosed`).

| Export | Purpose |
|--------|---------|
| `revokeBudMachineAccess(tx, { owner, budId, machineId, reason })` | Close the terminals of the Bud's threads on the machine (with pending closes), revoke their file and proxy sessions with `reason`, detach their web views for sites there, mark their browser workspaces to close and delete the viewer visits. Writes one audit event |
| `removeGrant(tx, …)` | Lock the Bud, delete the grant, promote the oldest remaining grant if it was the default, then revoke. Null when there is no such grant for this owner |
| `deleteBud(tx, …)` | Revoke every machine the Bud uses, remove its grants, soft-delete its threads and the Bud |
| `deleteMachine(tx, …)` | Soft-delete the machine (see below). No Bud or thread is deleted. Null for a machine the owner does not have, including one already deleted |
| `resetRevokedStreams(effects)` | End attached file and proxy streams with `GRANT_REMOVED` |

Not touched by a grant removal: other Buds' resources on the machine, and anything the owner
opened on it with no thread. Nothing is revived when a grant is added back.

**Removing a machine** (`deleteMachine`) is a soft delete, in one transaction. The row stays
(`deleted_at`), so threads keep their terminal history and the records that name the machine
stay valid ([design](../../../debug/machine-delete-foreign-keys.md)). It:

- removes every grant with `removeGrant` (reason `machine_deleted`);
- closes any terminal still open on it without queuing a close, and drops its pending closes
  (nothing can deliver them);
- revokes file and proxy sessions the owner opened directly;
- disables its proxied sites, revokes their viewer sessions and deletes unused viewer grants, and
  revokes their share links and guest sessions (`revokeSitesShares`, reason `machine_deleted`);
- retires its browser resource and closes its workspaces. A turn parked on one of their
  handoffs is canceled (`outcome_code` `machine_deleted`), as a superseding message does;
  the route runs the delete in `invocationTimingTransaction` so the cancel is published;
- clears `device_secret`, `device_pubkey` and the `issued_device_secret` of its enrollment
  flows, so the daemon is refused at its next hello;
- clears `installation_id`, so adding the computer again makes a new machine instead of
  reviving this one;
- sets `deleted_at` and `status = offline`, and writes a `machine.deleted` audit event.

After commit the route drops a live connection (`../transport/disconnect-machine.ts`) and
finishes the revocation effects. Every machine lookup excludes deleted rows: the daemon
challenge, hello proof and heartbeat, `getAuthorizedMachine`, the machine list, Bud
creation, grant reads (also in `grants.ts`), names, capabilities and the browser
repositories (except the paths that close or clean up).

### `revocation.test.ts`

PostgreSQL test with one user, two Buds and one machine: removing one Bud's grant ends its
terminal, file session (attached stream errors), proxy session, web view and browser
workspace and leaves the other Bud's exactly as they were; the per-request recheck refuses a
session the sweep missed; machine and Bud deletion.

### `machine-delete.test.ts`

PostgreSQL test of the soft delete with one of everything on the machine: the terminal's
output survives; sessions, sites, viewer access and the browser end; the parked turn is
canceled; the secret and installation id are cleared; the machine is a 404, cannot be
deleted twice, is not reached through a stray grant, and its daemon is refused at the
challenge; a new machine can take its installation id and name. A catalog test checks the
tables the delete removes rows from have no blocking children.

## Skill availability

`grants.ts` projects per-grant mirror state for the agent's machine context.
Script readiness is rechecked against the selected terminal, active transport
and pinned commit in `bud-content/machine-paths.ts`.

## Machine grants and personal data

A `bud_machine` row has a database-generated `grant_id`. Changing the default
preserves it. Removing a grant cascades to its data selections. Recreating the
same Bud and machine pair requires a fresh selection. Normal thread grant checks
still apply on every request.
