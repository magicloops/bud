# Plan: Two-way iMessage through Sendblue

## Context
- Current main provides Google services and the Bud/Machine agent architecture; importance evaluation remains a separate PR and no proactive watcher is added here.
- Related specs: [service](../service/service.spec.md), [agent](../service/src/agent/agent.spec.md), [database](../service/src/db/db.spec.md), [connected apps](../web/src/features/connected-apps/connected-apps.spec.md).
- Architecture baseline: main `d846e2b`, including #190's Bud/Machine split, delegated threads and Bud-owned content. It does not automatically share all chat history.

## Objective
Provide a complete, verified one-to-one text conversation with Bud over Sendblue. Hours or days between messages do not change its thread. The same canonical transcript is visible on bud.dev. Expose an owner-bound `imessage_send` agent tool and automatic final-answer delivery for incoming texts. Keep the routing seam explicit so the colleague's main-chat/memory architecture can replace it later.

## Design / Approach
- A signed-in viewer chooses an owned Bud and their E.164 phone number. Create one ordinary owned `Text Bud` thread and a short-lived, random, hashed link challenge. An authenticated Sendblue webhook carrying the challenge from the specified number to the configured Bud line verifies the connection. No outgoing verification message or third-party recipient selection.
- Store owner + stable thread UUID on the connection; derive the agent Bud from the current thread and machine access from that Bud's grants. Channel rows need no direct machine foreign key.
- One active connection per owner and one active owner per provider line/sender. Durable admission deduplicates provider message IDs, serializes conversation turns, and stamps owner/tenant. Inbound text never supplies owner or thread IDs.
- Route verified inbound messages through a narrow `routing.ts` seam into the existing human invocation system, with channel metadata. Require durable invocation mode. Cloud replies work with the daemon offline; existing device-tool constraints remain.
- Sendblue adapter owns provider contracts; service-owned durable delivery rows hold destination snapshots and stable message references. Verify the documented static webhook secret, line identity, sender identity, and message shape. Ignore outbound echoes and unsupported groups.
- `imessage_send` takes only text and targets the owner's linked conversation. Restrict initial execution to that linked thread to avoid ambiguous replies. Save sent text in the canonical conversation with source tool/turn identity. Final-answer delivery uses the same queue and suppresses a duplicate final send when that turn already queued an explicit tool message.
- Recheck connection/ownership before dispatch, cancel unsent work on unlink, and expose delivery state. A lost Sendblue send response is an uncertain outcome, not an automatic retry: the documented Idempotency-Key header is supplied without assuming undocumented retention/replay guarantees. Callback and message-handle reconciliation must not create duplicate sends.
- Incoming attachments and group conversations are out of scope for this text-first release. Pending consent/structured UI tasks link back to signed-in Bud rather than treating arbitrary text as approval.
- Shared memory, other-user messaging, Google watching, unsolicited proactive outreach, and main-chat/subagent redesign are out of scope. This PR documents their integration seams.

## Ownership
- Browser viewer comes from Better Auth; cookie mutations require trusted Origin. All inventory and mutations filter by owner in SQL and authorize the current thread and its Bud before use. Foreign resources return 404.
- Connection and delivery rows include created_by_user_id and tenant_id. User and assistant transcript messages inherit the conversation owner; incoming runs use existing durable owner stamping.
- Provider authentication proves the sender of a webhook; the expiring linking challenge proves its association to a signed-in Bud account. Unknown senders cannot start agent runs or access account data.

## Spec Files to Update
- [x] New messaging folder spec and service source spec
- [x] Agent contracts/tool/transcript spec
- [x] Database and generated migration spec
- [x] Connected apps and Settings specs
- [x] Auth validation checklist and setup/migration documentation

## Impacted Contracts
- [ ] WSS protocol (unchanged)
- [ ] SSE event shapes (reuse existing transcript events)
- [x] DB schema: local db:push and generated checked-in Drizzle migration
- [x] Agent tools
- [x] Web UI

