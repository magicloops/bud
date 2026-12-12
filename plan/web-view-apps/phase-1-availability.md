# Phase 1 · Report availability

[Plan](implementation-spec.md) · [Previous phase](phase-0-connection-verification.md) · [Next phase](phase-2-app-identity.md)

## Outcome

Bud shows the owner and agent which saved endpoints are listening. Keep the
existing host-specific routing, URL reuse and sharing policies in this phase.
Leave disabled sites disabled. Do not merge addresses, auto-reload an iframe
on a listener change or infer application identity from a successful connection.

## Watch contract

- Add the `listeners` capability to `hello`. The service sends
  `listener_watch` with a fresh `watch_id` and the complete set of
  `{ target_host, target_port }` entries whenever the set or connection changes.
  Choose enabled, owned web views only. Deduplicate exact endpoints. Cap the
  set at 32 per machine, prioritizing shared and active views, then most
  recently used. Mark any omitted entries unknown.
- The daemon replaces the old watch, validates the loopback allowlist and
  bounds concurrency, timeouts and reporting costs using the Phase 0 results.
  Watch only requested endpoints. Report IPv4 and IPv6 separately where
  relevant. An answer on IPv6 says nothing about an IPv4-only target.
- Send `listener_status` with `watch_id`, a monotonic `sequence`, snapshot
  or delta indication, and per-endpoint observations. Send a full snapshot on
  each new watch and periodically thereafter, with changes in between. Define
  the check interval, snapshot interval and freshness timeout together in
  [the protocol](../../docs/proto.md) using the Phase 0 measurements.
- Accept only the current machine connection, watch and increasing sequence.
  Reject unrequested endpoints. On a sequence gap request a fresh snapshot.
  Mark affected entries unknown until reconciled. Expire observations using
  service receipt time. On disconnect, service restart, failed observation,
  missing capability or stale report, show unknown. A partial delta cannot
  refresh unrelated observations.

## Inventory and product

1. Persist observations by owner, machine and exact endpoint. Include freshness,
   state change time, last listening time and confirmed stopped duration. Keep
   the app association unset until Phase 2. Preserve existing site IDs, grants,
   selected paths and the conservative `inSameApp` checks.
2. Expose `running`, `stopped` or `unknown` on authorized site lists and
   `web_view.open` and list results. A running listener may still reject HTTP
   or WebSocket requests. Both edges can report `LOCAL_CONNECT_FAILED` for
   other failures. Keep those errors separate from stopped state.
3. Refresh the authorized list while the pane is open. Start with polling,
   cancel it on unmount or scope change and discard stale responses. Coordinate
   the same state presentation with mobile where it lists sites.
4. Show running apps first, unknown explicitly, and dim stopped entries in a
   collapsible section. Keep the selected view visible with Retry. Offer a
   fresh open when it returns. Keep the host choice available. A guest whose
   target is confirmed stopped gets the generic unavailable page before
   opening a stream. Avoid consuming a limited link on a known stopped target.
5. Count only intervals covered by fresh stopped observations for the same
   endpoint. Pause across observation gaps and offline time, reset on running.
   Disable after 30 confirmed stopped days through the normal revocation path.
   Recheck state under lock so a concurrent restart cannot retire a live site.
   Guest activity cannot extend this clock or a share's absolute expiry.

## Rollout and validation

Ship the additive inventory migration and service first, then web and daemon.
Keep the existing site expiry as an upper bound until Phase 2 can verify
continuity. During this phase the 30-day rule can retire a site earlier.
Expired sites must stay expired until explicitly reopened. Never let a
listener report extend access to an unverified site.

- [x] Test loopback families, cancellation, sequence gaps, stale samples,
      missing capability, watch bounds and the 33rd entry.
- [x] Reject superseded trackers. Test owner isolation and refusal after a
      thread loses the grant.
- [x] Verify offline pause, reset on running, one-use link protection,
      retirement and a restart arriving during retirement.
- [x] Check selector ordering, active selection and explicit Retry.
- [ ] Run the [manual checks](../init-auth/validation-checklist.md#web-view-availability)
      with two owners, a physical mobile device and a Linux machine. Include
      a failed WebSocket upgrade on a running site and inspect agent output.

**Exit** — Availability is useful without identity support. No observation
can retarget a site, revive access or widen the trusted cohort.

## Implementation and rollout record

Apply [0090_web_view_listener.sql](../../service/drizzle/migrations/0090_web_view_listener.sql)
after 0089, then deploy service and web, then restart machines on a daemon
advertising `listeners`. The wire contract is
[documented here](../../docs/proto.md#web-view-listener-availability).
An older daemon remains unknown. The service never restores current state
from stored observations.

Local verification on macOS arm64 used Node 22.23.5 and Rust 1.100.1.
The daemon library suite, WebSocket and gRPC proxy smoke scripts, database
tests, focused web render tests and both TypeScript checks passed. See
[validation notes](../../debug/web-view-listener-state.md). Physical mobile
validation and Linux execution remain outstanding. The mobile app lives
outside this checkout.
