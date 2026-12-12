# Implementation spec: Share links for web views

Status: phases 1–4 built (2026-12-10), behind `PROXY_SHARING_ENABLED`; phase 5
(validation on staging) not started. Written 2026-12-10.

## Context

- **Design:** [`design/web-view-sharing.md`](../../design/web-view-sharing.md). It compares the
  approaches and records the decisions this spec builds on. This spec is approach B, share
  links that create guest sessions.
- **Earlier plans:**
  - [`plan/web-proxy/phase-7-sharing-gateway-extraction-and-transport.md`](../web-proxy/phase-7-sharing-gateway-extraction-and-transport.md)
    lists the requirements before any non-private mode. Each is met below: owner UI,
    audit, rate limits, a takedown path, noindex, the offline default, and no agent
    sharing.
  - [`design/web-proxy-follow-on-hardening.md`](../../design/web-proxy-follow-on-hardening.md)
    is the hardening plan; its phase H4 covers sharing.
- **Related specs:**
  - `service/src/proxy/proxy.spec.md`, `service/src/routes/routes.spec.md`,
    `service/src/db/db.spec.md`;
  - `service/src/personal-data/personal-data.spec.md` (app keys, the access log);
  - `web/src/components/workbench/workbench.spec.md`;
  - `deploy/cloudflare/cloudflare.spec.md`.

## Objective

An owner can send a link for one of their web views to someone without a Bud account. The
recipient opens it and uses the app, with no sign-in. A link:
- is made only by the owner, in the web client;
- works once by default: one browser;
- expires;
- can be revoked;
- shows the owner whether it was used.

If the app holds an app key, the owner sees what personal data it can read and confirms
before the link is made.

### Target and lifetime

