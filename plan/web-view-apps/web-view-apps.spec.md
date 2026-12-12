# Web view apps

This folder plans how Bud will distinguish a stopped app, a verified restart and a
different app using the same address. Start with the [implementation plan](implementation-spec.md)
for the decisions, ownership rules and release conditions.

## Phase index

| Phase | Deliverable | Status |
|---|---|---|
| [0 · Verify local connections](phase-0-connection-verification.md) | Evidence from macOS and Linux and a decision for each supported connection type | [macOS fixture results](phase-0-findings.md), Linux pending |
| [1 · Report availability](phase-1-availability.md) | Daemon watch, service inventory and web view state | Implemented in the working tree, macOS smoke tested |
| [2 · Enforce app identity](phase-2-app-identity.md) | Verified opens, consent, browser origins and personal-data permissions | Waiting for connection proof |
| [3 · Consolidate web views](phase-3-consolidation.md) | One active URL per verified app and a migration for duplicates | Planned |
| [4 · Register apps](phase-4-registration.md) | Durable identity for supported restarts and forwarded apps | Optional |

## Dependencies

Phase 0 determines what the daemon can prove. Phase 1 can ship even where
verification is unavailable. Phase 2 requires the Phase 0 evidence and Phase 1
inventory. Phase 3 uses the identity rules from Phase 2. Phase 4 extends the
supported cases without relaxing those rules.

The [proxy plan](../web-proxy/web-proxy.spec.md) and
[sharing spec](../web-view-sharing/implementation-spec.md) describe the existing
system. Track implementation and validation evidence in each phase as it lands.
