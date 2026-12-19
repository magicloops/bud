# proxy

Browser-facing localhost proxy runtime for Phase 4 of the daemon network upgrade and the product web-proxy gateway.

## Purpose

This folder owns service-side localhost proxy sessions, durable product proxied-site helpers, the HTTP streaming bridge with bounded request-body support, and the product WebSocket proxy bridge used by local-dev HMR. Browser-created proxy sessions are user-owned, Bud-scoped, short-lived, localhost-only, revocable, auditable, and fail closed unless the Bud has an active data-plane carrier with localhost proxy support. Product proxied sites are longer-lived owner-private resources with generated endpoint hosts and cookie-backed viewer access.

## Files

### `proxy-session.ts`

Proxy session helpers and route-facing contracts.

- validates proxy targets as loopback `localhost`, `127.0.0.1`, or `::1`
- normalizes allowed methods, defaulting to the Phase 4a common method set
- resolves whether the Bud has an active WebSocket/HTTP2 data-plane carrier with `localhost_http_proxy` negotiated
- resolves whether the Bud has an active WebSocket-capable carrier with `localhost_websocket_proxy` negotiated
- creates owned `proxy_session` rows with TTL, audit correlation id, display metadata, and transport degraded state
- records `proxy.session_create` and `proxy.session_revoke` audit events
- reads and lists sessions with SQL owner filters
- serializes the stable browser REST response shape, including carrier health, candidate transports, and selection reason for operator debugging

`pathForRecords` and `subprotocolsForRecords`: what a proxied request's URL and
a WebSocket's subprotocols may leave in `bud_operation` and `audit_event`. The
path and whether there was a query; a count and whether one was chosen. The
query, fragment and subprotocol values are the app's own data (tokens, invitation
codes) and are forwarded to the machine, never stored. Used by both edges and by
the site-created audit event.

### `proxied-site.ts`

Product web-proxy resource helpers and route-facing contracts.

- validates product proxy targets as `127.0.0.1`, `::1`, or exact `localhost`
- reuses a single live view for a port-only open, defaulting to `localhost` for creation
- allocates generated-friendly endpoint hosts beneath the configured proxy base domain
- creates or reuses owned durable `proxied_site` rows with soft TTL renewal metadata
- reads, lists, updates, disables, attaches, and detaches proxied sites with SQL owner filters
- creates short-lived one-time viewer grants and hashed endpoint-host viewer sessions
- builds host-only `HttpOnly` viewer cookies with 7-day max age and roughly 1-day Better Auth refresh checks
- resolves proxy gateway endpoint hosts from direct `Host` headers or trusted
  edge-forwarded `x-forwarded-host`, requiring `PROXY_EDGE_SECRET` before
  trusting the forwarded path
- serializes the stable product response shape consumed by the web view tab and terminal CLI, including separate HTTP proxy and WebSocket/HMR transport readiness
- closes active proxied WebSocket runtime sessions when a durable proxied site is disabled
- `revokeSitesShares`: revokes the share links of the owner's sites (or of every
  site on a machine) and their guest sessions, in the transaction that disables
  the sites or deletes the machine. Disabling a site (`disableAuthorizedProxiedSite`,
  or `updateAuthorizedProxiedSite` with `enabled: false`) calls it with reason
  `site_disabled`, and ends the guests' open responses and the site's WebSockets
  as soon as the transaction commits, before the audit row is written
- renewing a site that has expired (`createOrReuseProxiedSite` reusing it, or
  `updateAuthorizedProxiedSite` with `enabled: true`) first revokes its share
  links with reason `site_expired`, with the site row locked: an expired site's
  links do not work, and opening the port again, perhaps for another project,
  does not bring its old guests back
- exports `hashToken`, `randomToken`, `gatewayOrigin` and `hasTrustedProxyEdgeSecret`
  for the share links

### `proxied-site-share.ts`

Share links for web views ([plan](../../../plan/web-view-sharing/implementation-spec.md)):
someone without an account opens one web view through a link the owner made.

