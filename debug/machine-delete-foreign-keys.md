# Debug: removing a machine fails; make machine deletion a soft delete

## Environment

- Production, after PR #190 (agent architecture) deployed on 2026-12-09.
- Web: Machines, Remove machine (`DELETE /api/machines/:machine_id`), on an old machine
  (`mbp-m4`) after the daemon was reinstalled on the same computer as a new machine.

## Observed

```
Failed query: delete from "machine" where ("machine"."machine_id" = $1 and "machine"."created_by_user_id" = $2)
```

That is Drizzle's wrapper; the Postgres error underneath is a foreign key violation.

## Cause

`deleteMachine` (`service/src/machines/revocation.ts`) removes each grant, then hard-deletes the
`machine` row. The machine-delete route was new in phase 2b: before the split, a "bud" was the
machine and was never deleted. Its tests had no browser or data-access rows on the machine.

Two references neither cascade nor are cleared, so the delete fails whenever they exist. These
were found by following every foreign key from `machine` through cascading tables:

| Blocking table | Constraint | When it blocks |
|---|---|---|
| `browser_resource` | `browser_resource_machine_id_machine_machine_id_fk` (no action) | The machine ever ran the agent's browser |
| `data_access_request` | `data_access_request_site_fk` → `proxied_site` (no action), which cascades from `machine` | An agent asked for personal data for an app served from a web view on the machine |

The rows that do cascade are a problem of their own. A successful delete removes, among others,
`terminal_session`, `terminal_session_output`, `terminal_command` and
`terminal_session_input_log`. So threads lose their terminal history, although the Remove dialog
says "Not deleted: any conversation or its history".

## Decision (2026-12-09)

Deleting a machine becomes a **soft delete**, as deleting a Bud already is: the row stays, with
`deleted_at` set.

- The two foreign key failures disappear, and so does the class: nothing references a row that
  goes away.
- Terminal history, data-access records, the browser profile row and audit events stay with the
  conversations they belong to.
- This replaces the earlier proposal (cascade the browser rows, null the data-access site), which
  kept the hard delete and so kept deleting terminal history.

## What a soft delete does

In one transaction, in `deleteMachine`:

1. **Lock and check.** Lock the owner's machine `FOR UPDATE` where `deleted_at is null`. If it is
   missing or already deleted, return null (404), so a second delete does nothing.
2. **End access, as today.** Remove every grant with `removeGrant` (reason `machine_deleted`).
   This closes the threads' terminals and revokes their file and proxy sessions. It detaches web
   views and marks browser workspaces to close.
3. **End what the grant revocation does not cover.**
   - **Web views served from the machine:**
     - its `proxied_site` rows are disabled (`enabled = false`, `disable_reason =
       'machine_deleted'`);
     - their viewer sessions are revoked;
     - their unconsumed viewer grants are deleted.
   - **Sessions not opened by a thread** (opened by the owner directly), which the grant
     revocation skips: open `file_session` and `proxy_session` rows on the machine are revoked.
   - **Terminal closes still pending** (`terminal_pending_close`) are deleted. Nothing can
     deliver them now; this is also what happens today.
   - **The browser profile:** its `browser_resource` is retired (`retired_at`, desired state
     stopped) where it is not already, and its open workspaces are closed. Any thread parked on
     one of their pending agent handoffs is cancelled, as a superseding message does, so it does
     not stay waiting.
4. **Revoke the credential.**
   - `device_secret` and `device_pubkey` are set to null. The daemon gateways refuse a machine
     with no secret ("Unknown machine_id"); there is no other credential.
     - `device_pubkey` is never read.
     - `device_session` and `transport_session` are records written after authentication, not
       credentials.
   - `device_auth_flow.issued_device_secret` is set to null on flows for this machine, so polling
     an old flow cannot return the old secret.
5. **Free the installation id.** `installation_id` is set to null.
   - A re-claim looks up an existing machine by `installation_id` and reuses it
     (`routes/device-auth.ts`, `approveDeviceAuthFlowForUser`). If the deleted row kept the id,
     adding the computer again would silently revive the deleted machine. Its secret would be
     fresh but `deleted_at` would stay set, so the machine would be authenticated yet hidden.
     Another user claiming the computer would be refused for good with
     `installation_claim_conflict`.
   - With the id cleared, "add it again" makes a new machine, as it does today. The unique index
     on `installation_id` stays as it is.
