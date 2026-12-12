# Phase 3 · One active URL per verified app

[Plan](implementation-spec.md) · [Previous phase](phase-2-app-identity.md) · [Optional next phase](phase-4-registration.md)

## Outcome

Concurrent opens from the agent, web and mobile return the same active web view
for the same verified app on a machine. A different app keeps its own origin
even when the port matches. This phase depends on enforced identity for both
HTTP and WebSocket connections.

## Reuse and reopening

- Resolve the owned endpoint and verify the current app binding before looking up
  its canonical view. Preserve the actual routing destination. Never overwrite
  `target_host` in response to another open. Require proof of equivalent service
  on both addresses, including host-dependent routing, before collapsing them.
- Enforce one active canonical view per owner, machine and verified app with a
  partial unique index. Use a transaction and conflict handling to return the
  winning row after rechecking the binding and active base domain. Preserve each
  thread's selected path. Keep ambiguous endpoints separate.
- Keep the advanced host choice. Resolve ordinary opens to an existing active
  verified view where possible. If only a disabled view exists, show an explicit
  owner action. Require fresh proof of the same app and an eligible hostname
  before reusing its URL. A retired duplicate hostname is permanently ineligible.
  An agent cannot re-enable a disabled view.
- Disabling or retiring a site invalidates grants, sessions, shares and key
  authority tied to it. Reopening issues a fresh viewer grant. Never restore
  revoked links or keys. Apply these rules to every management route.

## Migration

1. **Measure first.** The earlier production query failed to connect. Run an
   authorized read-only aggregate by owner, machine, port, host, enabled state
   and base domain. Count duplicate thread attachments, live links, keys and
   pending requests. Record totals without tokens or application paths.
2. **Classify.** Rehearse on a disposable copy. Use proven identity and
   continuity for each candidate. Port equality and a single current observation
   cannot establish historical equivalence. Leave unresolved records separate
   and subject to Phase 2 review. Never promote a disabled or expired row.
3. **Pick a survivor.** Choose the oldest eligible enabled view on the current
   base domain, breaking ties by site ID. Keep its hostname and valid permissions.
   If none qualifies, require explicit owner action. Record the mapping and
   planned effects before changing data.
4. **Resolve attachments.** For each thread and survivor, retain one attachment.
   Preserve the most recently selected path and timestamp, breaking ties by
   original site ID. Resolve collisions before updating the
   [composite primary key](../../service/src/db/schema.ts). Keep owner, machine
   and grant checks. Skip attachments whose destination cannot be established.
5. **Retire duplicates.** Close streams, revoke links and sessions, invalidate
   grants, cancel pending handoffs and deny keys bound to retiring sites. Keep
   original data-request definitions, hashes, audit records and site IDs for
   history. Do not move tokens, credentials or signed approvals to the survivor.
   Return an unavailable page on retired hosts. Avoid permanent aliases and
   redirects. Tell owners which bookmarks, links and approvals need replacing.
6. **Enforce uniqueness.** Coordinate a pause in conflicting writes, recheck
   generations under lock, apply the migration and compare results with the
   rehearsal. Keep app-wide disclosure, suspension and revocation conservative
   where the service still lacks proof. Resume writes after verification.

## Tests and rollout

- [ ] Race opening the same verified app from the UI and agent, with different
      paths. Confirm a single active URL. Exercise distinct IPv4 and IPv6 apps
      on one port and a hostname that selects a different virtual host.
- [ ] Test explicit reopen, agent attempts, retired duplicates, changed apps,
      expired rows, prior base domains and owner isolation.
- [ ] Rehearse duplicate attachments within a thread, active and disabled rows,
      concurrent identity changes, live guests and pending key decisions.
      Verify counts, references, audit history and a second run with no changes.
- [ ] Check old message links and bookmarks on web and mobile. Verify old
      hosts cannot deliver content or forward browser credentials.

Deploy the migration and matching service together, coordinate web and mobile
handling of retired URLs, and publish the affected-owner summary. If checks
fail, pause consolidation and keep affected views unavailable. Repair forward
without reviving old grants. Update the [origin reuse plan](../proxy-origin-links.md)
and [sharing design](../../design/web-view-sharing.md) when behaviour changes.

## Implemented migration boundary

No row predating 0091 has a binding. The survivor set for historical aliases
is empty. The migration deliberately leaves all attachments, decisions and
hashes addressed by their original IDs. Rewriting even the oldest attachment
would silently assert an equivalence that cannot be established. New enrollment
serializes on the owner, and unique indexes enforce one current app per exact
endpoint and one active site per app. A thread attachment keeps its own
selected path. [Inventory and rollout](implementation-spec.md#enrollment-and-cutover)
describe the measured local counts and outstanding production checks.
