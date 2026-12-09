# Debug: removing a machine fails on a foreign key

## Environment

- Production, after PR #190 (agent architecture) deployed on 2026-12-09.
- Web: Machines, Remove machine (`DELETE /api/machines/:machine_id`), on an old machine
  (`mbp-m4`) after the daemon was reinstalled on the same computer as a new machine.

## Observed

```
Failed query: delete from "machine" where ("machine"."machine_id" = $1 and "machine"."created_by_user_id" = $2)
```

That is Drizzle's wrapper; the Postgres error underneath is a foreign key violation. The
service logs on Render show which constraint.

## Cause

`deleteMachine` (`service/src/machines/revocation.ts`) removes each grant (closing terminals,
file and proxy sessions, web views, and marking browser workspaces to close), then hard-deletes
the `machine` row. Rows that cascade from `machine` go with it, but two references neither
cascade nor are cleared first. Found by following every foreign key from `machine` through
cascading tables, on the local database:

| Blocking table | Constraint | Points at | When it blocks |
|---|---|---|---|
| `browser_resource` | `browser_resource_machine_id_machine_machine_id_fk` (no action) | `machine` | The machine ever ran the agent's browser: one row per machine, kept after it is retired |
| `data_access_request` | `data_access_request_site_fk` (no action) | `proxied_site`, which cascades from `machine` | An agent asked for personal data on behalf of an app served from a web view on the machine |

Behind them:

- `browser_session.browser_session_resource_owner_fk` points at `browser_resource` (no action).
  Removing the resource needs the sessions to go too. Their handoffs and viewer visits already
  cascade from the session.
- `data_app_key.data_app_key_request_owner_fk` points at `data_access_request` (no action).

The machine-delete route was new in phase 2b (before the split, a "bud" was the machine and was
never deleted). Its tests had no browser resource or data-access request on the machine.

## What the rows mean once the machine is gone

- **Browser resource and sessions:** the profile and workspaces live on the device, which can no
  longer connect. The rows have no further use. But a thread can be parked (`waiting_for_user`)
  on a pending agent handoff of such a session. If the handoff row is deleted, a new user message
  no longer finds the wait to supersede it (`invocation-repository.ts`), and the thread stays
  parked.
- **Data-access requests and app keys:** keys already stop working when their site is gone.
  `AppKeys.validSite` requires the site to exist and its machine to be granted on every use. The
  requests are the approval records shown in the thread, so they should stay with the
  conversation ("Not deleted: any conversation or its history").

## Proposed fix

1. **Browser.** In `deleteMachine`, before deleting the machine:
   - cancel the invocations parked on pending agent handoffs of the machine's browser
     sessions, as a superseding message does (outcome `machine_deleted`);
   - then delete the machine's `browser_resource` rows.

   Migration: `browser_session_resource_owner_fk` becomes `ON DELETE CASCADE`, so the
   workspaces, their handoffs and their visits go with the resource.
   `browser_resource_machine_id_machine_machine_id_fk` also becomes `ON DELETE CASCADE`, so a
   future path cannot leave one behind.
2. **Data access.** Keep the records. `data_access_request.proxied_site_id` becomes nullable, and
   `data_access_request_site_fk` becomes `ON DELETE SET NULL (proxied_site_id)`. Postgres 15 and
   later can null one column of a composite key; Render runs 17. `machine_id` keeps naming the
   machine the request was for.
   - Code that reads `proxied_site_id` handles null: `serializeAppDataRequest` and `validSite`.
     A request or key whose site is null is invalid, as it is today for a missing site.
   - `deleteMachine` marks the machine's still-active app keys revoked (outcome
     `machine_deleted`), so the settings page does not list them as active.
3. **Tests:** a machine with a browser resource, a browser session with a parked handoff, a
   proxied site with an approved request and an installed key. Deleting it:
   - succeeds;
   - un-parks the thread;
   - keeps the request, with `proxied_site_id` null;
   - marks the key revoked.

   Also a test that walks the catalog: no foreign key reachable from `machine` through cascades
   is `NO ACTION` or `RESTRICT`. That catches the next table someone adds.

Spec files: `service/src/machines/machines.spec.md`, `service/src/db/db.spec.md`, migrations
spec, `service/src/personal-data/personal-data.spec.md`, `service/src/browser/browser.spec.md`.

## Workaround until deployed

None from the product. The old machine stays listed; it cannot connect, because the reinstalled
daemon is a new machine, so it is harmless apart from the clutter.
