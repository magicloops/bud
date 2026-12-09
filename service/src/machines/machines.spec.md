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
| `deleteMachine(tx, …)` | Remove every grant to the machine (with revocation), then delete the machine row. No Bud or thread is deleted |
| `resetRevokedStreams(effects)` | End attached file and proxy streams with `GRANT_REMOVED` |

Not touched: other Buds' resources on the machine, and anything the owner opened on it with
no thread. Nothing is revived when a grant is added back.

### `revocation.test.ts`

PostgreSQL test with one user, two Buds and one machine: removing one Bud's grant ends its
terminal, file session (attached stream errors), proxy session, web view and browser
workspace and leaves the other Bud's exactly as they were; the per-request recheck refuses a
session the sweep missed; machine and Bud deletion.
