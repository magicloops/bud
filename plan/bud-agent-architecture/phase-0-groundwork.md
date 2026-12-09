# Phase 0: Groundwork

**Parent plan**: [implementation-spec.md](./implementation-spec.md)
**Status**: Implemented and committed (`5ed6e1d`, with phase 1); not deployed

## Objective

Clear the small debts that later phases would otherwise trip over, and verify
two facts the later designs assume. No product behaviour changes.

## Context

Source: the "Existing debt worth clearing first" list in
[the detailed design, §5](../../design/bud-as-agent-machines-and-terminals.md).
Items marked *(audit)* there were reported by a code audit and should be
re-confirmed in code before changing anything.

## Tasks

### Slice 0a: docs that are wrong today

1. AGENTS.md §4.3 names `terminal.run`, `terminal.send`, `terminal.observe`.
   The live tools are `terminal_send`, `terminal_observe`, `terminal_wait`
   (`service/src/agent/tool-definitions.ts`). Correct the table.
2. `docs/proto.md` shows `session_id` on `terminal.output` and
   `terminal.status`; the emitters do not send it. Fix the doc to match the
   code. Phase 1 moves these streams anyway.
3. `service/drizzle/migrations/migrations.spec.md`: snapshot range is stale.
4. `service/src/db/db.spec.md`: relationship diagram lists push endpoints
   under bud and omits `terminal_command`; index list mentions a removed table.
5. `design/bud-base-dir-and-local-identity.md` and
   `design/terminal-session-lifecycle-and-thread-uniqueness.md`: add a short
   "superseded in part" note at the top (base dir default; tmux).

### Slice 0b: one thread-creation path

1. Confirm whether the plain insert in `service/src/routes/threads/core.ts`
   and the legacy non-durable message path in
   `service/src/routes/threads/messages.ts` are still reachable, given that
   durable mode is described as always on.
2. If unreachable, delete them. If reachable, route them through the
   creation operation in task 3.