- the site stays `private_owner`; a share (`proxied_site_share`) is an extra
  credential on it, and a guest (`proxied_site_guest_session`) is a separate
  session that nothing resolving a viewer can mistake for an owner
- `createShare`: in one transaction, takes the owner's personal-data lock (the
  `data_owner_state` row that approving an app key takes), locks the open site
  (its machine not deleted), enforces the per-owner cap of live shares, checks
  that the owner's acknowledgement names exactly the app keys the site's app holds
  (`siteDataAccess`, `sameKeys`), sets the expiry (`shareExpiry`: 24 hours by
  default, 1 hour to 30 days, or null for a link that never expires), and
  audits `proxied_site.share_created`. A link works once unless the owner chooses
  more uses (`max_sessions`, null for no limit). The token is returned once, in
  the link `https://<endpoint host>/__bud/share#<token>`
- the app, not the web view, is what has personal data and is shared: a machine
  can have several web views of one local app (the same machine and port, under
  any loopback name), and a guest of any of them reaches the same backend. So
  `siteDataAccess`, `suspendSiteShares` and `siteHasLiveShare` cover every web
  view of the site's app (`inSameApp`)
- the owner's lock orders a share against a key approval: `createShare` and
  `confirmShare` take it before reading the app's keys, and `AppKeys.decide`
  holds it while it adds the key and pauses shares. A key approved at the same
  moment is either in what the owner acknowledged or pauses the share
- `listShares`: every share that can still be revoked (not revoked, not past its
  expiry), then the newest 50 that have ended, with the count of the first; a
  link that still works is never pushed out of the list by newer history.
  `getShare`, `serializeShare` (no token), `shareState`
- `shareLandingPath`: where a link takes a guest. A path stored on the share when
  it is made (`landing_path`, default `/`), with any query or fragment dropped and
  never under `/__bud`. `acceptShare` redirects there, not to the site's default
  path: that one can be changed afterwards, by an agent too, and can carry a
  token in its query
- `otherSharedWebViews`: the owner's other web views of the same app (same
  machine and port) with links that still work, with their counts. Revoking one
  web view's links leaves those
- `revokeShares` (one of a site's, all of them, or with `everyWebView` all of them
  on every web view of the same app; audited per share with its own site, and
  `scope: "app"` for the last), `confirmShare` (resume a paused share
  after re-acknowledging), `suspendSiteShares` (called when an app key is
  approved for the app), each audited; the guests' open responses and WebSockets
  are ended after commit (`endGuestStreams`)
- `peekShare` (label and state for the landing page; uses nothing up) and
  `acceptShare`: locks the open site, then one statement counts the use only
  while uses remain, so two browsers racing on a link that works once cannot both
  get in; then a guest session and `proxied_site.share_session_created`
- lock order, everywhere: the owner's lock, then the site, then its shares.
  Using a link, disabling a site and renewing an expired one all take the site
  before a share, so none of them can deadlock with another
- `resolveGuestSession`: one query joining the guest session to its share, for
  this site and the site's owner; returns the share's expiry; writes
  `last_seen_at`/`last_used_at` at most once a minute
- `guestSessionLive`: whether a session resolved a moment ago is still let in
  (its share not revoked, paused or expired, the site open). Read by a response
  or WebSocket once it is tracked in `guest-streams.ts`
- `buildGuestCookie`: `bud_proxy_guest` (`__Host-` on https), host-only,
  `HttpOnly`, `SameSite=Lax`, ending with the share. Covered by the reserved
  `bud_proxy_` cookie prefix, so it never reaches the app
- `userAgentFamily`: "Safari on iPhone" for the owner's list; the user agent itself is never stored
- `siteHasLiveShare`: for tagging app reads "while shared"

### `guest-streams.ts`

