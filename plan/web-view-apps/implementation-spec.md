# Web views that know what is running

**Status** — Phases 1–3 are implemented for exact-endpoint TLS registrations.
[Port sharing](phase-5-port-sharing.md) is implemented locally for existing
services. Today it is restricted to trusted owners. The
[phase index](web-view-apps.spec.md) tracks implementation and validation.

## Objective

An owner can open an existing service and share it without changing
how it runs. A terminal, Docker, Codex or Claude Code can start and manage
the service. Bud observes the selected loopback endpoint and proxies traffic.
It never needs to launch, supervise or stop the application.

## Access modes

See [Phase 5](phase-5-port-sharing.md) for the consent, lifecycle and
personal-data rules and remaining release checks.

Web views open privately. Only the owner can publish. **What a link points
to and how long it lasts are independent choices.** Keep the existing
24-hour, one-browser default for both kinds of link. Owners can select
**Until revoked** for either, including a plain HTTP server. No certificate
or enrollment is required to remove the time limit.

| Mode | What the owner authorizes | Continuity | Bud personal data |
|---|---|---|---|
| Private preview | Signed-in access to an existing endpoint | Review a detected replacement on a fresh origin | Unverified views cannot hold persistent keys |
| Port share | Guest access to whatever serves the selected machine, loopback host and port | A different service can inherit traffic. The owner accepts this risk and controls expiry and revocation | No persistent keys or handoffs |
| Verified app | An explicitly enrolled app, private until separately shared | Fresh proof of the same binding can preserve the URL and unexpired permissions across restarts | Separate key approval and acknowledgement of the exact keys before sharing |

Port sharing requires no app changes. A listener can change between checks.
A proxy or container can switch backends without changing its listener.
[Phase 0](phase-0-findings.md) explains why process information cannot
establish app identity. The [port sharing plan](phase-5-port-sharing.md)
separates today's consent and expiry rules from future automatic protections.

Enrollment is optional. The verified connector checks the dedicated app
certificate on the actual local connection. It proves possession of that
key, even after a restart. A shared TLS terminator cannot distinguish backends.
Keep this check for every enrolled view, including short-lived links.

## Decisions

| Question | Decision |
|---|---|
| Reopen a disabled web view? | Only the owner can explicitly reopen it at its old URL, after verification of the same app. Revoked access stays revoked. |
| Show stopped apps? | List running apps first. Dim stopped apps in a collapsible section. Keep the selected app visible. |
| When to retire? | Disable after 30 days of confirmed stopped time. Pause the clock while offline or unknown. A confirmed run resets it. Ordinary views also retain their rolling 90-day site expiry. |
| What if the verified app changes? | Block old access, end streams, suspend links and require owner review on a fresh origin. A verified binding can never fall back to port sharing. |
| What if an ordinary service restarts? | A live port link can reach the new listener. Warn before creation. Stronger change detection and reapproval are future work. |

A verified restart can retain the URL and existing valid permissions. A matching
executable and working directory alone cannot establish continuity. Port
consent never establishes a verified identity.

## What Bud records

| Concept | Meaning |
|---|---|
| Endpoint | An owner and machine's exact loopback host and port. The daemon also records the concrete address family used on a connection. |
| Listener instance | A socket and its serving process or group. Future observation can flag changes. It cannot establish a verified app or merge sites. |
| App | An owner-scoped record on a machine. Its opaque `app_id` identifies the record. Evidence from the daemon determines whether an endpoint still serves that app. |
| Generation | The service's monotonically increasing version of an app's approved binding. Invalidating a binding fences off old permissions and pending work. |
| Web view | A `proxied_site` with a browser hostname, linked to an app and generation once verified. Paths are per opening or attachment. A share has its own approved landing path. |

The service can track an endpoint before it can identify an app. Two endpoints
may serve one app. Two listeners on the same port may serve different apps.
Keep conservative grouping for personal-data disclosure and suspension until
Bud can prove the relationships. Grouping grants no routing authority.

## Responsibilities and ownership

- **Daemon** observes only requested endpoints. For verified apps it checks
  the actual HTTP or WebSocket connection before forwarding sensitive bytes
  and refuses a mismatch independently of the service. Keep process details local.
- **Service** owns the inventory, generation, owner decisions, browser origins,
  grants, shares, guest sessions, keys, limits and audit events. Authenticate
  reports through the current machine connection. Resolve the machine and owner
  from that connection. Never trust an owner supplied in a report.
- **Web and mobile** present state. Share creation requires consent for the
  exact endpoint or verified app and generation shown. An agent can open a
  view or report its state. It cannot confirm a replacement, revive a
  disabled site or authorize sharing.
- Resolve the signed-in owner before every management operation. Filter lists by
  owner in SQL, return 404 for another owner's resources and check the thread's
  machine grant on every thread operation. Check access before streaming updates.
  Stamp new records with `created_by_user_id` and `tenant_id` and constrain
  references by owner and machine. Preserve guest attribution and the absence of
  an acting user on guest traffic.

## Delivery and release conditions

1. [Verify connections](phase-0-connection-verification.md) on both supported
   operating systems before choosing the implementation.
2. [Report availability](phase-1-availability.md) without changing routing.
3. [Enforce identity](phase-2-app-identity.md) before consolidating any origins.
4. [Consolidate verified duplicates](phase-3-consolidation.md) in a coordinated
   migration. Historical URLs can stop working.