3. Extract a transaction-aware creation operation from
   `ThreadCreationRepository.create`
   (`service/src/routes/threads/creation-repository.ts:58`): it takes the
   caller's transaction, inserts the thread, and stamps owner and `tenant_id`
   from the Bud. (A thread has no origin column; origin stays on each
   caller's admission.) It opens no transaction of its own and
   admits nothing. `create` becomes a caller of it: it keeps its own
   transaction, receipt and `origin: "human"` admission.
4. Two live paths insert threads directly today, each inside a transaction
   that also admits the invocation and updates delivery state:
   - scheduled and event automation admission
     (`service/src/personal-data/automation-admission.ts:128`)
   - contact-bootstrap admission
     (`service/src/personal-data/bootstrap-admission.ts:87`)

   Neither stamps `tenant_id`. Move both onto the task 3 operation, passing
   their existing transaction and keeping their automation origin. They must
   not call the public `create`: it would open a second transaction, stamp
   `origin: "human"`, and leave a thread behind if the admission rolled back.
5. Phases 2 and 3 build every creation flow on the task 3 operation.

### Slice 0c: vestiges

1. `capabilities.max_concurrency` is hard-coded to 1 in the daemon and
   enforced nowhere. Remove it from `hello`, the service parser and
   `docs/proto.md`. This needs a daemon release; the service must tolerate its
   absence first.
2. The daemon's reconnect journal is read but never written. Decide: delete
   the read path, or write it. Recommendation: delete it now. Phase 2b does not
   rely on the report for terminal cleanup; it adds a confirmed close that
   reads the holder registry instead.
3. `terminal_command.thread_id` and `bud_id` have no foreign keys. Add the
   thread FK (set null). Leave `bud_id`; phase 2 renames it.

### Slice 0d: verifications (no code unless a gap is found)

1. **Provider prompt caching.** Confirm with live requests whether Anthropic
   requests are cached today. A grep found no cache breakpoints set in
   `service/src/llm/providers/anthropic.ts`, only usage read back. Phase 3's
   fork design and phase 4's reload-at-compaction rule both assume caching
   works. Record the result in `debug/` and fix separately if it is a gap.
2. **Mobile contract docs.** List the docs under `design/` and `reference/`
   that describe the terminal routes and `bud_id` on thread creation, so
   phases 1 and 2 know what to update.

## Findings (slice 0d)

### Provider prompt caching

Recorded in [debug/anthropic-prompt-cache-not-used.md](../../debug/anthropic-prompt-cache-not-used.md).
OpenAI and Bud-local ds4 requests are cached today (85% and 93% of input
tokens in local history). Anthropic requests are not: the provider sets no
`cache_control`, and every recorded call reports zero cache reads and writes.
This is a gap to fix before phase 3's cache acceptance item can pass for
Anthropic. It is not fixed in this phase.

### Contract docs that phases 1 and 2 must update

Terminal routes (`/api/threads/:thread_id/terminal/…`), which phase 1 moves:

- `docs/proto.md`
- `design/web-app-overview-and-ios-feature-parity.md`
- `design/mobile-terminal-events-handoff.md`
- `design/backend-web-better-auth-oauth-provider-spec.md`
- `reference/mobile-grid-contract-pack.md`
- `reference/MOBILE_TERMINAL_INPUT_CONTRACT_HANDOFF.md`
- `reference/terminal-stem-handoff.md`
- `reference/interrupt-affordance-handoff.md`
- `reference/IOS_TOOL_MESSAGE_HANDLING_BACKEND_REVIEW_REQUEST.md` and
  `…_BACKEND_RESPONSE.md`
- `reference/terminal-grid-*-handoff.md` (three files; point-in-time
  regression handoffs, so a note at the top is enough)

`bud_id` on thread creation and Bud-scoped routes, which phase 2 changes:

- `design/mobile-chat-thread-first-backend-contract.md`
- `design/mobile-claim-redirect-handoff.md` and
  `reference/IOS_MOBILE_CLAIM_REDIRECT_VALIDATION_HANDOFF.md`
- `design/mobile-push-notifications-for-unseen-agent-messages.md` and
  `reference/IOS_PUSH_NOTIFICATIONS_BACKEND_HANDOFF.md`
- `reference/IOS_FILE_VIEWER_HANDOFF.md` and
  `design/file-serving-user-initiated-viewer.md`
- `reference/IOS_PERFORMANCE_BACKEND_REQUESTS.md` and
  `…_BACKEND_QUESTIONS.md`
- `design/offline-bud-agent-turns.md`,
  `design/model-preferences-and-thread-overrides.md`

Mobile client code that calls these routes (in the separate mobile
repository): `BudApp/Chat/Backend/NetworkTerminalClient.swift`,
`NetworkThreadClient.swift`, `NetworkFileClient.swift` and
`NetworkChatBackend.swift`. The mobile client can still create a thread with
no opening message, so that branch of `POST /api/threads` stays.

### Other things confirmed while implementing

- The legacy non-durable message path was unreachable (the service always
  starts in durable mode) and was deleted. The empty-thread insert is
  reachable from mobile and now goes through `insertThread`.
- The thread has no origin column, so `insertThread` takes no origin; origin
  stays on each caller's invocation admission.
- `service/drizzle/migrations/migrations.spec.md` has no entries for
  migrations `0066` to `0069` (marked there with a `SPEC:TODO`).

## Spec files to update

- [ ] `AGENTS.md`, `docs/proto.md`
- [ ] `service/src/db/db.spec.md`, `service/drizzle/migrations/migrations.spec.md`
- [ ] `service/src/routes/threads/threads.spec.md`,
      `service/src/personal-data/personal-data.spec.md`
- [ ] `bud/src/src.spec.md`, `service/src/ws/ws.spec.md` (slice 0c)

## Impacted contracts

- [x] WSS protocol (removal of `max_concurrency`)
- [ ] SSE events
- [x] DB schema (one FK; `pnpm db:push` plus a checked-in migration)
- [ ] Agent tools
- [ ] Web UI

## Test plan

- Existing suites pass.
- Thread creation, for each of the UI path, automation admission and
  bootstrap admission: the thread inherits `tenant_id` and owner from its
  Bud; the admitted invocation keeps its origin (`human` for the UI,
  automation for the other two); a failure injected after the thread insert
  and before commit leaves no thread row.

## Rollout

- 0a, 0b, 0d: service only.
- 0c: service first (tolerate a missing field), then a daemon release.

## Acceptance

- [ ] AGENTS.md §4.3 matches `tool-definitions.ts`.
- [ ] One operation inserts thread rows; no other `insert` into `thread`
      remains outside scripts and tests.
- [ ] `max_concurrency` and the unused journal read are gone.
- [ ] A `debug/` note records whether each provider's cache is hit today.
