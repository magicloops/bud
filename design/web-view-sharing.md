# Design: Sharing a web view with someone outside Bud

Implementation: [plan/web-view-sharing/implementation-spec.md](../plan/web-view-sharing/implementation-spec.md)
(share links, approach B; built behind `PROXY_SHARING_ENABLED`).

## Context

A web view (a `proxied_site`) proxies an app on one of the owner's machines to
`https://<slug>-<suffix>.bud.show`, behind the owner's sign-in. Owners want to send
it to someone who has no Bud account, for example a friend, a client or a
reviewer, and let them use it without signing in.

How access works today
(`service/src/proxy/proxied-site.ts`, `service/src/routes/proxied-sites.ts`):

1. The signed-in owner's client asks for a viewer grant: one use, five minutes,
   stored hashed, for the site and the owner's sign-in session.
2. The client loads `https://<endpoint host>/__bud/bootstrap?grant=…`. The gateway
   consumes the grant, creates a `proxied_site_viewer_session` (owner `user_id`,
   hashed token, 7 days) and sets the host-only cookie `bud_proxy_viewer`.
3. Every HTTP request and WebSocket upgrade on the endpoint host resolves that
   cookie, and requires `session.user_id = site.created_by_user_id` before any
   daemon work. If the owner's sign-in session has ended, refresh fails.

So access is "the owner, signed in, in this browser". Nothing in this chain
represents a person who is not a user. `access_policy` exists on
`proxied_site` but only `private_owner` is accepted.

Earlier documents planned for this:
- [`web-serving-preview-domain-architecture.md`](./web-serving-preview-domain-architecture.md)
  lists `password`, `public` and `unlisted_link` policies as Phase 5, "only after
  rate limits, audit, abuse controls, and content expectations are defined".
- [`web-proxy-follow-on-hardening.md`](./web-proxy-follow-on-hardening.md),
  Phase H4, lists the security review prerequisites.

## What the owner shares

**Share the port** is the default for an existing service. The owner chooses
the machine, local address and link lifetime. Bud can surface a service
started by the owner, Docker, Codex or Claude Code without taking over the
process. The owner accepts that guests may reach a replacement service on
the same port. Show that warning again for **Until revoked**.

**Share a verified app** keeps the approved app identity check on every
connection. Enrollment is optional for existing services. Once enrolled,
a site cannot fall back to plain port access.

Both choices allow indefinite links. Keep the default at 24 hours and one
browser. A link with no expiry remains subject to revocation, site lifetime,
use limits and any required app proof. See the [port sharing plan](../plan/web-view-apps/phase-5-port-sharing.md)
for the current trusted rollout and future protections.

## What sharing exposes

Sharing turns a private development surface into a public one. The risks, most
serious first:

1. **The owner's machine, through the app.** The target is whatever listens on
   loopback, usually a dev server, and a guest can do whatever that app allows.
   - Many dev setups expose more than the page. Some serve files outside the
     project (for example Vite's `/@fs/`, depending on its config), return
     source maps, or include unauthenticated admin or debug routes.
   - `python -m http.server` serves the whole working directory, which may
     hold `.env` files or keys.
   - The proxy forwards all common methods (`GET` … `DELETE`) and WebSockets,
     so a guest can also change things.
2. **The owner's personal data.** A site can hold an app key (`data_app_key`,
   `personal-data/app-keys.ts`).
   - The key itself never reaches a browser. It is sealed to a private key that
     only the app's backend on the machine holds, and the backend helper
     (`app-key-backend.mjs`) never returns or logs it.
   - But the app's server queries the owner's data with it and shows the results
     to whoever uses the app. So sharing the app shares whatever the app shows.
     That can be exactly what the owner wants, for example a workout app shared
     with a partner. It must be an informed choice, not a side effect.
   - App keys refuse any site whose policy is not `private_owner`.
3. **Link leakage.** A link gets forwarded, pasted into chats that unfurl it,
   saved in browser history, and sent in `Referer` headers. Whoever holds it is
   the guest.
