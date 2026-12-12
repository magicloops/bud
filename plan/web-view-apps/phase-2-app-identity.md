# Phase 2 · Enforce app identity

[Plan](implementation-spec.md) · [Previous phase](phase-1-availability.md) · [Next phase](phase-3-consolidation.md)

## Outcome

Each protected open requires a current service authorization and daemon proof
for the actual connection. Preserve access across a restart only where
[Phase 0](phase-0-connection-verification.md) established continuity. Keep
availability and identity as independent facts.

## Binding and enforcement

1. Add `machine_app` with opaque `app_id`, machine, owner, tenant, identity
   state, generation and timestamps. Associate verified endpoint records and
   web views through owner and machine constrained references. Store only the
   minimum evidence needed to compare bindings. Keep the daemon's local
   mapping separate from the service's durable generation counter.
   Persist the approved app and generation on shares, guest sessions, viewer
   grants and viewer sessions. Match both fields and the exact site on every
   use, including the last authorization check before opening a stream.
2. Negotiate a separate `app_identity` capability. Specify how the daemon
   issues and refreshes opaque binding references, including their validity
   after reconnect. A new connection must establish fresh evidence before use.
   Bind the daemon reference to the expected app, generation and endpoint.
   Reject stale reports and never infer a match from the service counter.
3. Carry the expected binding on both `proxy_open` and `proxy_ws_open` for
   protected web views, including owner traffic. Distinguish protected opens
   from ordinary private proxy requests in the wire contract. Missing,
   malformed or stale proof must fail without a fallback to an unbound open.
4. Verify the connection before forwarding headers, cookies, bodies or upgrade
   data. Prevent reuse across bindings. On mismatch or loss of proof, stop
   local forwarding, close affected streams and report a typed error. Recheck
   admission if authorization changes during setup. Give guests a generic
   unavailable response. Keep machine details out of guest errors.

## Access decisions

| Observation | Owner | Guest |
|---|---|---|
| Verified same app and current generation | Open with valid viewer grant or session | Allow only with a live, matching share and session |
| Confirmed stopped | Show stopped and Retry | Refuse opens. Retain unexpired permissions pending proof of continuity |
| Unknown, stale or disconnected | Show unknown and offer recheck | Block protected forwarding until fresh verification |
| Different app or continuity cannot be established after replacement | Stop the view and require explicit confirmation on a fresh origin | Suspend existing links, end streams and invalidate old sessions |
| Previously verified, now unverifiable or downgraded | Block the old origin and require review | Suspend immediately. No downgrade to the cohort exception |
| Ordinary unregistered service | Show the exact machine and endpoint | [Port sharing](phase-5-port-sharing.md) with explicit owner consent, including no expiry. Restricted to trusted owners today |

For verified apps, block access while proof is missing. Retry inconclusive
probes with bounded timeouts. A confirmed mismatch or removed registration
requires suspension. Record that decision even if the watch is superseded
while the database write is pending. Reconnecting or restoring capabilities
alone cannot clear it. See the [Phase 5 validation record](phase-5-port-sharing.md#implementation-record).

## Atomic transitions and consent

- Serialize identity changes, key decisions and share mutations with the
  existing owner lock. Define and test one lock order for owner, app, site,
  share and session rows. Compare expected generation and binding in the
  transaction. Handle repeated reports idempotently. Ignore stale decisions.
- On invalidation, advance the generation, record the reason, suspend affected
  shares across all views, invalidate viewer grants and sessions, revoke guest
  sessions and block old keys in the same transaction. End open HTTP responses
  and WebSockets immediately after commit. Fence pending opens on both sides.
  Preserve expiry, use counts and audit history.
- The owner sees the old and proposed app, machine, endpoint and reason in
  Bud before any new content loads. Confirmation must name the exact proposed
  binding and generation shown. Reject a stale form and refresh it if either
  changes. An agent action, reload or watcher report cannot confirm.
- Allocate a fresh hostname for a replacement. Retire the previous hostname
  without serving the replacement there. Do not carry local cookies, browser
  storage, service workers, paths or grants into the new app. Mint a fresh
  viewer grant after confirmation. Keep old tabs and bookmarks unavailable.
- Confirming an owner view never authorizes guests. For a different app create
  new links after separate consent. After identity loss old links stay
  suspended. A data-only suspension can be cleared on the current generation
  with the current data-access acknowledgement.

## Personal data

Bind data requests, handoffs and installed keys to the approved app and
generation. Validate at request, decision, retrieval, installation,
[authentication and final release](../../service/src/personal-data/app-keys.ts).
Recheck pending reads under the owner lock. Never accept an old credential
because a site became enabled again. Invalidate pending handoffs and deny
old-generation reads before removing the key from the new app's disclosures.
Retain the old decision and revocation history. Require fresh approval for the
replacement. Preserve conservative disclosure, suspension, app-wide revocation
and “while shared” logging wherever the app relationship remains ambiguous.

## Rollout

Deploy the schema and enforcing service first with protected sharing blocked
until compatible daemon and client versions are present. Coordinate their
upgrade. Existing rows have no proof of which app was originally approved.
Pause unbound shares, invalidate sessions and hold unbound keys for owner
review. Never silently assign historical permissions to the first observed
listener. Treat historical origins with uncertain continuity as retired.
Provide owners with a list of affected sites, keys and links to recreate.

For verified sites with fresh watch coverage, replace the 90-day site expiry
with Phase 1's retirement rule. Apply this consistently to site checks,
grants, guest sessions, stream timers and key authorization. Stop guest-driven
renewal on adoption. Losing a capability cannot restore renewal or re-enable
a disabled site. Remove the legacy renewal path once no sites depend on it.
Keep absolute share and session expiries independent of site retirement.

Keep port sharing limited to the existing trusted cohort until the
[port sharing checks](phase-5-port-sharing.md#validation-and-rollout) pass.
Enforce the same policy
on create, accept, resume, session resolution and stream setup. Verify rollback
with sharing disabled and old credentials still unusable.

## Exit tests

- [ ] Exercise HTTP and WebSocket replacement during admission, connection
      establishment and active streams. Verify no request reaches a mismatched
      peer, all slots release and operation and stream rows settle.
- [ ] Test two apps with identical executable and directory, separate address
      families, a verified restart, unavailable evidence, daemon downgrade,
      reconnect, lost reports and stale binding references.
- [ ] Race consent against another replacement and a key approval. Test both
      suspension reasons together, repeated events and a stale confirmation.
- [ ] Exercise old keys during handoff and between a query and final release.
      Reopening a disabled site cannot restore them.
- [ ] In a real browser verify old cookies, storage and service workers stay
      isolated. Old owner tabs, viewer grants and guest cookies cannot open the
      replacement. Verify an owner-only confirmation leaves sharing paused.
- [ ] Rehearse the transition with existing live, used-up, revoked and expired
      links. Update the [sharing spec](../web-view-sharing/implementation-spec.md)
      and record evidence against the [app binding requirement](../../TODO.md)
      before marking it complete.

## Implementation evidence

See [enrollment and cutover](implementation-spec.md#enrollment-and-cutover).
The two live smoke scripts exercise a temporary dedicated leaf and a different
leaf on the same socket address. HTTP ran on both carriers and the WebSocket
upgrade ran on the carrier that supports it. The mismatched server received
no application requests. The original socket closed. The PostgreSQL tests
exercise competing opens, stale approvals, another owner, invalidated grants,
guest sessions, disable and explicit reopen. Protected authority is bound to
one site, app and generation. Old links stay suspended permanently after
identity loss. Create a new link after reapproval. Browser storage, Linux
and cross-process revocation remain release checks.
