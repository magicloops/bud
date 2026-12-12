# Plan: Stable proxy origins and owner-authorized links

## Context and diagnosis
See [proxy spec](../service/src/proxy/proxy.spec.md), [routes](../service/src/routes/routes.spec.md), and [debug note](../debug/proxy-origin-links.md).
Path-based reuse created separate hosts; mobile recognized only the current thread attachment. Paths already forward unchanged.

## Design and ownership
Reuse the oldest enabled site for an exact owner/Bud/host/port tuple, independent of path. Keep all existing rows and hostnames; no migration or disabling aliases. Paths remain per opening/attachment. Existing expiry and disable controls still apply.
Add authenticated GET /api/proxied-sites/resolve?endpoint_host=... with exact hostname plus owner SQL filtering, returning site metadata or 404. No global list, no network fetch of the supplied host, no thread mutation. Viewer grants continue to stamp the acting user and enforce site state.
Web and mobile resolve clicked HTTP(S) hosts through the app API, then mint a fresh grant with the clicked path/query/fragment. Unmatched links retain external navigation. Failures must be visible; stale mobile requests must not open after thread changes.

## Validation
Test origin reuse, retained aliases, owner isolation, deep paths/query/fragment, unsafe redirect rejection, and client link routing. Build service/web/mobile. Device validation: old message link, another thread/site/Bud, external link, expired/disabled site, sign-out and rapid thread switch.

## Rollout
Service first, then mobile. No daemon or schema changes. Old clients keep attachment/grant APIs. New resolver is additive. Existing hostname continuity remains subject to explicit disable, expiry, and local server availability.

## Validation results

Service/web builds passed; 37 service proxy/route tests and 3 web resolver tests passed. Changed web files pass ESLint. iOS simulator build and 8 focused WebProxyModelsTests passed (including historical-site opening, attachment preservation, encoded path/query/fragment, external fallback, and reset cancellation). Device/authenticated browser end-to-end verification remains after deployment. No production writes or commits.

## Loopback overlap

The machine owner opens a private view. The existing POST authenticates the
viewer and authorizes the machine. Agent opens resolve the thread's granted
machine. Filter candidate rows by owner, machine, port, policy, enabled state
and current proxy domain in SQL. Creation and audit rows keep the acting
owner. Thread attachment and viewer grants keep their own checks.

Serialize lookup and creation per owner, machine and port. For a port
alone, reuse a single live view or ask for a host if several exist. Default
to localhost when there are none. Preserve exact
host reuse and expiry cleanup. If localhost overlaps with a live numeric
loopback target, offer the existing host before creating another view.
Keep IPv4 and IPv6 literals distinct. The owner can choose a separate host.
No migration, target rewrite, credential transfer or daemon change.

Update the proxy, route, agent, thread and workbench specs. Test both open
orders, racing requests, existing aliases, stale sites, the explicit choice
and owner isolation. Deploy service and web together. Older clients may
receive a conflict until refreshed.