6. **Mark it.** Set `deleted_at = now()` and `status = 'offline'`.

After the commit, in the route:

7. **Drop the live connection.** Today a connected daemon keeps its socket after a delete, until
   its next write fails on a missing foreign key. After a soft delete those writes would succeed.
   - Add `disconnectMachine(machineId, reason)` to the daemon transport router, for both the
     WebSocket and gRPC routers: close the session, unregister it, notify presence.
   - The route calls it with `machine_deleted`.
8. As today, reset revoked streams and finish the closed terminals (`afterSessionsClosed`).

The Remove dialog's text stays true. One point to make explicit: the daemon stays installed,
and "add it again" now always makes a new machine with a new id.

## Every read must exclude deleted machines

The machine table is read in about 40 places (service only, excluding tests). Each one below
gets `deleted_at is null`, or is noted as deliberately not.

**The authentication gate:** `issueChallenge` in `ws/bud-connection.ts` and
`grpc/control-gateway.ts`. It is already closed by the null secret; the filter makes the rule
explicit.
- `handleHelloProof` and `handleHeartbeat` in both gateways are also filtered, so an old socket
  cannot update a deleted row.
- `markMachineOffline` is not filtered; it is harmless.

**Ownership:**
- `getAuthorizedMachine` (`auth/session.ts`), as `getAuthorizedBud` already does. It is used by
  the machine, file, proxy, proxied-site and browser routes, Bud creation and grants
  (`routes/buds.ts`, the one that matters most: it must not grant a deleted machine), and
  presence on the thread-list stream.
- `GET /api/machines` (`routes/machines.ts`).
- Bud creation with machine ids (`routes/threads/creation-repository.ts`). The composite foreign
  key will not refuse a deleted machine, because the row still exists.

**Grant reads,** which join `bud_machine` to `machine`. Grants are removed by the delete, so these
are already safe; the filter is a second guard:
- `listGrantedMachines`, `getThreadMachine` / `threadMayUseMachine`, `getDefaultMachineForThread`
  (`machines/grants.ts`);
- `loadBudMachines` (`routes/buds.ts`);
- `listBuds` and `grantedSubset` (`agent/thread-tool-executor.ts`);
- `automationModelResolver` (`personal-data/automation-model.ts`), which also stops registering
  local models from a deleted machine;
- `siteMachine` (`personal-data/app-keys.ts`).

**Names:**
- `resolveConnectedMachineName` (`machine-name.ts`);
- the taken-names lookup in `approveDeviceAuthFlowForUser`.

So a deleted machine's name is free again.

**Capabilities:**
- `authorizedMachineSupportsAbsoluteFileResolve` (`files/file-resolve.ts`);
- `getMachineCapabilities` (`runtime/terminal/session-store.ts`). Its callers already check the
  grant; the filter is harmless.

**Browser, raw SQL:**
- Filtered:
  - the machine lock and the resource join in `browser/repository.ts`;
  - the session inventory and the handoff lock in `browser/control-repository.ts`;
  - `get` and `withLocked` in `browser/resource-repository.ts`.

  So no browser can be opened on a deleted machine.
- Not filtered, because closing and cleanup must still work on a deleted machine's rows:
  - `requestClose` (`control-repository.ts`);
  - `failControl` (`resource-repository.ts`);
  - the lifecycle reconcile (`lifecycle.ts`) and the control sweep (`control-repository.ts`).

  The reconcile and sweep must finish rows they cannot deliver to. That needs a check when this
  is built.

**Claims and enrollment:**
- The `installation_id` lookup in `approveDeviceAuthFlowForUser` needs no filter: a deleted
  row's id is null.
- The development-token enrollment upserts on `machine_id` with a fresh id each time; no change.

**References that a hard delete set to null, and that now keep the id:**
- `thread.machine_id`
- `bud.origin_machine_id`: read by the file routes, but gated by `threadMayUseMachine`
- `device_auth_flow.machine_id`
- `device_install_claim.redeemed_machine_id`
- `audit_event.machine_id`