4. **Guessable addresses.** An endpoint host is a title-derived slug plus 6 ULID
   characters, about 30 random bits (`allocateEndpointHost`). It is not a
   secret, so it cannot be the credential.
5. **Abuse of the domain.** A shared site can serve phishing or malware under
   `bud.show`.
   - Safe Browsing and mail filters may then block all of `bud.show`, which
     would break every owner's private previews.
   - Unless `bud.show` is on the Public Suffix List, all its subdomains are one
     "site" to browsers. A shared app's script can set `Domain=bud.show`
     cookies (cookie tossing). The gateway filters `Set-Cookie` headers from the
     app, but not `document.cookie`.
6. **Cost and load.** Guest traffic runs through the service and the owner's
   machine connection. One popular link can saturate both.
7. **Liveness.** A shared link works only while the machine is online and the
   app is running. This is expected, but guests need a clear page when it
   isn't.

## Requirements

- Only the owner, in the Bud client, can share. The agent cannot share or widen
  access on its own (AGENTS.md §4.6). Sharing publishes something, so it is the
  owner's decision each time.
- A share is revocable, expires, and is bounded in use. Revoking it ends guest
  access at once, including open WebSockets.
- A link works once by default. The first browser that opens it gets the guest
  session, and the link is then used up, so forwarding it gives nobody else
  access. The owner can allow more uses when making the link.
- Guest access never weakens the owner path. The owner check in
  `resolveViewerSession` stays as it is.
- Guests never reach another site, the Bud app, or any owner data that the
  shared app itself does not serve.
- For a verified app with an app key, the owner sees what personal data the
  app can read and acknowledges it before sharing. Phase 5 reserves this
  flow for verified apps. Port consent alone grants no personal data access.
- Auth happens before daemon work, as today. Guest traffic has its own rate
  limits and quotas.
- Logs and audit events never hold share tokens, cookies or bodies.
- The owner can see that a share was used: how many sessions, and when last.

## Approaches

### A. A `public` access policy: anyone with the site's URL

Set `access_policy = public`, and the gateway skips the viewer check.

- **For:** the smallest change, and the link is the site's normal URL.
- **Against:**
  - The URL is not a secret (risk 4).
  - Access cannot be revoked without disabling or re-hosting the site, and it
    cannot be scoped per recipient or expired independently.
  - It breaks app keys for the site (they require `private_owner`).
  - It invites crawling.
- **Verdict:** reject. A variant with a long random host would fix guessing,
  but would still have one credential that can never be rotated.

### B. Share links: a revocable capability that mints guest sessions

A new `proxied_site_share` row holds a hashed 256-bit token, a label, an expiry,
optional limits and a revoked state.
- The link carries the token.
- Opening it shows a page on the endpoint host. Continuing exchanges the token
  for a guest session with its own host-only cookie.
- The gateway accepts either an owner session (unchanged) or a guest session
  whose share is still valid.

- **For:**
  - It reuses the proven grant, session and cookie pattern.
  - It gives per-link revocation, expiry and audit, and several links per site
    (one per recipient), each revoked on its own.
  - No account or email is needed. The guest's visit is a top-level, first-party
    request to the endpoint host, so there is no third-party cookie problem.
- **Against:**
  - Whoever holds the link gets in (risk 3).
  - It needs a guest session path in the gateway and the WebSocket edge, and
    owner UI.
- **Verdict:** recommended as the base. See the next section.

### C. Password protection, on a site or a share

The guest enters a password on a page on the endpoint host before getting a
session.

- **For:** a forwarded link alone is not enough, and owners understand it.
- **Against:**
  - Passwords travel with the link more often than not.
  - It needs hashing (scrypt or argon2), brute-force limits and a reset story.
  - It is a weaker second factor than a per-person check.
- **Verdict:** a later, optional addition to B (a share with a password), not
  a separate model.

### D. Per-recipient email verification (magic link or one-time code)

