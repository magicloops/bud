# Optional web view enrollment

**Deferred.** Bud currently forwards to an owner-selected machine, loopback
host and port. Any process manager can run the service. See the [current
sharing design](web-view-sharing.md) and [daemon observations](../plan/web-view-apps/phase-0-findings.md).

## When this would help

An owner might want a long-lived dashboard link to survive dashboard restarts
but stop working if another project takes the port. Today's links can reach
the replacement. A running listener proves only that a connection succeeded.
A process can also change its handler, or a Docker forwarder its backend,
while retaining its address, PID and working directory.

There are three separate permissions. Opening a private view authorizes the
owner to use the endpoint. Sharing lets a guest use the entire service.
An app key lets a backend query specific Bud data after owner approval and
encrypted handoff. Taking over a port can receive traffic, cookies and
requests intended for the old service. It does not confer the backend's
private keys. A guest may still see anything that backend exposes.

## Candidate design

1. Offer enrollment to owners of cooperating services. Leave ordinary HTTP,
   existing credentials, URLs and share lifetimes available independently.
   Keep launch and supervision with the user's chosen tools.
2. Bind an exact endpoint on the owner's machine to a dedicated certificate.
   The app keeps the private key. The daemon reads only the public certificate.
   The owner checks a fingerprint from a trusted source before approval.
   Provide tested tooling for a server leaf with CA disabled, server
   authentication usage and the exact host or IP in the SAN.
3. Verify possession **on the connection carrying the request**, before
   forwarding headers, cookies, bodies or a WebSocket upgrade. Cloudflare
   and the service-to-daemon transport protect earlier hops. A prior probe
   cannot establish the identity of the next connection. Isolate connection
   pools by binding. A shared TLS proxy can prove only its own credential.
4. Scope a protected site, guest and viewer sessions and key grants to an
   owner, machine, app ID and binding version. Validate that scope at the
   existing authorization and stream writes. Authenticate the reporting
   machine via its control session. Keep proof local and short-lived.
5. Separate availability from identity. Preserve unrelated live connections
   during watch changes. Retry an inconclusive probe without permanently
   revoking grants. Block new protected traffic without proof. A confirmed
   mismatch must stop protected traffic, invalidate old authority and require
   owner review. Never fall back to ordinary HTTP for a protected URL.
6. Allow the owner to retire a registration and create an ordinary view
   at the same address on a fresh origin. Keep old links, cookies, grants and
   keys separate. An agent cannot approve enrollment or a replacement.

## Before revisiting

- Measure demand against the burden of configuring HTTPS for local apps.
  Test hot reload, IPv4 and IPv6, Docker, both daemon transports, reconnects,
  certificate rotation, lost state and updates to unrelated sites on macOS
  and Linux. Include a replacement during upload and WebSocket setup.
- Require explicit opt-in. Avoid global retirement, silent migration of
  permissions or automatic merging of aliases. Rehearse with existing private
  views, shared views, pending handoffs and installed keys. Preserve the
  ordinary workflow throughout service auto-deploys.
- Keep [guest-origin isolation](share-link-exchange-origin.md), data disclosure,
  ownership, quotas and revocation independent of this work. Enrollment
  cannot make a guest-facing application safe to publish.
