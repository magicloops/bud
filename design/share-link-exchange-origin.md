# Design: Where a share link is exchanged

Status: proposal, not scheduled. Recommendation: keep the exchange where it is
while only trusted test users can make links, and decide the origin together with
the domain for shared links. Moving it is required before sharing opens to
people who are not trusted to write the apps they share.

Related: [design/web-view-sharing.md](./web-view-sharing.md) (open question 3, the
domain), [plan/web-view-sharing/implementation-spec.md](../plan/web-view-sharing/implementation-spec.md),
`TODO.md` ("Exchange share links on a Bud origin").

## Context

A share link lets someone without a Bud account open one web view. Today the link
is exchanged for a guest session on the web view's own host:

1. The link is `https://<endpoint host>/__bud/share#<token>`. The token is in the
   fragment, so it is not sent in the request.
2. `GET /__bud/share` returns Bud's landing page. Its script reads the token.
3. The page posts the token to `/__bud/share/peek` (the label and state), and on
   Continue to `/__bud/share/accept`.
4. `accept` uses the link, sets the guest cookie on that host, and returns where to go.

Bud keeps every path under `/__bud/` for itself, so the app's server never sees
these requests. But the landing page shares a browser origin with the app it lets
the guest in to, and an origin is what a browser isolates, not a path.

**The problem.** A service worker registered by the app at the root of the host
controls every page of that origin, `/__bud/share` included. In a browser that
already has one, the worker is handed the landing page's navigation and its
`peek` and `accept` requests, and can read the token. The page's content security
policy does not help: the worker handles the request before the page exists.

**What was done (2026-12-10).** The gateway refuses a guest's request for a
service worker script (`Service-Worker: script`, a header browsers set and pages
cannot). So a guest's browser never has a worker on a web view's host. The owner's
browser may have one, and the owner opening a link is not a threat.

**What is left.** The token's safety on that page rests on that one rule. It
costs guests any app feature that needs a service worker. And an app that is
hostile to its own owner could still learn a link's token in a browser that has a
worker some other way, for example one installed while that browser held the
owner's session.

## Requirements

- A link's token is never readable by code from the app.
- A link preview or scanner that fetches the link does not use it up.
- The owner opening their own link does not use it up.
- The guest ends with a host-only, `HttpOnly` cookie on the web view's host.
- Nothing about the owner or the machine is shown before the guest continues.

## Approaches

### A. Stay on the web view's host (today)

Keep the flow above, with the service worker refusal.

- No further work, and links already made keep working.
- The token's safety depends on one gateway rule.
- Guests get no service workers: an offline-capable or installable app runs
  without that for them.
- "This is your own link" works only when the browser holds the owner's viewer
  cookie for that web view. An owner signed in to Bud who has not opened the web
  view in that browser uses the link up.

### B. Exchange on Bud's main origin

The link opens a public page on the origin of the Bud web app. That page takes
the token, and on Continue the service uses the link and returns a single-use
grant. The browser is sent to `https://<endpoint host>/__bud/share/enter?grant=…`,
which spends the grant, sets the guest cookie and redirects into the app. This is
the shape of the owner's own entry (`/__bud/bootstrap`).

- The token never reaches the web view's host. Only the grant does: single-use,
  short-lived, worth one guest session.
- Guests can have service workers again.
- The owner's own link is recognised from the Bud session, in any browser where
  the owner is signed in.
- The exchange page is off `bud.show`, so web views being one site to a browser
  (until the Public Suffix List entry lands) no longer touches it.
- Every shared link is a URL on Bud's main domain. A spam or phishing report
  about a shared app, or a mail filter's verdict on it, lands on that domain.
- It adds a public, unauthenticated page to the origin that holds owner sessions.
  The page reads a secret in script, so it must load no third-party script and
  must not share a bundle that does.

### C. Exchange on a dedicated Bud origin