The owner shares with an email address. The guest proves the address with a
code or a link before getting a session.

- **For:**
  - Attribution ("Sam opened it at 14:02").
  - A forwarded link is useless to anyone else.
  - Revocation per person.
- **Against:**
  - It needs outbound email, deliverability and templates.
  - It adds friction for a casual share.
  - It stores guests' email addresses, which are personal data and need a
    retention policy.
- **Verdict:** a later mode on top of B, for business or sensitive shares.

### E. Publish a static snapshot instead of proxying live

Copy the built static files (HTML, CSS, JS, images) to blob storage (the S3
bucket used for Bud content), and serve them from a share host with no
connection to the machine.

- **For:**
  - It removes risks 1 and 6 entirely: no live machine, no dev server, no
    mutations.
  - It works while the machine is offline.
  - It fits the motivating case, a static birthday site.
- **Against:**
  - Only static sites. No backend, no live data, and anything after the snapshot
    is missing.
  - It needs an upload path (the daemon reads files, the service stores them), a
    size cap, content-type handling, and its own abuse controls (risk 5 remains).
- **Verdict:** worth doing as a separate "Publish" feature. Many shares are
  static, and this is the safer path for them. It does not replace live sharing
  for apps with a backend.

### F. A third-party tunnel (Cloudflare Tunnel, ngrok)

- **Against:** it adds a third-party install and account, which the
  architecture rules out ("the daemon remains the only local install"). It also
  moves access control outside Bud.
- **Verdict:** reject.

## Recommendation

1. **Build B, share links for live web views.** Use the guardrails below.
2. **Plan E, static publish, next.** Steer static sites to it, since it doesn't
   expose the machine.
3. **Leave C and D as later modes** on the same share record.

### B in detail

**Data model**, one migration:

- `proxied_site_share`:
  - identity and ownership: `share_id` (`pss_<ULID>`), `proxied_site_id`,
    `machine_id`, `created_by_user_id`, `tenant_id`;
  - the credential: `token_hash` (unique);
  - what the owner sets: `label` (who it's for), `expires_at`, and
    `max_sessions` (default 1; a larger number, or null for no limit, only when
    the owner chooses it);
  - revocation: `revoked_at`, `revoked_reason`;
  - personal data: `data_access_ack` (the app keys and policy versions the owner
    confirmed, or null when the site had none), and `suspended_at` (set when a key
    is approved or widened after the share was made, cleared when the owner
    confirms again);
  - usage: `session_count`, `last_used_at`;
  - timestamps: `created_at`, `updated_at`.
  - It has a composite foreign key `(proxied_site_id, machine_id,
    created_by_user_id)` to the site's existing unique key
    `proxied_site_app_data_owner_key` (as `data_access_request` uses), so a
    share's owner is always the site's owner. It cascades from `proxied_site`.
- `proxied_site_guest_session`:
  - `guest_session_id`, `share_id`, `proxied_site_id`, `token_hash`,
    `expires_at` (at most the share's), `revoked_at`;
  - `last_seen_at`, `created_at`;
  - an optional coarse fingerprint for the owner's view (user-agent family, and
    a salted IP hash kept for a short time).

  It is separate from `proxied_site_viewer_session` so that the owner check
  there stays strict, and its `user_id` stays not null.
- `proxied_site.access_policy` stays `private_owner`. Sharing is an extra set of
  credentials on a private site, not a policy flip, so app keys keep working on
  a shared site.

**Owner flow** (web, later mobile):

- A Share action on the web view opens a dialog with:
  - a label;
  - an expiry, defaulting to 24 hours. It can be up to 30 days, or never (until
    revoked), with a warning;
  - "Works once" by default: one person on one browser. An option allows more
    people or devices, with a number or no limit, and the dialog says that the
    link can then be forwarded;
  - a notice of what a guest can do: "Anyone with this link can use this app
    running on <machine>, including its forms and actions, until <time>."
- `POST /api/proxied-sites/:id/shares` authorizes with `getAuthorizedProxiedSite`
  (404 for anyone else). It returns the link once and keeps only the hash.
- `GET` lists the site's shares with their usage: every one that can still be
  revoked, then recent ended ones, with a count of the first that drives
  "Revoke all". A single-use link shows as
  "Not opened yet" or "Opened <time> (<browser family>)". If it shows as opened
  before the recipient says they opened it, someone else got there first. The
  owner revokes that share and makes a new link. `DELETE` revokes one, which also
  revokes its guest sessions and closes their WebSockets.
- An owner can revoke all shares of a site at once. Disabling the site,
  removing the machine, or the site expiring ends every share.

**Guest flow:**

- The link is `https://<endpoint host>/__bud/share#<token>`. The token is in the
  fragment, so it is never sent in a request line, an edge log or a `Referer`.
- `GET /__bud/share` returns a small first-party page and changes nothing, so
  link unfurlers and scanners that fetch it do not use the share up. The page
  shows:
  - the label and "Shared with you through Bud";
  - a short warning ("This is an app on someone's computer");
  - a Continue button.
- Continue `POST`s the token to `/__bud/share/accept`. The gateway checks the
  share:
  - not revoked, expired or suspended;
  - its site openable;
  - not used up. The check and the use are one atomic update:
    `session_count = session_count + 1 where max_sessions is null or
    session_count < max_sessions`. So two browsers racing on a single-use link
    cannot both get in.

  It then creates a guest session and sets `bud_proxy_guest`: host-only,
  `HttpOnly`, `Secure`, `SameSite=Lax`, with a max age no later than the share.
  Last, it redirects to the site's default path.
- A used-up link shows the same page as a revoked one: "This link has already
  been used. Ask the person who shared it for a new one." Nothing about who
  used it.
- The guest keeps access in that browser until the share expires or is revoked.
  If they clear cookies or switch devices, they need a new link: the owner makes
  one, or allowed more uses at the start.
- The page sends `Referrer-Policy: no-referrer`, and every guest response carries
  `X-Robots-Tag: noindex, nofollow`.

**Gateway** (`handleProxiedSiteGatewayRequest` and `proxy-ws-edge.ts`):

- Resolve the owner session first, exactly as today. If there is none, resolve
  the guest session, joined to its share in one query (valid share, same site,
  openable).
- Strip both `bud_proxy_viewer` and `bud_proxy_guest` before forwarding, as the
  viewer cookie is stripped today.
- Guest requests use their own limits, checked before any daemon work:
  - requests per minute per guest session and per share;
  - concurrent streams and WebSockets per share;
  - a daily byte cap per share.
- Error pages for guests are first-party HTML that reveals nothing about the
  owner, the machine or why it failed, beyond "not available right now"
  (offline or expired) and "this link no longer works" (revoked).
- **What is already open ends too.** Revoking or pausing a share, its expiry, and
  the daily byte cap each end the guest's open responses and WebSockets, not only
  refuse the next request:
  - each open response or socket is tracked by share, and ended after the change
    is committed;
  - one being set up is tracked first and only then asks whether the guest is
    still let in, so it cannot slip past a revocation made meanwhile;
  - a socket closes at the share's expiry or the site's, whichever is first;
  - the byte cap is counted as each chunk or message is delivered.
- **Only the web view's own pages may use its cookies.** Web views are sibling
  hosts, which a browser treats as one site until `bud.show` is on the Public
  Suffix List, and the owner's cookie is sent cross-site for the workbench frame.
  So a WebSocket upgrade, or a request that changes something, whose `Origin` is
  another origin is refused, for the owner and for guests.
- **Responses are cached privately.** The gateway sets `Cache-Control` itself:
  `private, no-cache`, or `private, no-store` when the app said so. Nothing
  between the gateway and the browser stores a web view's responses, and a
  browser asks the gateway before reusing one, so someone no longer let in is not
  shown a stored copy.
- **A guest's browser installs no service worker.** The share page is on the
  web view's own host, so a worker the app installed would run on that page the
  next time the browser opened a link there, and could read the token. The
  gateway refuses a guest's service worker script request. Moving the exchange to
  a Bud origin is weighed in
  [share-link-exchange-origin.md](./share-link-exchange-origin.md).
- **Site expiry ends every link.** Reopening an expired unverified endpoint
  requires a fresh origin under Phase 5. Its old sessions and shares stay
  invalid, including links with no expiry.

**Personal data:** sharing an app that holds an app key shares the data it
shows, so the owner decides with that in front of them.

- **The share dialog lists the app's data access.** It names each installed,
  unrevoked key for the site with its scopes, location precision and history
  window, for example "Health: workouts, last 90 days". The owner must
  explicitly confirm, for example: "Anyone with this link can see your workouts
  through this app." The confirmation is stored on the share (`data_access_ack`:
  the key ids and policy versions shown).