## Test Plan
Provider fixtures and authenticated route checks; real isolated PostgreSQL for link expiry/replay, owner isolation, atomic inbound admission/deduplication, persistent routing, explicit-tool/final delivery, ordered work, unlink, uncertain sends, callback reconciliation and restart recovery. Web tests cover verified linking and stale-account state. Build/lint and relevant regression suites. A live Sendblue round trip requires configured credentials, a public webhook URL, and a user-verified test phone; document any remaining live gate honestly.

## Rollout and Future Migration
Apply generated schema migration before enabling service messaging. Configure Sendblue webhook secret, API credentials, sender line and public callback base; use durable invocation mode. Deploy service then web. No daemon/mobile upgrade required for text/cloud work.

The main architecture is now integrated: routing uses canonical thread creation and granted default-machine presence, and migration 0086 follows main's history without replacing any old snapshot. Future changes must preserve connection IDs/thread UUIDs/provider message IDs and delivery records. If a future main chat has a different thread ID, move the connection explicitly after draining pending deliveries and define transcript/context transfer; never silently select the most recently active thread. Shared memory attaches to normal context construction; transport does not own memory.

## Original pre-main validation
- Service: 1,137 tests pass; web: 285 unit and 151 render tests pass, all without skips.
- Service/web production builds pass. Targeted lint has no errors; service reports 24 nonblocking return-type warnings.
- Local schema push and independent checked-in migration execution pass against isolated PostgreSQL.
- Real service startup/readiness, anonymous/provider authentication rejection and graceful messaging-worker shutdown pass with fake credentials and external requests blocked.
- Real conversation/agent/history round trip passes with fake transports and a simulated three-hour gap. Subsequent dedicated-number live tests passed before main integration; see the separate live debug notes.
- See [validation details](../debug/two-way-imessage-validation.md) and [setup steps](../docs/imessage.md).

## Follow-up: offline feedback and chat deletion
- Queue a deterministic offline notice for an incoming verified text when the device is disconnected, while keeping cloud chat available. Provider retries must not duplicate notices.
- If the linked web chat was soft-deleted, the next new text starts a fresh Text Bud chat under the same owned Bud and preserves the verified phone link. Deleted content stays deleted; old invocations and deliveries must not move to the new chat.
- Reuse current connection/delivery tables and ownership boundaries. Cover both behaviors with real PostgreSQL integration tests and the normal durable conversation/outbox test.
- Specs affected: messaging folder and `docs/imessage.md`. Reproduction and limits: [debug note](../debug/imessage-offline-and-deleted-chat.md).

## Update onto main before PR

The user requested latest main and a PR on `prashanth/imessages`. Main at
`d846e2b` now includes the Bud/Machine split, delegated threads and Bud content.
Preserve the tested pre-update runtime in a separate local checkout, then base
the unpublished iMessage changes on current main. Previously published Google
and importance work stays in its own history/PRs.

- Preserve channel identity, transcript IDs, verification and delivery records.
- Create chats through the new thread creation helper so Bud model and content
  defaults are captured. Resolve machine presence through the Bud's grants.
- Keep all channel sends human-originated; delegated work returns to its parent
  rather than acquiring phone authority. Preserve hidden-notice filtering across
  forked context and existing unlisted-thread notification behavior.
- Regenerate messaging schema migration after main's current migration chain;
  validate with an isolated PostgreSQL database and the complete relevant suites.
- Update migration, routing and rollout documentation before the requested
  commit and PR. Retain the working dedicated-number runtime during integration.

Current-main validation: service/web builds pass; full web suites pass 328 unit
and 240 render tests. The complete backend run and corrected fixture reruns have
no unresolved failures; one optional local-certificate WSS test is skipped.
The final messaging suite passes 103 tests, including concurrent multi-user
shared-number routing. See [integration results](../debug/imessages-main-integration.md).