Use the [web view access modes](../web-view-apps/implementation-spec.md#access-modes).
An ordinary share targets the selected machine, loopback host and port.
The service may already be running under another tool. The owner accepts
the risk that a different service can later receive traffic on that port.
An enrolled view always requires proof of the approved app on each connection.
**Both support links with no expiry.** Enrollment and daemon-managed
launches are unnecessary for port sharing.

The [port sharing plan](../web-view-apps/phase-5-port-sharing.md) describes
the implemented dialog, lifecycle fixes, personal-data restrictions and rollout.
The sections below record the original implementation. Current access stays
limited to trusted publishers while the wider release checks are outstanding.

### Decisions

- **The site stays private.** `proxied_site.access_policy` stays `private_owner`. Shares are
  extra credentials on a private site, so app keys keep working.
- **A link works once by default** (`max_sessions = 1`). More uses are an explicit owner
  choice.
- **Expiry** (changed 2026-12-10, after review):
  - 24 hours by default, for every link;
  - 1 hour to 30 days, or never (until revoked), which the dialog warns about;
  - guest use can renew a live ordinary site under its existing policy.
    Verified sites follow the stopped-time retirement rule. Site closure or
    expiry ends access under either policy.
- **Verified apps with app keys** require a stored data-access acknowledgement.
  Approving or widening a key pauses their shares until the owner confirms
  again. Under Phase 5, a port share cannot substitute for this flow.
- **The agent cannot create, list or widen shares.**
- **Passwords and email verification are future modes.** They are not in this spec.
- **The Public Suffix List entry for `bud.show`** is required before sign-ups open
  beyond test users. Sharing is on in production before that (2026-12-10), since only
  test users can sign in and so make links (`TODO.md`). It does not block development or testing.

### Out of scope

- Mobile share creation; the owner can still revoke from web.
- A separate guest domain.
- An `X-Bud-Viewer` header to the app.
- Static publish (approach E).
- Owner-chosen slugs.
- Guest IP storage.

## Acceptance

1. **The owner makes a link and the recipient opens it.**
   - The owner makes a link in the web view pane.
   - Opening it in a fresh browser shows the landing page, and Continue loads the app.
   - HTTP, WebSockets and HMR all work as they do for the owner.
2. **A link works once.** The same link in a second browser shows "already used". Two
   browsers racing on Continue: exactly one gets in.
3. **Revoking ends access at once.** The guest's next request gets the "no longer works"
   page, and their open WebSockets close.
4. **Every way the site ends also ends its shares:**
   - the share's expiry;
   - the site being disabled or expiring;
   - its machine being removed.
5. **Apps with app keys:**
   - Sharing a site whose app holds an app key requires the acknowledgement.
   - Approving a key on a shared site pauses the share: its guests get "not available
     right now" until the owner confirms.
6. **Nothing leaks.** No token or cookie appears in logs, audit rows, tool payloads or
   API responses (except the link, once, to its owner).
7. **No expiry works on either target.** An owner can share an existing HTTP
   service indefinitely without a certificate. A verified app with the same
   expiry still requires proof. Revocation ends open streams for both.
8. **Ownership.** A signed-in non-owner gets 404 on every share route. Unauthenticated
   requests get 401. A guest of site A cannot reach site B.

## Design

### Data model (migration `0087`)

**`proxied_site_share`**

| Column | Type | Notes |
|---|---|---|
| `share_id` | text PK | `pss_<ULID>` |
| `proxied_site_id`, `machine_id`, `created_by_user_id` | text, not null | Composite FK to `proxied_site_app_data_owner_key` (site, machine, owner), `on delete cascade` |
| `tenant_id` | text | |
| `token_hash` | text, unique | sha256 of a 32-byte random token (`randomToken`, base64url) |
| `label` | text, not null | 1–80 chars, who it's for. Shown on the guest page |
| `expires_at` | timestamptz, null | Null: the link never expires (migration `0088`) |
| `max_sessions` | integer | Default 1. Null means no limit (owner choice only) |
| `session_count` | integer, not null | Default 0 |
| `data_access_ack` | jsonb | The key ids the owner confirmed, `[]` when the site had no key. Not versions: a key's `version` changes when the app installs it, while a wider policy is always a new key |
| `suspended_at` | timestamptz | Set when a key is approved or widened after the share was made |
| `revoked_at`, `revoked_reason` | timestamptz, text | Reasons: `owner_revoked`, `site_disabled`, `machine_deleted` |
| `last_used_at` | timestamptz | Last guest request (throttled write, see below) |
| `first_used_at`, `first_used_by` | timestamptz, text | `first_used_by` is a browser and OS family, such as "Safari on iPhone". For the owner's "Opened …" line |
| `created_at`, `updated_at` | timestamptz | |

Checks:
- `max_sessions is null or max_sessions between 1 and 100`;
- `session_count >= 0`;
- `char_length(label) between 1 and 80`.

Indexes: `(proxied_site_id, revoked_at)` and `(created_by_user_id, created_at)`.

**`proxied_site_guest_session`**

| Column | Type | Notes |
|---|---|---|
| `guest_session_id` | text PK | `psg_<ULID>` |
| `share_id` | text, not null | FK to the share, cascade |
| `proxied_site_id`, `created_by_user_id` | text, not null | Denormalized for the gateway's single query. Must equal the share's (enforced in the insert) |
| `token_hash` | text, unique | |
| `expires_at` | timestamptz, null | Equal to the share's `expires_at` at creation |
| `revoked_at` | timestamptz | |
| `user_agent_family` | text | |
| `last_seen_at`, `created_at` | timestamptz | |

**`data_access_log`:** add `while_shared boolean not null default false`. See the
app-key section.

Generate with `pnpm db:generate`. Apply locally with `db:push`, or as the exact SQL.
Update `db.spec.md` and the migrations spec.

### Accessor: who is making a proxy request

Today `openProxiedSiteEdgeStream` and `openProxiedSiteWebSocketEdge` take a `viewer` and
stamp `viewer.userId` on operations, streams and audit events (`proxy-edge.ts`,
`proxy-ws-edge.ts`). Replace that parameter with:

```ts
type ProxyAccessor =
  | { kind: "owner"; ownerUserId: string; viewer: Viewer }
  | { kind: "guest"; ownerUserId: string; shareId: string; guestSessionId: string };
```

- **Rows** are stamped with `ownerUserId` (`created_by_user_id`), which is the site's owner
  in both cases.
- **Audit events** carry `user_id` = the owner for owner requests, and null for guests. A
  guest's `event_data` gets `actor: "guest"`, `share_id` and `guest_session_id`.
- **No other behavior** branches on the kind, except the limits below.

### Owner API (`service/src/routes/proxied-site-shares.ts`, new)

Every route:
- resolves the viewer with `requireViewer` and the site with `getAuthorizedProxiedSite`;
- returns 404 for anyone else's site;
- is refused while `config.proxySharingEnabled` is off (see Rollout).

| Route | Body / result |
|---|---|
| `GET /api/proxied-sites/:id/shares` | `{ shares: [...], data_access: [...] }`. Shares without tokens: `share_id`, `label`, `state` (`active`, `used_up`, `suspended`, `expired`, `revoked`), `expires_at`, `max_sessions`, `session_count`, `first_used_at`, `first_used_by`, `last_used_at`. `data_access` is the site's active app keys with their policy summary, for the dialog |
| `POST /api/proxied-sites/:id/shares` | `{ expected_target, label, expires_in_seconds?, max_sessions?, data_access_ack?, landing_path? }` → `{ share, link }`. `expires_in_seconds: null` means the link never expires. `link` is returned only here |
| `POST /api/proxied-sites/:id/shares/:share_id/confirm` | `{ expected_target, data_access_ack }` resumes a suspended share |
| `DELETE /api/proxied-sites/:id/shares/:share_id` | Revokes one share |
| `DELETE /api/proxied-sites/:id/shares` | Revokes all of the site's shares |

Create and confirm require `expected_target` containing the original
`machine_id`, `target_host`, `target_port`, `app_id` and `generation`. The
last two are null for a port. Compare these fields against the authorized
site and repeat the check under lock. A stale target returns 409. The list
includes the owner's `machine_name` for display. A port with access to Bud
personal data cannot be shared even with an acknowledgement.

**Create** runs in one transaction:
- It refuses a site that isn't openable (409 `proxied_site_disabled` or `_expired`), or an
  owner with 50 active shares (`PROXY_SHARE_MAX_ACTIVE_PER_OWNER`; 429 `share_limit`).
- It defaults an omitted expiry to 24 hours and clamps finite values to
  1 hour–30 days. Preserve explicit null for either target.
- `data_access_ack` must name exactly the site's current active keys, by `key_id`.
  Otherwise it fails with 409 `share_data_access_changed` and the current list.
  When the site has no key, the ack is `[]` or omitted.
- It writes the audit event `proxied_site.share_created`, with the label length (not the
  label), the expiry, `max_sessions` and the ack key ids.

The link is `https://<endpoint host>/__bud/share#<token>`. With HTTP in local development,
use `gatewayOrigin`.

**Revoke** runs in one transaction:
- it sets `revoked_at` and `revoked_reason`;
- it revokes the share's guest sessions;
- it writes `proxied_site.share_revoked`.

After commit, it closes the share's guest WebSockets (see Gateway).

Add each route to `plan/init-auth/validation-checklist.md`.

### Guest endpoints (gateway, endpoint host)

**Reserve the whole `/__bud/` prefix on endpoint hosts.** Today only `/__bud/bootstrap` is
reserved; other `/__bud/*` paths reach the app. No local app is known to use it. This
changes behavior pre-launch, and should be noted in the PR.

**`GET /__bud/share`**
- It serves a self-contained HTML page and changes no state. It has no external resources,
  and inline CSS and script under a nonce CSP.
- Headers: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
  `X-Robots-Tag: noindex, nofollow`, `X-Frame-Options: DENY`.
- The page reads the token from `location.hash` and clears it with
  `history.replaceState`. It then:
  - calls `POST /__bud/share/peek` with the token, to show the label and state without
    using the link up;
  - shows the label, "Shared with you through Bud", a one-line warning ("This app runs on
    someone's computer") and Continue.

**`POST /__bud/share/peek`** `{ token }` → `{ label, state }`
- It changes nothing.
- An unknown token returns the same "This link no longer works" state as a revoked one.
- It is rate-limited per IP.

**`POST /__bud/share/accept`** `{ token }`
- It requires `Origin` equal to the endpoint host's origin.
- **If the request carries a valid owner viewer session** for this site, it does not use
  the link up. It answers `owner_link`, and the page says "This is your link. Send it to
  the person you're sharing with."
- **Otherwise, one transaction:**
  - **Use the link** atomically:
    ```sql
    update proxied_site_share
       set session_count = session_count + 1,
           first_used_at = coalesce(first_used_at, now()),
           first_used_by = coalesce(first_used_by, $ua_family),
           last_used_at = now()
     where token_hash = $hash and proxied_site_id = $site
       and revoked_at is null and suspended_at is null
       and (expires_at is null or expires_at > now())
       and (max_sessions is null or session_count < max_sessions)
    returning *
    ```
  - **The site must be openable:** `isProxiedSiteOpenable`, plus its machine not deleted.
  - A stopped listener or unavailable HTTP transport rolls back the use and
    returns `not_available_now` to the holder of a valid link.
  - **Create the guest session.** Its token is a fresh 32 random bytes.
  - **Write the audit event** `proxied_site.share_session_created`.
- **Responses:**
  - no row: the stable `link_unavailable` (used up, revoked, expired, suspended or unknown
    all look the same);
  - success: `Set-Cookie: bud_proxy_guest=<token>; Path=/; HttpOnly; Secure; SameSite=Lax;
    Max-Age=<seconds to expiry>` (`__Host-` prefixed on https), and
    `{ state: "accepted", redirect: <site's default path> }`. The page navigates there:
    it calls `accept` with `fetch`, so an HTTP redirect would be followed inside the fetch.
- **Rate limits** per IP and per share (see Limits).

The `bud_proxy_` prefix is already reserved: the edge strips it from forwarded request
cookies and from the app's `Set-Cookie` (`isReservedProxyCookieName`). No change is needed.

### Gateway (`routes/proxied-sites.ts`)

In `handleProxiedSiteGatewayRequest` and `handleProxiedSiteGatewayWebSocketRequest`:

1. Resolve the site and its state exactly as today.
2. `resolveViewerSession` as today. If found, the request is an owner accessor.
3. Otherwise read `bud_proxy_guest`, and resolve it with `resolveGuestSession` (new, in
   `proxy/proxied-site-share.ts`). That is one query joining the guest session to its
   share. It requires:
   - the same `proxied_site_id`;
   - the session not revoked or expired;
   - the share not revoked, suspended or expired.

   The site state was checked in step 1.
4. With neither, return the existing 401. For a browser navigation (`Accept: text/html`)
   with a guest cookie present, serve the "This link no longer works" HTML page instead of
   JSON.
5. Guest limits are checked before any daemon work (see Limits).
6. On ordinary sites, owner and guest use can renew the rolling 90-day site
   lifetime. An active link can therefore last indefinitely. An idle site can
   still expire. Renewal in the `last_seen_at` throttle never reopens a
   disabled or expired site. Verified sites use stopped-time retirement.
   The 400-day guest cookie for a link with no expiry has its own lifetime.
7. `last_seen_at` and the share's `last_used_at` are written at most once a minute per
   session (an in-memory throttle), not on every request.

**Origin**, for the owner and for guests. Web views are sibling hosts, one site to a
browser until `bud.show` is on the Public Suffix List, and the owner's cookie is
`SameSite=None` for the workbench frame. So the cookie alone does not show that a
request came from the web view's own pages:
- a WebSocket upgrade whose `Origin` is not the endpoint host's own closes with 1008,
  before the site is read;
- a request that is not `GET`, `HEAD` or `OPTIONS` whose `Origin` is another origin is
  `403 cross_origin_request`;
- a request with no `Origin` (curl, a server) is let through on its cookie.

**Caching.** The gateway sets `Cache-Control` on every proxied response
(`privateCacheControl` in `proxy-edge.ts`): `private, no-cache`, or `private, no-store`
when the app sent `no-store`. The app's `public, max-age=…` is not passed on. Nothing
between the gateway and the browser stores a web view's responses, and a browser asks
the gateway before reusing one.

**Service workers.** A guest's request with `Service-Worker: script` is
`403 service_worker_not_available`. The share page is on the web view's host, so a
worker installed during a guest's visit would run on that page the next time the browser
opened a link there. Browsers set that header on the script request; a page cannot.
The owner's browser may still install one.

**Error pages** for guests on navigation requests are first-party HTML. They never name
the owner or the machine, and never say why beyond these messages:
- "not available right now": the machine is offline (424), the app didn't answer, or the
  share is suspended;
- "this link no longer works": revoked, expired, unknown or used up.

Owners keep today's responses.

**What a guest has open** (`proxy/guest-streams.ts`, and `GuestStreamGuard` in
`proxy-accessor.ts`). Revoking or pausing a share, its expiry and its daily byte cap end
the guest's open responses and WebSockets, not only the next request:
- Each open response or socket is tracked by `share_id` with the way to end it.
  `endGuestStreams(shareIds, reason)` is called after commit by revoke, suspend and site
  disable.
- A stream is tracked first and only then reads `guestSessionLive`. A share ended before
  that read is seen by it; one ended after is ended through the track. If the guest is no
  longer let in, nothing is opened on the machine.
- A WebSocket's runtime session is registered before its setup writes, in the same tick as
  the per-site, per-machine and per-share counts, so upgrades arriving together cannot all
  pass a limit.
- Ending a stream closes it locally first, in the same tick and once; telling the machine
  and writing the audit and stream rows follow. A revoke never returns while the response
  is still delivering. Site disable ends streams before its own audit write.
- `GuestStreamGuard` is a required field of the guest accessor, not an option of the
  edge functions.
- Every close the service makes of a WebSocket settles its operation and stream rows,
  through one hook (`onServiceClose`).
- The operation and audit rows hold a request's path and whether it had a query, and a
  WebSocket's subprotocol count: never the query or a subprotocol value
  (`pathForRecords`, `subprotocolsForRecords`). The machine is sent them whole.
- A browser that leaves during the gateway's asynchronous admission takes no stream slot
  and registers no WebSocket: its close is emitted once, so the gateway and both edges
  check the connection before reserving anything (`browserGone`, `holdGuestStreamSlot`).
- The rows are settled by transitions their stored state allows (`failOperation`,
  `succeedOperation`, `closeStream`): the state store refuses a call naming a state that
  cannot reach the target, so one call covering every state settled nothing. For HTTP the
  rows are settled before the audit event.
- A WebSocket closes at the share's expiry or the site's, whichever is first. A response
  ends at the share's expiry if that is sooner than the stream TTL (5 minutes).
- Guest WebSockets are still tagged with `share_id` in `proxy-ws-runtime.ts`, for the
  per-share count.

### Limits (`proxy/guest-limits.ts`, new)

These are in-memory: the gateway runs in one service process. Revisit when the gateway is
extracted (phase 7 of the web proxy plan). The numbers are configurable through
environment variables, with these starting values:

| Limit | Default | Response |
|---|---|---|
| Requests per guest session | 600 per minute | 429 HTML or JSON, `Retry-After` |
| Requests per share (all its sessions) | 1200 per minute | 429 |
| Concurrent proxied streams per share | 16 | 429 |
| Concurrent WebSockets per share | 8 | Close 1013 |
| Response bytes per share per day | 1 GiB | 429 until UTC midnight; an open response ends at the chunk that goes over, a WebSocket after the message that does |
| `peek` and `accept` per client IP | 30 per minute | 429 |

**Client IP:**
- Use `cf-connecting-ip` only when the request carries a valid `x-bud-edge-secret`
  (`hasTrustedProxyEdgeSecret`). Otherwise use the socket address.
- <!-- SPEC:VERIFY --> Check in staging that the front-door worker
  (`deploy/cloudflare/bud-front-door-worker.js`) passes `cf-connecting-ip` through on the
  forwarded request. If it does not, set it in the worker explicitly.

**Daily bytes:**
- counted in memory per share;
- flushed to a `proxied_site_share_usage (share_id, day, bytes)` row every minute and on
  shutdown;
- loaded on first use after a restart;
- flushes run one at a time, and bytes are kept per share and UTC day until stored, so
  an overlapping timer and shutdown flush store them once and midnight loses none; bytes
  being written still count against the cap until the write returns, and the first read
  of a day waits its turn behind a flush, so nothing is counted twice;
- the stored row is the total across service processes: each flush adds what the process
  delivered and takes the stored total back, so two processes serving one share agree
  within a minute. The other limits are per process. Large files through a web view (the
  16 MiB response and 5-minute stream limits, a speed limit in place of a daily cap) are
  to be revisited separately.

Add `proxied_site_share_usage` to migration `0087`.

### Ending shares when the site ends

- **`disableAuthorizedProxiedSite`** (owner disable, or `web_view_close` with
  `disable:true`) revokes the site's shares with reason `site_disabled`, in the same
  transaction.
- **`deleteMachine`** (`machines/revocation.ts`) revokes the shares of the machine's sites
  (`machine_deleted`) in its transaction, next to disabling the sites. The route closes
  their WebSockets after commit; site disable already does.
- **Site expiry** needs no write: the gateway refuses an expired site before it resolves
  sessions. The owner's list shows such shares as `expired`.
- **Lock order:** the owner's lock, then the site, then its shares. `acceptShare` locks
  the site before it counts the use, as disable and renewal lock it before revoking, so
  using a link cannot deadlock with either and leave the owner's disable aborted.
- **Expired unverified sites** retire when the endpoint is opened again. The
  [lifecycle fix](../web-view-apps/phase-5-port-sharing.md#enforcement)
  also retires viewer authority and requires a fresh origin.

### Apps with app keys (`personal-data/app-keys.ts`, `app-queries.ts`, `access-log.ts`)

- **The app, not the web view.** A machine can have more than one `proxied_site` row for
  the same local app: `reuse_existing: false`, or another loopback name for the same
  port. A guest of any of them reaches the same backend. So the keys shown and
  acknowledged, the suspension, and `while_shared` are all asked of the app: every site
  of the owner with the same `machine_id` and `target_port` (`inSameApp` in
  `proxied-site-share.ts`).
- **One lock for approval, creation and confirmation.** `AppKeys.decide` holds the owner's
  `data_owner_state` row lock while it adds the key and suspends shares. `createShare`
  and `confirmShare` take the same lock before they read the app's keys. Without it, a
  share and an approval overlapping could both commit: a new key, and an active share
  whose acknowledgement omits it.

- **`AppKeys.decide`, when it approves a request,** suspends the active shares of the
  request's site (`suspended_at = now()`) in the same transaction. That covers both a new
  key and a widened key, since a wider policy is a new request and a new key. It writes
  `proxied_site.share_suspended` for each share, and `decide` closes their WebSockets
  after commit.
- **Revoking a key** changes nothing on the shares: the app stays shared without the data.
- **`confirm`** re-checks the ack against the current keys and clears `suspended_at`. It
  writes `proxied_site.share_confirmed`.
- **The dialog belongs to the web view it was opened on.** The pane keeps that site for
  the dialog and the dialog names it; the thread's active web view changing underneath
  (an agent opening another) does not retarget its link, list or Revoke all.
- **A link has its own landing path.** `landing_path` on the share, taken from the page
  the owner had open, shown in the dialog, with the query and fragment dropped by the
  client and again by the service; never under `/__bud`. A guest is sent there, not to
  the site's default path, which changes when an agent reuses the site with another path.
- **Revoke for the app.** `GET /shares` returns `other_web_views`; `DELETE /shares?scope=app`
  revokes on every web view of the same app. The dialog names the scope of each action.
- **The acknowledgement is of exact keys.** The dialog remembers the site and key ids
  shown when the owner ticked the box. A refresh that shows other keys unticks it, and
  Make link and Resume send the ticked ids, so a key approved meanwhile is never
  acknowledged on the owner's behalf.
- **The share dialog lists the site's active keys,** from `GET /shares` → `data_access`.
  For each key it shows the app label, the scopes, the location precision and the history
  window, in plain words, e.g. "Health: workouts, last 90 days". It requires a checkbox:
  "Anyone with this link can see this data through the app."
- **App reads while shared are tagged:**
  - `AppDataQueries.execute` logs with `while_shared = true` when the key's site has an
    active, unsuspended share at the time of the read. That is one indexed `exists`
    query. If it fails, the read fails: the log never says "not shared" as a guess.
  - The access list and `recent` show "while shared" on those rows.
  - Update `personal-data.spec.md`.

### Web client

`web/src/components/workbench/web-view-pane.tsx`, plus a new `share-web-view-dialog.tsx`,
and API types in `web/src/lib/api-types.ts`:

- **A Share action** (lucide `Share2`) in the web view header. It is shown only when
  sharing is on: the pane calls `GET /api/proxied-sites/:id/shares` when it opens, and
  a 404 hides the action. There is no general capabilities list to put a flag in. The
  only `features` object is personal data's `/api/data/status`.
- **The dialog** has:
  - a label;
  - an expiry select offering 1 hour, 24 hours (preselected), 7 days,
    30 days or **Until revoked** for either target. Repeat the port reuse
    warning for an indefinite port link.
  - "Works once" on by default; off reveals "Up to [n] people or devices" or "No limit",
    with the warning "The link can be forwarded";
  - the data-access block when the site has keys;
  - the exposure notice: "Anyone with this link can use this app on <machine>, including
    its forms and actions, until <time>."
- **After creating:** show the link once, with Copy. Tell the owner it is the only time it
  is shown.
- **The share list,** in the dialog: one row per share, with label, state, expiry and
  "Not opened yet" or "Opened <time> · <first_used_by>". Each row has Revoke, or Confirm
  when suspended, and there is Revoke all. The list refreshes when the dialog opens and
  after actions; no SSE in this phase.
- **Mobile:** none in this phase. Mobile's existing web view needs no change.
- **Update** `workbench.spec.md` and `lib.spec.md`.

### Agent

- **No tool.** `web_view_list` and `web_view_open` payloads stay as they are: no share
  data, no tokens.
- Add a test that the web view tool payloads contain no `share` field.
- The system prompt is unchanged. The agent may tell the user "you can share it from the
  web view's Share button", but that wording is not added to the prompt in this phase.

### Feature flag

- `PROXY_SHARING_ENABLED` (default off) gates:
  - the owner routes, with a 404 when off;
  - the guest endpoints, with a 404 when off, which also hides the web Share action.
- With it off, existing guest sessions are refused too. So turning it off is a kill switch.

## Files

| Area | Files |
|---|---|
| Schema | `service/src/db/schema.ts`, `service/drizzle/migrations/0087_*.sql` |
| Shares core | `service/src/proxy/proxied-site-share.ts` (new): create, list, revoke, confirm, suspend, `resolveGuestSession`, the accept transaction, UA family |
| Limits | `service/src/proxy/guest-limits.ts` (new) |
| Guest pages | `service/src/proxy/guest-pages.ts` (new): landing, link unavailable, not available |
| Gateway | `service/src/routes/proxied-sites.ts`, `service/src/proxy/proxy-edge.ts`, `service/src/proxy/proxy-ws-edge.ts`, `service/src/proxy/proxy-ws-runtime.ts` |
| Owner routes | `service/src/routes/proxied-site-shares.ts` (new), registered beside the proxied-site routes |
| Site end | `service/src/proxy/proxied-site.ts` (`disableAuthorizedProxiedSite`), `service/src/machines/revocation.ts` |
| App keys | `service/src/personal-data/app-keys.ts` (`decide`), `app-queries.ts` (`AppDataQueries.execute`), `access-log.ts` |
| Config | `service/src/config.ts` (flag, limits) |
| Web | `web/src/components/workbench/web-view-pane.tsx`, `share-web-view-dialog.tsx` (new), `web/src/lib/api-types.ts` |
| Edge | `deploy/cloudflare/bud-front-door-worker.js`, only if the IP check fails |

## Phases

Each phase is a reviewable slice. Don't merge one without its tests.

1. **Schema and core.**
   - Migration `0087`.
   - `proxied-site-share.ts`: create and list with the ack, revoke, the accept
     transaction, `resolveGuestSession`.
   - The `ProxyAccessor` refactor, with owner behavior unchanged.
   - Unit and PostgreSQL tests.
2. **Gateway and guest pages.**
   - The reserved `/__bud/` prefix.
   - `peek`, `accept` and the landing page.
   - Guest resolution in the HTTP and WebSocket gateways.
   - Error pages, limits and the client IP.
   - WebSocket closing by share.
   - Ending shares on site disable and machine delete.
3. **App keys.** Suspending on approval, `confirm`, `while_shared` logging, and the access
   list label.
4. **Owner routes and web UI.** The routes, the dialog, the list, the flag.
5. **Validation.**
   - The manual test list below, in local development and on staging, with the flag on
     there only.
   - Update the validation checklist.
   - Record the results in this folder (`validation.md`).

## Tests

**Unit:**
- expiry defaults and clamping;
- ack matching (order, missing, extra or repeated key);
- UA family parsing;
- the limiter windows;
- the client IP trusting the edge secret only;
- guest pages: no owner or machine data, and the CSP and headers.

**PostgreSQL** (`BUD_DATA_DB_TEST=1`), the share lifecycle:
- create, then accept;
- a second accept gets `link_unavailable`;
- two concurrent accepts on a single-use link: exactly one session;
- `max_sessions = 3` admits three;
- revoked, expired and suspended shares are refused;
- the site disabled, or the machine deleted, revokes its shares;
- `AppKeys.decide` suspends shares, and `confirm` resumes them;
- `while_shared` is logged;
- a share made while the owner's lock is held by an approval waits, then is refused for
  the key it did not acknowledge;
- a second web view of the same app needs the same acknowledgement, is suspended with the
  first, and makes the app count as shared;
- an expired site opened again has its shares revoked, and its old guest cookie and link
  are refused; one renewed while still open keeps them;
- the list returns every revocable share first, with their count.

**Gateway** (fake daemon, as in the existing proxy tests):
- A guest request reaches the daemon with `bud_proxy_guest` stripped.
- No daemon work is allocated for:
  - an invalid or revoked guest cookie;
  - a guest over its limit;
  - a guest of another site.
- A guest's tracked streams end on revoke; another share's do not.
- A guest's open response, revoked while the audit write never finishes: closed in the
  same tick, once, nothing more delivered. Over its daily bytes: one reset, not one per chunk.
- A link used while its site is locked waits with the use uncounted.
- A WebSocket closes after the message that takes its share over the daily bytes.
- Another origin's request and WebSocket are refused, for a guest and for the owner; the
  web view's own origin, and no `Origin`, are let through.
- A guest's service worker script request is refused.
- An owner request with both cookies is an owner accessor.
- `accept` with an owner session does not use the link up.
- `GET /__bud/share` changes nothing.

**Ownership** (`routes` tests):
- every owner route: 401 unauthenticated, 404 for another user;
- the flag off: 404s, and existing guest sessions refused.

**Regression:** all existing `proxy`, `proxied-sites` and `proxy-edge` tests pass with no
expected-value changes. The owner path changes in two ways only: another origin's
WebSocket upgrades and changing requests are refused, and responses are cached privately.

**Not covered by a test:** a live browser-to-daemon flow. Revocation while a WebSocket is
being set up, and expiry during traffic, are covered by their parts (the stream registry,
`guestSessionLive`, the runtime), not end to end. Manual steps 4, 7 and 8 below check them.

**Manual** (validation phase):
1. Share a Vite app with HMR. Open it in a fresh browser profile and in Safari on an iPhone.
   Edit a file, and the guest page updates.
2. Paste the link into Slack or iMessage. The preview does not use it up.
3. Open the link a second time: "already used".
4. Revoke while the guest has the app open: the next click shows the page, and the HMR
   socket closes.
5. Share an app with an app key:
   - the dialog lists the data;
   - the guest sees the data;
   - the access log shows "while shared".
   - Approve a new key: the guest gets "not available right now"; confirm, and it works
     again.
6. Remove the machine. The share shows as revoked, and the guest's page fails.
7. Make a 1-hour link and leave the guest's app open with its HMR socket and a streaming
   response: both end at the hour.
8. From a page on another web view's host, open a WebSocket to the first and `POST` to it
   with `credentials: "include"`: both are refused.
9. As a returning guest of an app that registers a service worker, open a second link:
   the share page loads from Bud, and DevTools shows no worker for the host.

## Rollout

- **Service:** migration `0087` runs on deploy. `render.yaml` turns the flag on in
  production (2026-12-10): sign-in is limited to test users through OAuth, so only
  trusted people can make links. Before sign-ups open to anyone else, either:
  - the Public Suffix List entry for `bud.show` is merged into the list; or
  - the flag is turned off again.
- **Web:** ships with the service. The Share action appears only when the capability is on.
- **No daemon or mobile change.**
- **The `/__bud/` prefix becoming reserved** is a behavior change for any local app that
  serves that path. Call it out in the PR.
- **Docs:**
  - `design/web-view-sharing.md` (link here);
  - `design/web-serving-preview-domain-architecture.md` (Phase 5) and
    `design/web-proxy-follow-on-hardening.md` (H4), pointing to the design;
  - the specs listed under Context;
  - the validation checklist.

### Requirements before widening (review of `108391b`, 2026-12-11)

| Before | Required |
|---|---|
| A second gateway process | Revocation and stream termination that reach every process, and a home for the per-share limits (`TODO.md`, "Before more than one gateway process"). |
| Publishers outside the trusted cohort | Separate link exchange origin, public suffix isolation for `bud.show` and the [checks for the chosen target](../web-view-apps/implementation-spec.md#delivery-and-release-conditions). |
| Any new way to approve or widen an app key | It goes through the owner lock and `suspendSiteShares` for every web view of the app, as `AppKeys.decide` does, with the owner's acknowledgement of exact keys before a share resumes. |

`0089` (`landing_path`) deploys with the service; existing links open at `/`.

## Spec files to update

- [ ] `service/src/proxy/proxy.spec.md`
- [ ] `service/src/routes/routes.spec.md`
- [ ] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [ ] `service/src/personal-data/personal-data.spec.md`
- [ ] `service/src/machines/machines.spec.md` (delete revokes shares)
- [ ] `web/src/components/workbench/workbench.spec.md`, `web/src/lib/lib.spec.md`
- [ ] `deploy/cloudflare/cloudflare.spec.md`, if the worker changes
- [ ] `plan/init-auth/validation-checklist.md`

## Impacted contracts

- [ ] WSS protocol: none.
- [ ] SSE events: none.
- [x] DB schema: migration `0087` (two tables, a usage table, one column).
- [x] Agent tools: none added. A test checks that payloads carry no share data.
- [x] Web UI: the Share action and dialog.
- [x] Proxy endpoint hosts: the reserved `/__bud/` prefix, and the guest pages and cookie.

## Open items for implementation

- The exact wording of the guest landing page and error pages: copy review before staging.
- Whether `first_used_by` should also show a coarse location. Not in this phase: it would
  need an IP lookup.
- An `X-Bud-Viewer` hint to the app. The design defers it.
- Exchange the share link on a Bud origin, and hand the web view's host a single-use
  grant. Today the exchange page is on the web view's own host. Refusing guests a
  service worker keeps a fresh browser clear of the app's code there; a worker already
  in the browser still controls the page. Required before sharing opens to people who
  are not trusted to write the apps they share (`TODO.md`,
  `design/share-link-exchange-origin.md`).
- The dialog's rules are tested as functions (`share-web-view-state.test.ts`) and the
  dialog staying with its web view by a render test (`share-web-view-dialog.test.tsx`).
  The acknowledgement being unticked by a refresh is still a manual step.
- Make the scope of port consent explicit. Future listener observations may
  help detect change. Only enrolled apps can promise credential continuity.
- Machine removal ends guests' WebSockets with the site's; their open HTTP responses end
  when the machine's connection drops, not through `endGuestStreams`.

## Web view app identity

The [app enrollment cutover](../web-view-apps/implementation-spec.md#enrollment-and-cutover) takes precedence for registered views. Unverified sharing requires both the deployment switch and an explicit owner allowlist. Protected views use fresh watch proof, generation checks and dedicated TLS. The remaining public release gates still apply.