- **Approving a new key on a site with active shares** shows those shares in the
  approval, for example "This app is shared through 1 link (Sam, until
  Friday)". Approving a key, or widening one, does not silently extend what
  existing guests can see: those shares are suspended until the owner confirms
  them again.
- **The data access log** records app reads by key, as today. The app's
  requests cannot be tied to a specific viewer, so while a site has active
  shares, its key reads are also tagged with that fact, and the owner's access
  view says "while shared".
- **The app is what is shared, not the web view.** A machine can have more than
  one web view of the same local app (the same port). A guest of any of them
  reaches the same backend, so the data access shown, the acknowledgement, the
  suspension and "while shared" all cover every web view of the app.
- **Port reuse is an explicit risk.** A port link can reach a different
  process or a different backend behind an unchanged proxy. A future
  listener warning can help the owner notice a change. A matching process
  cannot establish app identity.
- **A link opens where the owner said.** Each link stores its own landing path,
  with no query or fragment, shown to the owner when it is made. It does not
  follow the site's default path, which an agent can change and which can carry
  a token.
- **Revoking is per web view unless the owner says otherwise.** The dialog lists
  links on other web views of the same app and offers to revoke them all.
- **A share and a key approval cannot pass each other.** Both take the owner's
  personal-data lock before reading, so a share made while a key is being
  approved either names that key in its acknowledgement or is suspended.
- **"While shared" is never a guess.** If it cannot be read, the app's query
  fails instead of being logged as not shared.
- **Revoking the key or the share** each end the guest's access to the data.
  Revoking the key leaves the app shared, but without data.
- The agent cannot share a data-bearing app any more than another app.

**The agent:**

- No tool creates, lists or widens shares.
- The agent can tell the user that sharing exists and where to find it.
- If later wanted, an agent proposal could follow the approval pattern used for
  app keys, where the owner decides in the client. That is out of scope here.

**Audit** (no tokens or cookies):

- `proxied_site.share_created`, `share_revoked` and `share_session_created`;
- guest rate-limit denials, aggregated.

**The domain:**

- Before launch, either:
  - put `bud.show` on the Public Suffix List, which takes weeks to propagate and
    so should be requested early; or
  - serve guest traffic from a separate domain, so that abuse reports and
    blocklisting of shared content don't hit owners' private previews.
- Decide this before building the link format.

## Open questions

1. **What guests may do.**
   - Default to full interaction (all methods and WebSockets), or offer
     "view only", meaning `GET` and `HEAD` with no WebSockets?
   - View only is safer, but breaks most apps and HMR, and still serves
     whatever a `GET` can reach.
   - Proposal: full interaction with a clear warning in the dialog; consider
     view only later.
2. **Identity on the guest page.** Show the owner's name, or only the label?
   A name helps the guest trust the page and limits phishing, but it discloses
   the owner. Proposal: the label only, plus "via Bud".
3. **The domain:** the Public Suffix List for `bud.show`, a separate guest
   domain, or both. Where the link is exchanged depends on it
   ([share-link-exchange-origin.md](./share-link-exchange-origin.md)).