As B, but the page is on an origin that serves nothing else: a reserved host
under the web view domain (endpoint hosts always end in a generated suffix, so a
plain name cannot collide with one), or a host on a separate domain for shared
links if one is chosen.

- The token never reaches the web view's host, and guests can have service
  workers again, as in B.
- Link reputation stays off Bud's main domain, and the origin that holds owner
  sessions gains no public page.
- The Bud session is not available there, so the owner's own link is recognised
  no better than today. The hand-off could carry the check instead: `enter` sees
  the owner's viewer cookie, and gives the use back instead of making a guest
  session.
- A reserved host under `bud.show` is still the same site as every web view until
  the Public Suffix List entry lands. The exchange page needs no cookie, so a
  cookie planted for all of `bud.show` cannot affect it, but it is a weaker
  separation than a different domain.
- It needs the edge to route that host to the service.

## Comparison

| | A. Web view's host | B. Main origin | C. Dedicated origin |
|---|---|---|---|
| Token readable by the app's code | Only through a service worker, refused for guests | No | No |
| Guests can use service workers | No | Yes | Yes |
| Owner's own link recognised | With the viewer cookie on that host | With the Bud session | With the viewer cookie, at the hand-off |
| Where link reputation lands | `bud.show` | Bud's main domain | The dedicated host or domain |
| New public page on the main origin | No | Yes | No |
| Link URL changes | No | Yes | Yes |
| Migration | None | Grant storage | Grant storage |

## What B or C would take

- **Grant storage.** Either a table of single-use grants (hash, guest session or
  share, expiry, consumed), or the guest session made in a pending state with a
  hashed grant on it. One migration.
- **Service.** The exchange endpoints move off the endpoint host: `peek` and
  `accept` take the endpoint host as well as the token, and `accept` returns the
  hand-off URL instead of setting a cookie. A new `GET /__bud/share/enter` on the
  endpoint host spends the grant, sets the cookie and redirects. The per-address
  rate limit and the atomic use of the link stay as they are.
- **The page.** For B, a public route in the web app with no third-party script.
  For C, the service's own landing page (`guest-pages.ts`) served on the new host.
- **The link.** `shareLink` builds the new URL. Links already made stop working
  unless the old path is kept for a while; only test users have made any.
- **Tests and docs.** The share route tests, the validation checklist, and the
  specs under `service/src/proxy` and `service/src/routes`.

## Risks to check before building

- **The grant passes through the web view's host in a URL.** If guests get
  service workers back, a hostile app's worker can take the grant instead of
  letting it be spent. It is worth one session, which that app's code could
  already act within, so the loss is bounded; it is not zero.
- **Used but not entered.** `accept` counts the use before the guest reaches
  `enter`. A link that works once is spent if the hand-off fails. Either count the
  use at `enter`, or let an unspent grant give the use back when it expires.
- **Safari and cookies set after a cross-site redirect.** <!-- SPEC:VERIFY -->
  Check that tracking prevention does not shorten the guest cookie's life when it
  is set on arrival from another site with a parameter in the URL. Not verified.
- **Link previews.** The page must still change nothing on `GET`, as today.

## Recommendation

Keep A for now.

- With the service worker refusal, what remains is an app hostile to its own
  owner, in a browser that has a worker some other way. That is a narrow gap.
- B and C both change the link's URL. So does choosing a separate domain for
  shared links, which is still open. Deciding them together changes the link
  format once.
- When it is built, prefer C. It keeps shared links' reputation and a public,
  secret-handling page away from the origin that holds owner sessions. B's one
  advantage, recognising the owner from the Bud session, can be had in C at the
  hand-off.

It is a requirement before sign-ups open to people who are not trusted to write
the apps they share: A only protects a browser that has no worker yet. Build it
sooner if guests need service workers.

## Open questions

1. Which origin for C: a reserved host under `bud.show`, or a separate domain for
   shared links (design/web-view-sharing.md, open question 3)?
2. Is losing service workers for guests acceptable until then?
3. Should the old `/__bud/share` links keep working for a period after the move?