What guests have open through a share right now, in memory: proxied HTTP
responses and WebSockets, each with the way to end it. `endGuestStreams` ends
them when the share is revoked or paused, or its site disabled, after the change
is committed. Whoever opens a stream tracks it here first and only then reads
`guestSessionLive`: a share ended before that read is seen by it, and one ended
after is ended here, so a stream being set up cannot slip past a revocation.

### `proxy-accessor.ts`

`ProxyAccessor`: who a proxied-site request is for, the owner (through a viewer
session) or a guest (through a share). `accessorStamp` gives the stamps: rows are
stamped with the site's owner either way; audit events carry `user_id` only for
the owner, and a guest's carry `actor: "guest"`, `share_id` and `guest_session_id`.

`GuestStreamGuard`: what ends a guest's open response or WebSocket before the
guest closes it. It carries the share's expiry, tracks the stream in
`guest-streams.ts`, asks whether the guest is still let in, and counts delivered
bytes against the share's daily cap. It is a required part of the guest accessor,
so nothing can proxy for a guest without it. The gateway route builds it; the
owner's streams have none.

### `guest-limits.ts`

What a share's guests can make the owner's machine do, checked before any daemon
work. In memory (the gateway is one service process): requests per guest session
and per share per minute, concurrent streams per share, and link attempts per
client address. Response bytes per share per UTC day are counted in memory,
written to `proxied_site_share_usage` every minute and at shutdown
(`startGuestUsageFlush`/`stopGuestUsageFlush`, from `server.ts`), and read back
after a restart. The stored row is the total: each flush adds what this process
delivered and takes the stored total back, so several processes serving one
share agree within a minute (the other limits are per process). Flushes run one
at a time, so the timer's and the one at shutdown never store the same bytes
twice, and a failed write keeps its bytes for the next. Bytes being written
still count against the cap until the write returns, so a flush never gives a
share at its cap room again. The first read of a day's stored total takes its
turn with the flushes and never runs during one, so bytes a flush has just
stored are not counted twice. Bytes are kept per share
and UTC day: a stream open across midnight counts each day's bytes to that day,
and a past day's entry stays until it is stored. The daily cap is checked at admission and again as each
response chunk or WebSocket message is delivered (`countBytes`): a response ends
at the chunk that takes the share over, and a WebSocket after the message that does. `guestClientIp` trusts `cf-connecting-ip` only with the edge
secret. Limits come from `PROXY_GUEST_*`/`PROXY_SHARE_*` settings.

### `guest-pages.ts`

The pages a guest sees from Bud itself: the share landing page (reads the token
from the link's fragment, so a link preview can't use it; nonce CSP, no external
resources) and the error pages ("no longer works", "not available right now",
"too many requests"). They never name the owner or the machine, nor say why a
link stopped working. All carry `no-store`, `no-referrer`, `noindex` and
`frame-ancestors 'none'`. `wantsHtml` tells navigations from fetches.

### `proxy-edge.ts`

Browser-facing proxy edge implementation.

