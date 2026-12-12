# Phase 5 · Share an existing service

[Access modes](implementation-spec.md#access-modes) · [Share links](../web-view-sharing/implementation-spec.md)

## Decision

An owner can share a service already running on their machine for as long as
they choose. For example, Claude Code starts Vite on `localhost:5173`. The
owner opens that address in Bud, chooses **Share**, checks the machine and
port and selects **Until revoked**. Claude Code continues to manage Vite.
Bud requires no restart, wrapper, certificate or application changes.

The owner grants access to the exact machine, loopback host and port. The
landing path sets the first page only. Guests can use the entire service,
including forms, APIs and WebSockets. The owner is responsible for what runs
there while the link is active. A new process on that address or a new
backend behind the same Docker forwarder may receive guest traffic.

## Owner experience

- Keep the existing 24-hour default, 1-hour, 7-day and 30-day choices and
  **Until revoked**. Keep **Works once** selected independently. Explain that
  the first browser keeps its session after the single use is consumed.
  Multiple uses or unlimited uses require a separate choice.
- Keep the dialog on the site selected when it opened. Show the machine,
  exact local address, landing path, expiry and allowed uses. Reject creation
  if the target or its verification status changed while the dialog was open.
- Show the port warning before creation and repeat it beside **Until revoked**.
  For example, with unlimited uses and no expiry, show the following text.

  > Anyone with this link can use the whole service at localhost:5173 on
  > Studio Mac, including forms and actions. The link has no time limit.
  > If another service takes this port, guests may reach it too. Revoke the
  > link before reusing the port.

- Show the target and expiry alongside **Revoke** in the owner's list.
  Keep **Revoke all** available. Never show local details to guests.

## Enforcement

1. Keep the deployment switch and trusted owner allowlist for the current
   rollout. Only the authenticated owner can create a link. Derive the
   target from the authorized site on the server. Preserve thread grants,
   tenant and owner stamping, guest attribution and the existing audit trail.
2. Use the existing expiry contract. Omission defaults to 24 hours. Explicit
   `expires_in_seconds: null` stores `expires_at = NULL` for the share and
   guest session. Never impose a hidden time limit on a live link or convert a
   finite link to unlimited. Browser cookie retention, allowed uses, quotas
   and the site's own lifetime remain independent.
3. Refuse traffic while offline or confirmed stopped. A running port can
   serve outstanding links again while the site and share are still valid.
   Never consume a use on a known unavailable endpoint. Losing contact
   must end in-flight streams. Restoring contact grants no new rights.
4. Recheck owner, machine, site, expiry and applicable share, session and
   binding after tracking each HTTP or WebSocket open, before dispatch.
   Revoke, disable, site expiry, retirement and machine removal end access
   including open streams. An expired unverified site gets a fresh origin
   on the next open. Retire old grants, sessions, links, keys and handoffs.
5. Keep app enrollment separate. Never serve an enrolled site through a
   plain port after a failed proof. Persist confirmed mismatches across
   watch changes. Block traffic during inconclusive verification and retry
   before treating a transient failure as a permanent identity change.
6. Port consent grants no Bud personal-data permission. Reserve persistent
   keys and handoffs for verified apps on every request. Preserve
   app-wide disclosure and suspension across aliases during the transition.
   Block a port share that would expose an app with active Bud data access.
   Serialize this check with key approval and stop conflicting shares before
   releasing a key. Acknowledging data access cannot override identity loss.

## Future protections

Consider detecting listener changes locally using the socket, process start
time and container information where available. Keep paths, arguments and
process details on the machine. Report only an opaque instance reference.
Evaluate pausing shares on a restart, missing evidence or disconnect,
requiring owner review before resumption and using a fresh origin and new
links for a replacement. Measure false positives during hot reload and
reconnects. These are future options. They provide no guarantee about a
backend behind a stable listener and impose no maximum link lifetime.

## Validation and rollout

- [ ] Share an externally started HTTP server and a Docker-published port
      without enrollment. Check HTTP, WebSockets and hot reload. Confirm
      the owner sees the reuse warning and a guest sees no machine details.
- [ ] Exercise both link types with omitted, finite and null expiry. Advance
      time past 24 hours and 30 days on a live site. Verify unlimited links
      remain eligible, finite ones expire and single-use limits still apply.
- [ ] Cover offline and stopped targets, reconnect, replacement, cross-owner
      attempts, agent-driven pane changes and stale dialogs. Race revocation,
      disable and expiry against both opens. Old cookies fail on a new site.
- [ ] Verify a changed credential followed by a reconnect stays blocked,
      a transient failure can recover with proof and a port alias cannot
      bypass the data rules. Test on macOS and Linux.
- [ ] Before widening beyond trusted owners, validate these controls, the
      [separate exchange origin](../../design/share-link-exchange-origin.md)
      and public suffix isolation in browsers. Retain the [gateway scaling
      requirements](../../TODO.md#before-more-than-one-gateway-process).

The existing nullable expiry needs no migration. Keep the [0091 and 0092
cutover](implementation-spec.md#enrollment-and-cutover) separate. Those
migrations retire historical unbound views, including links with no expiry.
Publish the impact before deploying. Any future listener evidence needs its own
daemon capability, protocol documentation and platform validation.

## Implementation record

Implemented in the working tree for trusted owners. Keep `PROXY_SHARING_ENABLED`
and `PROXY_UNVERIFIED_SHARE_OWNER_IDS` scoped to that deployment. The ordinary
site retains its rolling 90-day lifetime. A link with no expiry can keep
working indefinitely on a live site. A disabled, retired or expired site
ends access even when the link has no expiry.

Deploy the daemon, service and web from this revision together during the
[coordinated upgrade](implementation-spec.md#enrollment-and-cutover). Restart
the daemon to distinguish probe failures from certificate mismatches. Reload
the web client with the service change. Older dialogs omit `expected_target`
and cannot create or resume links. Existing port links that acknowledged
personal data cannot authorize guests. A registered app needs current proof
for key issuance, approval, delivery, authentication and final data release.
Mobile share creation remains outside this change.

macOS validation covered the two real proxy carriers with an independently
started HTTP server, an indefinite guest link and revocation, followed by
verified requests and certificate replacement. PostgreSQL tests covered
fresh origins, old credentials, stale forms, offline admission, key aliases
and a reconnect during a blocked suspension. Render tests covered consent,
expiry and the data warning. Linux, Docker, real browsers and staging remain
outstanding. See the [validation notes](../../debug/web-view-app-identity.md).
