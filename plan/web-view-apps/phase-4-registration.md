# Phase 4 · Optional durable app registration

[Plan](implementation-spec.md) · [Previous phase](phase-3-consolidation.md) · [Port sharing](phase-5-port-sharing.md)

## When to do this

Owners can share an existing port indefinitely without registration.
Offer enrollment when they want Bud to check which app receives traffic.
Use the [Phase 0 results](phase-0-connection-verification.md) to identify
applications that need continuity across dev server restarts or a forwarding
layer such as Docker. Prioritize this work earlier for any case that requires
cooperation from the application. Keep other supported cases independent.

## Design work

- Keep application launch and supervision with the owner's existing tools.
  Document what identifies the application, how a restart proves
  continuity and how proof is tied to the actual request connection. Identifying
  a forwarder alone cannot establish the backend's identity.
- Require explicit owner enrollment for the app on that machine. Scope proof
  to that registration. Separate identity credentials from personal-data keys,
  guest tokens and Bud machine credentials. Keep secrets out of the browser,
  agent context, telemetry and audit events.
- Define storage, rotation, removal, machine transfer and recovery. Loss,
  conflict or revocation of registration must invalidate the binding and stop
  forwarding under the [Phase 2 rules](phase-2-app-identity.md).
- Preserve an origin and still-valid permissions across a proven restart only.
  Registration cannot grant data access, create a share or clear a suspension.
  A new registration cannot inherit the previous registration's permissions.

## Validation and rollout

- [ ] Verify a registered dev server can restart and keep the same URL without
      a new confirmation. Repeat through a supported container forwarder.
- [ ] Change the backend while the forwarder remains running. Verify the old
      authorization cannot reach the new backend.
- [ ] Test missing, expired, stale, copied and revoked evidence, machine
      replacement and removal while HTTP and WebSocket streams are active.
- [ ] Confirm unregistered apps retain the Phase 2 policy and a missing
      capability never weakens it.

Record the chosen design, limits and test evidence before scheduling a release.
Specify the capability and protocol, migration and credential lifecycle if
required. Ship service support first, then compatible daemons and any app
helper. Enable enrollment only for the combinations proven to work. If none
qualify, leave this phase deferred and retain explicit confirmation.

Dedicated self-signed TLS enrollment moved into [Phase 2](implementation-spec.md#enrollment-and-cutover).
Container attribution and automated credential provisioning remain future work.