- authorizes an owned proxy session before opening daemon work
- supports `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, and `OPTIONS`
  over the selected carrier's control and data sides
- buffers request bodies under `PROXY_SESSION_MAX_REQUEST_BODY_BYTES`, sends
  `request_body_bytes` on `proxy_open`, and forwards body bytes as same-stream
  `stream_data` frames before waiting for daemon accept/reject
- creates durable `bud_operation` and `bud_stream` rows for each request
- enforces per-Bud proxy stream concurrency, per-stream idle/TTL limits, max chunk/credit windows, and the service-side proxy response byte ceiling
- sends `proxy_open` metadata over the selected carrier's control side
- forwards endpoint-host local-app cookies for durable proxied-site requests
  after stripping proxy viewer and reserved Bud proxy cookies; raw `/api/proxy`
  sessions continue to omit cookies
- streams daemon response chunks into the Fastify reply body
- filters daemon `proxy_open_result.set_cookies` before browser emission,
  stripping `Domain`, enforcing cookie caps, and rejecting reserved proxy
  cookie names/prefixes
- maps daemon open rejection, timeout, transport loss, and client close to typed HTTP/durable states
- fails and resets durable state when carrier send throws or when an accepted daemon open-result omits the required HTTP status code
- records stream-open and service/daemon denial audit events with selected carrier metadata
- sanitizes request and response headers
- also opens durable `proxied_site` requests by adapting the product resource into the existing daemon `proxy_open` stream contract
- proxied-site requests take a `ProxyAccessor` (owner or guest) instead of a
  viewer, and an optional `sendError` that replaces the JSON error responses (a
  guest's HTML pages). Thread proxy sessions (`openProxyEdgeStream`) still take a
  viewer
- the operation and audit rows carry `pathForRecords`: the path and `has_query`,
  never the query itself, which is the app's data. The machine is sent the full path
- `browserGone`: whether the browser's connection has already closed. Its close is
  emitted once, so the edge checks before asking the machine to open anything, and
  listens for the close from setup on, not only once the response has started. A
  browser that left opens nothing on the machine, and its rows end `canceled`/`reset`
- a reset the service makes (idle, TTL, a share ended or over its bytes) closes
  the response in the tick it is asked for, once, and sends the machine its reset;
  the stream and operation rows are settled next (`reset`; `rejected` or `failed`
  by the state the operation was in), and the audit event last, so a slow audit
  write cannot leave a closed stream recorded as open. Nothing more reaches the browser
  while they are
- for a guest (the accessor's guard): tracks the response and then asks whether the guest is still let
  in, before the machine is asked to open anything (401 if not); resets the
  response when the share is revoked or paused, when it expires (the stream TTL
  timer fires at the share's expiry if that is sooner), or when it goes over its
  daily bytes
- sets the cache policy of every proxied response itself
  (`privateCacheControl`): `private, no-cache`, or `private, no-store` when the
  app said `no-store`. What a web view serves is for whoever holds its cookie, so
  nothing between the gateway and the browser may store it, and the browser asks
  the gateway before reusing a copy. An app's `public, max-age=…` is not passed on

### `proxy-runtime.ts`

In-memory bridge between daemon `proxy_open_result` / generic stream frames and one active HTTP response.

- waits for daemon accept/reject
- preserves out-of-band `set_cookies` arrays on accepted HTTP opens so the
  edge can emit multi-valued `Set-Cookie` headers without comma-joining
- writes `stream_data` chunks to a `PassThrough`
- enforces the configured service-side max received byte count before forwarding chunks to the browser
- reports each chunk's size to an optional `onData` (the edge counts a guest's daily bytes there)
- turns reset/close frames into HTTP stream completion or failure
- deletes the runtime registration when the stream closes or resets

### `proxy-ws-edge.ts`

Browser-facing endpoint-host WebSocket bridge for durable proxied sites.

- validates proxy-domain viewer auth before daemon work allocation
- selects the `localhost_websocket_proxy` carrier family
- enforces per-site and per-Bud active WebSocket limits plus open and idle timeouts
- creates durable `bud_operation` / `bud_stream` rows for accepted upgrade work
- sends `proxy_ws_open` to Bud and bridges browser text/binary frames through `proxy_ws_message`
- buffers a small bounded set of browser messages that arrive after browser upgrade but before Bud accepts the local WebSocket open
- propagates browser, daemon, service-timeout, and transport-loss closes through typed `proxy_ws_close` / `proxy_ws_error` behavior
- closes active browser/daemon WebSockets when the durable site expires during an
  open connection, or a guest's share does, whichever comes first
- cleans up active runtime state and durable `proxied_site.active_stream_id` on close/reset
- registers the socket's runtime session before any of its setup writes, in the
  same tick as the per-site, per-machine and per-share connection counts: upgrades
  arriving together cannot all pass a limit, and the socket can be closed from
  then on. Nothing is sent to the machine about a socket it was never asked to open
- takes a `ProxyAccessor`; a guest's socket (the accessor's guard) is tagged with
  its share, tracked in `guest-streams.ts`, and after its setup writes asks
  whether the guest is still let in before the machine is asked to open anything
- the operation and audit rows carry `pathForRecords` and `subprotocolsForRecords`:
  the path and `has_query`, how many subprotocols were offered and whether one
  was chosen. Never the query or a subprotocol's value: apps pass credentials in both
- returns at once for a socket that is no longer open (the browser left during the
  gateway's admission): nothing is registered, counted or opened on the machine
- every row change asks only for transitions the stored state allows
  (`failOperation`, `succeedOperation`, `closeStream` of `DaemonStateStore`), so
  a close at any point of the handshake ends the rows; a socket closed while its
  open was being recorded is not started
- a socket closed during setup is not written as the site's `active_stream_id`
  (a newer socket may hold it), and clears its own id again in case it closed
  during that write
- settles the durable operation and stream rows for every close the service
  makes, through the runtime's `onServiceClose`: its own (expiry, timeouts, a
  share ended), the runtime's (a share over its daily bytes, a message too large)
  and those made from outside (the site disabled)

### `proxy-ws-runtime.ts`

In-memory runtime for active proxied WebSocket sessions.

- tracks active sessions by `ws_session_id`
- waits for daemon `proxy_ws_open_result`
- forwards daemon `proxy_ws_message`, `proxy_ws_close`, and `proxy_ws_error` frames to browser sockets
- forwards browser messages/closes to daemon proxy WebSocket frames
- enforces the configured proxied WebSocket message-size ceiling
- exposes per-site and per-Bud active counts for gateway limits
- exposes service-side helpers to close all active sessions for a disabled/expired site or Bud-level transport loss
- tags a guest's session with its `shareId` and counts sessions by share
  (`countActiveProxyWebSocketRuntimeSessionsForShare`)
- `countBytes`: counts each message to a guest's browser against the share's
  daily bytes; the message that takes it over is delivered and the socket closes
- `onServiceClose` hook: called for every `closeFromService`, whoever made it,
  including a browser message the machine's transport refuses

### `proxy-session.test.ts`

Focused unit coverage for target validation, method normalization, carrier-neutral transport readiness checks, and selected-carrier health metadata.

### `proxied-site.test.ts`

Focused unit coverage for product target/path validation, endpoint host
generation, trusted forwarded-host gateway resolution, viewer cookie parsing,
and local HTTP versus hosted HTTPS viewer cookie attributes.

### `proxy-runtime.test.ts`

Focused unit coverage for open-result delivery and response-body chunk handling.

### `proxy-edge.test.ts`

Focused unit coverage for proxy request body extraction, request-body error
handling before daemon work allocation, endpoint-host request-cookie filtering,
response `Set-Cookie` filtering/caps, durable HTTP proxied-site stream
cleanup when the selected data-plane carrier resets after open, and a guest's
open response: revoked while its audit write never finishes, it closes in the
same tick, once, and delivers nothing more; over its daily bytes, it ends at that
chunk with one reset. Both assert the stored rows end `failed` and `reset`
under the store's own transition rules, and that the stored operation and audit
records hold the path without its query while the machine gets it whole. A
browser that left before the machine was asked opens nothing there.

### `proxied-site-share.test.ts`

Expiry, acknowledgement matching, browser families and share states; and, with
`BUD_DATA_DB_TEST=1`, the lifecycle on PostgreSQL: a link that works once admits
exactly one of three racing browsers, guest sessions reach only their site,
revoke, expiry, the list of revocable shares, the acknowledgement for an app with
a key, a share made while a key is being approved (it waits for the owner's lock
and is refused), a link used while the site is locked (the use waits, and the share's row can still be locked `FOR UPDATE NOWAIT`: the
site is taken first), a
second web view of the same app (same acknowledgement, paused
together, counted as shared), pausing and resuming, an expired site opened again
(its links revoked), the end of shares with the site and the machine, a link's
landing path (query and fragment dropped, kept when the site's default path
changes, Bud's own pages and off-site paths refused), and another web view of the
same app (listed with its count, left by "revoke all" on one web view, ended by
revoking for the app, no other app's or owner's links touched).

### `guest-limits.test.ts`

Request windows, stream slots, daily bytes across a restart and midnight,
between two processes serving one share, under overlapping flushes (stored
once), across midnight with bytes pending on both days, after a failed write,
a share at its cap staying capped while a write is held open, and the first
check of a day made between a flush's commit and its answer;
and the client address trusting Cloudflare only with the edge secret.

### `proxy-ws-edge.test.ts`

The stored operation and stream rows of a proxied WebSocket end in a terminal
state however it closes: closed by the machine (`succeeded`/`closed`), and for a
guest revoked after open, over its daily bytes, revoked before the machine
answered (`rejected`), and revoked while the open is being recorded; a message
the transport refuses (`failed`/`reset`); and a browser that leaves during setup,
which is not left as the site's active stream and does not take it from a
socket opened meanwhile; a socket already closed at entry (nothing registered);
and the stored records holding no query or subprotocol value. Uses
`durable-state-fake.ts`.

### `durable-state-fake.ts`

Test helper (`mockDurableState`): the operation and stream rows in memory under
`DaemonStateStore`'s own transition rules. A transition the store would refuse
throws and is recorded in `refused`, where a plain stub would hide it. `records`
holds everything given to the operation and audit tables. Used by the two edge
tests.

### `proxy-ws-runtime.test.ts`

Focused unit coverage for proxied WebSocket text/binary forwarding, daemon
open/close dispatch, oversized browser-frame rejection, and active-session
cleanup helpers used by disabled/expired sites and Bud-level transport loss.

## Dependencies

- [../db/db.spec.md](../db/db.spec.md) - `proxy_session`, `proxied_site`, `thread_web_view`, viewer grant/session schema, and audit rows
- [../routes/routes.spec.md](../routes/routes.spec.md) - REST route registration and browser-visible behavior
- [../transport/transport.spec.md](../transport/transport.spec.md) - data-plane carrier selection and stream runtime
- [../../../plan/swappable-transport/phase-1-carrier-neutral-data-plane-runtime.md](../../../plan/swappable-transport/phase-1-carrier-neutral-data-plane-runtime.md) - carrier-neutral runtime sequencing

## TODOs / Technical Debt

<!-- SPEC:TODO -->
- Share links are behind `PROXY_SHARING_ENABLED`, on in production while only test
  users can sign in. `bud.show` must be on the Public Suffix List before sign-ups
  open (`TODO.md`). Guest limits and the registry of guests' open streams are
  in-memory, for the single co-located gateway.
- The share link is exchanged on the web view's own host (`/__bud/share`). A
  guest's browser cannot install a service worker there, but one already in the
  browser (installed during an owner session, for example) still controls that
  page. Moving the exchange to a Bud origin is required before sharing opens to
  people who are not trusted to write the apps they share (`TODO.md`,
  `design/share-link-exchange-origin.md`).
- No test drives a live browser-to-daemon flow: revocation while a WebSocket is
  being set up and expiry during traffic are covered by their parts
  (`guest-streams`, `guestSessionLive`, the runtime), not end to end.
- Later proxy work still needs redirect rewriting, optional streaming uploads
  beyond the bounded-buffer path, WebSocket subprotocol selection parity for
  browsers that require it, and public hardening before broader external
  exposure.

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Stable origin links

`listAuthorizedProxiedSitesForMachine` accepts an optional `targetPort`
for agent checks before launch. SQL matches the owner and machine and
applies the port filter before the limit, across all stored hosts and
states. The browser list is unchanged. A saved port can lead to old traffic
even when the last listener check found nothing. See the
[port selection plan](../../../plan/web-view-apps/phase-2-port-selection.md).

Creation holds a transaction advisory lock per owner, machine and port through
lookup, renewal or insertion. Only enabled private views under the current
`PROXY_BASE_DOMAIN` qualify. Explicit hosts reuse the oldest exact match,
including normal expiry cleanup. If there is no exact match, a live
`localhost` view overlaps with either numeric loopback address and vice
versa. The caller can retry with the existing host or explicitly request
a separate host. The two numeric addresses remain distinct.

An omitted host reuses the sole unexpired view. Multiple live views require
a host. With none, normal localhost renewal or creation applies. Listener
availability never identifies an app. Paths do not affect identity. Existing
URLs, shares and credentials stay on their original rows.
 `resolveAuthorizedProxiedSiteHost` filters exact endpoint hostname and acting owner in SQL; no thread attachment is required. Default path remains an opening preference. Viewer-grant paths preserve query/fragment and reject network-path references, backslashes and control characters to keep redirects on the site origin. Regression tests cover owner predicates, stable reuse and safe deep links. See [plan](../../../plan/proxy-origin-links.md).

## Machine and Bud split (agent architecture phase 2a)

Proxy sessions, proxied sites and their viewer grants and sessions are keyed by machine
(`machine_id`; routes under `/api/machines/:machine_id/…`). A proxy session created with a
`thread_id`, and a thread web view attachment, also require that the thread's Bud holds a
grant to the site's machine. `thread_web_view.machine_id` is the site's machine.

## Web view listener availability

- `listener-state.ts` validates watch membership, family results and frame order. Its owner-scoped current cache expires after 45 seconds.
- `listener-watch.ts` selects at most 32 exact endpoints per authenticated machine and serializes observation writes. After 30 days of confirmed downtime, eligible sites are disabled, their links and sessions revoked and streams closed. Offline gaps do not accrue downtime.
- `listener-watch.test.ts` covers both codecs, invalid and stale frames, isolation, downtime, one-use links, concurrent restart and retirement. Set `BUD_DATA_DB_TEST=1` for local PostgreSQL coverage.
- `serializeProxiedSite` adds `listener_state` for owners and agent tools. `acceptShare` checks the locked site before consuming a link. Requests for known stopped sites skip guest renewal. The existing address and identity policy is unchanged.

## Port sharing and admission

- `proxied-site-share.ts` checks the displayed machine, host and port before
  creating or resuming a link. It checks exact data key acknowledgements
  under the owner lock across same-port aliases. Offline or stopped targets
  roll back link consumption. `guest-pages.ts` invites a retry.
- `proxied-site.ts` consumes viewer grants once under the site lock.
  Disable and renewal after expiry invalidate old viewer grants and sessions.
  The original site and URL can be reused. App key authorization keeps its
  existing site, owner, approval, credential and machine grant checks.
- HTTP and WebSocket edges register cancellation before `recordSiteStream`.
  The existing stream update checks owner, endpoint, site state, expiry
  and machine deletion in SQL. A refused update stops dispatch. Guests
  also require a live share and session. Disable ends open responses and sockets.
- `web-view-fixtures.ts` registers a test HTTP data transport for edge,
  listener and share tests. Both edges test refusal during setup. The
  PostgreSQL tests cover viewer grant races, renewal, re-enable, agent closes,
  alias permissions and indefinite links.

## Web views from a terminal

`proxied-site.ts` shares target selection under a per-machine port lock
between manual creation and [CLI commands](../agent/web-view-cli.ts).
The caller can bind a later open to the admitted site or to the absence
of a site. Attachment changes take a thread lock and advance the revision
at millisecond precision. CLI mutations run with the action receipt in the
same transaction. Disable invalidates viewer access, revokes guest shares
and records the reason. Gateways close local streams after commit.

## Application review

`sharesForApproval` in `proxied-site-share.ts` returns the owner's active
link IDs, labels and site IDs across machine and port aliases. Approval
compares this snapshot and the actual suspended set inside the owner lock.
Scripts have no port association.