5. [Register apps](phase-4-registration.md) optionally for durable proof.
6. [Share an existing port](phase-5-port-sharing.md) with explicit owner
   consent, independently of further registration work.

Keep the trusted cohort boundary through the transition. Validate Phase 2
for verified apps and Phase 5 before opening port sharing to more owners.
The [other rollout requirements](../../TODO.md) still
apply, including a separate [share exchange origin](../../design/share-link-exchange-origin.md),
public suffix isolation and cross-process revocation before a second gateway.
If verification fails after deployment, stop protected traffic. Rollback must
never convert a verified share into permission to use a port.

For each implementation phase, record tested service, daemon and client versions,
deployment order, migration filenames and restart requirements. Update
[the protocol](../../docs/proto.md) with frame envelopes, capabilities, errors
and any SSE payloads. Use snake_case at the boundary. For schema work update
[the schema](../../service/src/db/schema.ts), run local `pnpm db:push` and
`pnpm db:generate` from `service/`, review checked-in migrations and rehearse
`pnpm db:migrate` on a disposable copy. Update the
[database](../../service/src/db/db.spec.md) and
[migrations](../../service/drizzle/migrations/migrations.spec.md) specs.
Add cross-owner and grant-removal checks to the
[auth checklist](../init-auth/validation-checklist.md).

## Implementation references

- [Daemon](../../bud/bud.spec.md), [dispatcher](../../bud/src/src.spec.md) and
  [local proxy](../../bud/src/proxy/proxy.spec.md)
- [Service proxy](../../service/src/proxy/proxy.spec.md), [routes](../../service/src/routes/routes.spec.md),
  [app keys](../../service/src/personal-data/personal-data.spec.md) and [agent tools](../../service/src/agent/agent.spec.md)
- [Workbench](../../web/src/components/workbench/workbench.spec.md),
  [thread hooks](../../web/src/features/threads/threads.spec.md) and [API types](../../web/src/lib/lib.spec.md)
- [Sharing design](../../design/web-view-sharing.md) and
  [sharing implementation](../web-view-sharing/implementation-spec.md)

Update the affected specs alongside each implementation change.

## Enrollment and cutover

Phase 0 ruled out process matching. This implementation brings forward the
dedicated certificate part of Phase 4. It supports a cooperating HTTPS app
that terminates TLS itself and keeps one dedicated private key for that
app alone. Someone who controls the app key can impersonate the app.
Shared development certificates, shared terminators, a copied key or a
different handler behind the same TLS key cannot establish distinct identities.
Do not enroll them. No automatic aliasing of localhost, IPv4 and IPv6, even
if the same certificate appears at two addresses.

1. Use a dedicated self-signed end-entity certificate with the exact loopback
   DNS or IP SAN and server authentication usage. Keep the private key with
   the app. Install only the public DER certificate under the daemon base
   directory as `web-view-apps/<target_host>-<port>.der`. Use the literal
   host, including `::1` for IPv6. Restrict writes to the owner. One example
   for an existing self-signed certificate follows.

   ```sh
   mkdir -p "$BUD_BASE_DIR/web-view-apps"
   openssl x509 -in app.pem -outform DER -out "$BUD_BASE_DIR/web-view-apps/127.0.0.1-3000.der"
   openssl x509 -in app.pem -noout -fingerprint -sha256
   ```

2. Start the HTTPS app, open that exact host and port in Web views, and
   compare the fingerprint with the app certificate from a trusted source.
   Only the owner can approve the proposal. A new site starts at `/` with
   no inherited permissions. To rotate, replace the file and app certificate,
   wait for review and approve a fresh URL. Removing registration retires
   the binding when observed. A disabled app with the same proven registration
   may reopen at its old URL after a separate owner decision.
3. Before the coordinated upgrade run [inventory.sql](inventory.sql) in a
   read-only session. Pause the gateways, workers and conflicting writers.
   Apply `0091_web_view_apps.sql` and `0092_retire_unbound_web_views.sql` together
   via `pnpm db:migrate`. The second migration **disables historical views,
   suspends outstanding links, invalidates sessions and grants, cancels pending
   requests and revokes old keys**. It preserves usage and decisions. No
   historical attachment can be proven equivalent, so none moves. Keep a
   backup and review affected owners before deployment. Schema push alone
   omits this data migration.
4. Deploy and restart service, daemon and web together from the same revision
   following `6ee8a26`. Enable the feature only on compatible machines.
   Mobile needs the review UI before it can enroll or reopen. Leave
   `PROXY_SHARING_ENABLED` off outside the trusted deployment. Unverified
   sharing additionally requires the owner ID in the comma-separated
   `PROXY_UNVERIFIED_SHARE_OWNER_IDS`, empty by default. Keep this restriction
   until the wider release checks pass. On failure stop sharing and
   protected traffic and repair forward. A service without binding
   enforcement is unsafe against these rows.
5. The local preflight after smoke cleanup counted one enabled site, no
   duplicates, links, keys or pending decisions. The local development database
   received the additive schema only. Rehearsed schema push and migrations on
   disposable databases and ran 0092 twice against populated isolated fixtures.
   Production inventory and customer cutover have not run. Review the owner
   machine list for retired addresses, paused labels and revoked key IDs.

The service represents an enrolled site's open-ended lifetime with the UTC
date 9999-12-31, keeping existing absolute date comparisons and wire shapes.
Only confirmed stopped time counts toward 30-day retirement. Sharing and
viewer session expiry remain independent. A watch reset can interrupt active
protected streams. A reconnect requires fresh proof.