All are history or gated. No change beyond step 4.

## Schema and migration

- `machine.deleted_at timestamptz` (nullable), and an index on `(created_by_user_id)` where
  `deleted_at is null` for the list.
- No foreign key changes. The `NO ACTION` keys stay as they are; nothing deletes the row any
  more.
- One generated migration (the next number). No backfill.

## Tests

- **Delete a machine** that has all of these:
  - a granted Bud with an open terminal and output;
  - a browser profile with a session parked on a pending handoff;
  - a proxied site with a viewer session and a data-access request;
  - a file session the owner opened directly.

  It succeeds, and afterwards:
  - the terminal history is still readable from its thread;
  - the parked thread is cancelled;
  - the site is disabled, and its viewer session is revoked;
  - the data-access request remains;
  - the machine is gone from `GET /api/machines` and from `getAuthorizedMachine`;
  - a second delete returns 404.
- **The daemon is refused:** a hello for the deleted machine gets `AUTH_FAILED`, on WebSocket and
  gRPC. An open connection is closed by the delete.
- **Adding it again:** a claim from the same installation creates a new machine, for the same
  owner and for another owner. Neither is refused or revived.
- **No grant to a deleted machine:** granting it to a Bud, or creating a Bud with it, returns 404.
- **The name is free:** a new machine can take the deleted machine's name.
- **A catalog test:** no foreign key reachable from `machine` through cascades is `NO ACTION` or
  `RESTRICT`, or the delete path does not delete the row. This catches a future change back to a
  hard delete.

## Spec files to update

- `service/src/machines/machines.spec.md`: the delete is a soft delete, and what it ends.
- `service/src/db/db.spec.md`: the `machine.deleted_at` column.
- The migrations spec.
- `service/src/auth/auth.spec.md`: `getAuthorizedMachine` excludes deleted machines.
- `service/src/transport/transport.spec.md`: `disconnectMachine`.
- `service/src/browser/browser.spec.md`: which reads exclude deleted machines.
- `plan/init-auth/validation-checklist.md`: add a deleted machine to the ownership checks (404,
  not listed, not grantable).

## Built (2026-12-09)

Built as scoped, on `feature/machine-soft-delete`, with migration
`0086_machine_soft_delete.sql`. What building it settled:

- **Parked turns.** Canceling a pending hand-off does not resume its turn: the lease query
  only resumes a hand-off that was `returned`. The worker's maintenance sweep
  (`recoverExpired`, about once a second) would end it later as `browser_session_ended`.
  The delete cancels the turn itself instead, with `requestCancelInTransaction`, as a
  superseding message does (`outcome_code` and the hand-off's `resolution_reason` are
  `machine_deleted`). So the turn ends with the delete and says why. The route runs the
  delete in `invocationTimingTransaction`, so the cancel is published to the thread.
  Stop and reset still rely on the sweep; see `TODO.md`.
- **Terminals** left open after the grants are removed are closed with `holderGone`, so no
  close is queued.
- **The browser cleanup paths** need no change. The reconcile, the control sweep and the
  close paths act only on unretired resources, and the delete retires the machine's.
- **The daemon after a delete.** A connected daemon is dropped (WebSocket close code 4003,
  or the gRPC call ended). It reconnects and is refused with `AUTH_FAILED` "Unknown
  machine_id". Then it clears its stored identity and starts a new device claim, so the
  computer comes back only if the owner approves it, as a new machine.
- **Tests:** `machines/machine-delete.test.ts` (the scenario and the catalog check),
  `transport/disconnect-machine.test.ts`, and updates to `revocation.test.ts`. The browser
  test fixture now applies `0086`.
  - The gRPC challenge is not tested directly: its class is not exported. Its lookup is the
    same as the WebSocket one.
  - The claim test is at the data level: a new machine can take the installation id and
    the name.

## Rollout

- Service only: migration, then deploy. No daemon or web change. The web already handles a
  machine disappearing from the list.
- The machine that failed to delete (`mbp-m4`) can be removed once this is deployed.