4. **Limits:** the numbers for rate, bandwidth and concurrency per share, and the
   number of active shares per owner.
5. **What the app sees.**
   - Should the local app be able to tell guests from the owner, for example
     with an `X-Bud-Viewer: owner|guest` header?
   - It lets an app hide its admin pages from guests. But it is only a hint, and
     apps must not treat it as authentication.
6. **Retention of guest fingerprints and audit rows.**
7. **Mobile:** share creation in the iOS app, and the system share sheet.
8. **Static publish (E):** scope it in its own document if B goes ahead.
9. **Decided (2026-12-10):**
   - A link works once by default. More uses are an owner choice when making it.
   - Every link defaults to 24 hours, including for an app with an app key (which
     needs the acknowledgement). Owners may pick up to 30 days, or no expiry with a
     warning. (Revised 2026-12-10; the first decision was 7 days for app-key apps.)
   - A password (C) and email verification (D) are future modes, not
     requirements.

## Phases

1. **Prerequisites.**
   - The Public Suffix List entry for `bud.show` (tracked in `TODO.md`; request it
     early, since it takes weeks to review and months to ship). Needed before
     sign-ups open beyond test users; until then sharing runs in production
     without it, since only trusted test users can make links (2026-12-10).
   - Decide whether shared links also get a separate domain.
   - Rate limiting for gateway auth failures and grant minting (hardening H4).
   - First-party HTML error pages on endpoint hosts (hardening H2).
2. **Share links, web only:**
   - the schema;
   - the share, accept and guest session paths;
   - gateway and WebSocket edge support;
   - revocation and cascade (site disabled or expired, machine removed);
   - the data acknowledgement for apps with app keys, and share suspension when a key changes;
   - audit, the owner UI and limits.
3. **Usage view and mobile:** share usage in the web view, share creation on iOS.
4. **Later modes:** a password on a share (C), email-verified shares (D).
5. **Static publish (E):** its own design.

## Tests and validation

- **Owner only:**
  - A signed-in non-owner gets a 404 for every share route, and an
    unauthenticated request gets a 401.
  - The agent has no share tool.
- **The share lifecycle:**
  - a guest gets in with a valid link;
  - a single-use link lets in exactly one browser, including when two accept
    requests race; the second gets the "already used" page;
  - a link with more uses admits up to its limit;
  - a revoked, expired or used-up share is refused before daemon work;
  - revoking closes open guest WebSockets;
  - disabling the site, the site expiring, or removing its machine ends all
    shares.
- **Isolation:**
  - A guest session for site A is refused on site B.
  - A guest cookie is never forwarded to the app, and the owner check is
    unchanged.
- **Unfurling:** a `GET` of the share page creates no session, and a scanner
  fetching the link does not use it up.
- **The app-key rule:**
  - sharing a site that has a key requires the data acknowledgement, and the
    stored acknowledgement names the keys shown;
  - approving or widening a key on a shared site suspends its shares until the
    owner confirms them again;
  - key reads during an active share are tagged in the access log.
- **Logs:** no token or cookie appears in the access log, audit rows or error
  logs.
- **The validation checklist** (`plan/init-auth/validation-checklist.md`) gets a
  section for shares and guest sessions.

## Spec and doc updates when built

- `service/src/proxy/proxy.spec.md`, `service/src/routes/routes.spec.md`,
  `service/src/db/db.spec.md`, the migrations spec, and the web specs for the
  share dialog.
- Update `design/web-serving-preview-domain-architecture.md` (Phase 5) and
  `design/web-proxy-follow-on-hardening.md` (Phase H4) to point here.

## Web view app identity

[Web view app enrollment](../plan/web-view-apps/implementation-spec.md#enrollment-and-cutover) supersedes port-based authorization for enrolled views. Bind every permission to the app generation, verify the actual TLS connection and stop forwarding on loss of proof. Never infer continuity from a historical address. Port-only sharing additionally requires a configured trusted owner.
