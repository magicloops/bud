# Web views that know what is running

**Status** — [Phase 1 availability](phase-1-availability.md) implemented.
[Connection verification](phase-0-findings.md) remains incomplete. Keep
sharing within the trusted cohort. The [phase index](web-view-apps.spec.md)
tracks delivery.

## Objective

An owner can see which apps are running and return to a verified app at a stable
URL. When another program takes its place, Bud stops forwarding, tells the owner
and keeps the previous app's permissions and browser state separate.

Today a web view saves a machine, host and port for 90 days. Guest traffic can
extend that lifetime. The [reuse rule](../proxy-origin-links.md) permits duplicate
views for different loopback addresses and concurrent opens. A saved address can
outlive several unrelated programs. We still need evidence about which of these
causes account for duplicates in production.

## Decisions

| Question | Decision |
|---|---|
| Reopen a disabled web view? | Only the owner can explicitly reopen it at its old URL, after verification of the same app. Revoked access stays revoked. |
| Show stopped apps? | List running apps first. Dim stopped apps in a collapsible section. Keep the selected app visible. |
| When to retire? | Disable after 30 days of confirmed stopped time. Pause the clock while offline or unknown. A confirmed run resets it. |
| What if the app changes? | Block the owner's view until the owner confirms the replacement. Give it a fresh browser origin. Pause shares and end guest streams immediately. |
| Can an unverifiable app be shared? | Only within the existing trusted cohort, with an explicit warning. Loss of previously verified identity always suspends access. Wider sharing requires verification. |

A verified restart can retain the URL and existing valid permissions. A matching
executable and working directory alone cannot establish continuity. Until Bud
can establish continuity, an ordinary dev server restart may require confirmation.

## What Bud records

| Concept | Meaning |
|---|---|
| Endpoint | An owner and machine's exact loopback host and port. The daemon also records the concrete address family used on a connection. |
| Listener instance | The running process or group serving that connection. Replacing a process can change the instance while keeping the endpoint. |
| App | An owner-scoped record on a machine. Its opaque `app_id` identifies the record. Evidence from the daemon determines whether an endpoint still serves that app. |
| Generation | The service's monotonically increasing version of an app's approved binding. Invalidating a binding fences off old permissions and pending work. |
| Web view | A `proxied_site` with a browser hostname, linked to an app and generation once verified. Paths are per opening or attachment. A share has its own approved landing path. |

The service can track an endpoint before it can identify an app. Two endpoints
may serve one app. Two listeners on the same port may serve different apps.
Keep conservative grouping for personal-data disclosure and suspension until
Bud can prove the relationships. Grouping grants no routing authority.

## Responsibilities and ownership

- **Daemon** observes only requested endpoints, evaluates local evidence and
  verifies the actual HTTP or WebSocket connection before forwarding sensitive
  bytes. It refuses a mismatch independently of the service. Keep process
  details local wherever possible.
- **Service** owns the inventory, generation, owner decisions, browser origins,
  grants, shares, guest sessions, keys, limits and audit events. Authenticate
  reports through the current machine connection. Resolve the machine and owner
  from that connection. Never trust an owner supplied in a report.
- **Web and mobile** present state and collect explicit confirmation for the exact
  app and generation shown. An agent can open a view or report its state. It
  cannot confirm a replacement, revive a disabled site or authorize sharing.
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
5. [Register apps](phase-4-registration.md) only where durable proof adds value.

Keep the trusted cohort boundary through the transition. Phase 2 must pass
before wider sharing. The [other rollout requirements](../../TODO.md) still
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
