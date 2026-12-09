# Initiative

Notification-only proactive work built on the existing automation rule/revision/delivery and invocation system. Google importance gates actionable/time-sensitive updates; context-aware judgment decides whether a verified iMessage is useful now.

Implementation and ownership contract: [plan](../../../plan/bud-initiative.md).

## Boundaries
- Existing automations own activation, versioned settings, schedules, pause/delete and durable execution.
- Source cursors and bounded evidence belong here; no parallel memory store or task queue.
- Model calls have no action tools and cannot choose an owner or recipient.
- Owner-visible cross-chat context excludes foreign, deleted and internal conversations.
- Notification pacing is contextual judgment, not a fixed time cooldown.
- Messaging owns verification, canonical transcript and provider delivery.

## Files
- `contracts.ts`: source page/lease, immutable evidence, notification execution and send/skip/defer contracts. Stored revisions name the exact verified recipient; collection does not choose one.
- `repository.ts`: leased source polling; atomic evidence/delivery/cursor commit; silent baselines and generation resets; current rule, owner, source grant, live conversation and destination reauthorization. Newer evidence versions invalidate older candidates. Notification authorization resolves relational delivery/revision rows, never untrusted message metadata.
- `repository.test.ts`: isolated PostgreSQL activation/selection, multi-account sources, exclusive leases, rollback/replay, grant resets/revocation, Calendar ACL loss/recovery, superseded evidence, internal chat reuse, forced pause cancellation, schedule isolation and trigger constraints.
- `context.ts`: SQL-owner-filtered, bounded context for judgment. At most 24 recent listed, undeleted human user/final-assistant excerpts (600 characters each), 20 recent actual/queued/uncertain phone messages (800 characters each), and 15 enabled schedules. History is capped at the lesser of the approved window and 30 days. Hidden, commentary, delegated and proactive rows are excluded. A scheduled notification reads only its approved origin chat and excludes its own rule from schedule duplication checks. A hash detects changed context before enqueue.
- `judge.ts`: tool-free, strict send/skip/defer JSON. Google must first pass the existing high-importance, directly relevant, actionable-or-time-sensitive gate. Explicit standing guidance is separate from untrusted evidence; the contextual decision considers resolved work, prior delivery and schedules without a fixed notification cooldown. Provider cancellation/deadlines, invalid output, tool attempts and oversized context fail closed. Model deferrals require a future evidence-supported time within seven days; schedule occurrences cannot defer.
- `executor.ts`: notification-only execution for approved initiative and reminder schedules through the durable invocation lifecycle. It normalizes Google evidence, loads current approved context, invokes the judge, and records decisions under the original invocation lease. Permanently incomplete evidence skips; transient failures/context changes use the existing durable deferred delivery with at most three reconsiderations of the same immutable item. No generic agent tool authority or human origin is fabricated.
- `judge.test.ts`: model transport/output boundary, actionable Google gate, strict authority/output fields, cancellation and timing cases with synthetic providers.
- `executor.test.ts`: real PostgreSQL canonical message/outbox/decision commit, reply history, owner/context boundaries, stale policy/lease and recipient checks, concurrent deduplication, reminder delivery, bounded reconsideration and existing postcommit transcript publication.

## Delivery
The messaging service takes the existing owner policy lock and verified connection lock, rechecks the exact active rule revision/source/destination and original running worker lease, then compares current context with the judged snapshot. The canonical assistant row (`model_visible:true`, `origin:automation`, `initiative:true`), outbox and send decision commit together. The existing PostgreSQL transcript feed publishes the committed row to the web; no duplicate SSE path or fake active phone turn is created.

The outbox claim rechecks approved notification authority independently of generic human phone replies. Pause/revision/source changes, cancellation, disconnect, deleted destination and phone-chat recovery cannot redirect old work. Uncertain provider outcomes retain the existing no-blind-retry behavior. Already begun provider calls cannot be recalled.

## Dependencies
Existing Google account authorization, Google importance normalizer/classifier, personal-data automation lifecycle, invocation leases and messaging outbox. No external queue or new package.

## Durable policy and storage
`initiative_source` records one selected account/service/calendar or conversation source per immutable rule revision. `initiative_item` stores bounded immutable evidence, its generation and decision. The existing `automation_delivery` gains an initiative item reference and retry attempt; exactly one of domain event, schedule occurrence or initiative item is required. Composite owner keys prevent cross-owner revision/source/item links. Google connection IDs remain evidence lineage rather than foreign keys that would block account removal; every use resolves current owner/grants.

Activation and source commits serialize on the existing owner policy lock. Resume/new revisions establish fresh baselines. A grant epoch change, expired provider cursor or definitive Calendar resource access loss retires the old evidence generation and cancels pending deliveries; admitted/queued sends fail reauthorization. Access-loss retries retain account authorization checks and restart from a silent baseline. Internal execution chats are unlisted and owned by the same Bud/user. Phone schedules remain separate invocations from ordinary schedules and have no action tools or personal-data scopes. Both notification paths require a cloud model and the verified destination's Bud.

Decisions use the original running invocation's lease/fence and persist a receipt in its canonical input metadata. Deferral creates another existing automation delivery for the same evidence; the executor bounds reconsiderations. The per-rule daily limit counts assessments, including skips, rather than texts. Historical evidence is retained with its rule for audit; this change adds no new retention service.

## Google source collector

- `google-source.ts` exports `collectGoogleSourcePage(input, options)`, typed
  source cursors and page transitions. It uses only `GoogleConnections.call`
  GET requests with the selected owner/account/service and read authorization.
  Optional worker checkpoints fence rule/source authority before and after
  reads; grant epoch and current scopes are independently checked throughout.
- `google-source.test.ts` exercises cold starts, page/batch continuation,
  expired tokens, replay identity, grant changes/revocation, cancellation,
  recurring-instance tombstones, all-day zones and incomplete snapshots using
  synthetic transport. No Google account or message delivery is involved.

The repository atomically persists each page's observations before its cursor
under a source lease. `ready:false` means more page or message-batch work remains.
`reset:true` starts a new snapshot generation and invalidates old pending work;
`getSnapshot` must read only the current generation. Baseline observations never
create notification deliveries. Initial activation, resume (new source state),
changed account grant and expired provider cursors establish silent baselines.

Gmail uses `/profile` to establish the current history ID without reading old
mail. Subsequent `/history` requests select `messageAdded`, then GET full messages
in batches of ten. The original history ID stays fixed across pagination until
the final response. A processed offset and prefix hash permit re-reading the
same page without storing all pending IDs; a changed prefix safely replays from
zero. Duplicate message
additions retain a stable `received:<message id>` revision. A history 404 silently
rebases; a message 404 means it disappeared before retrieval and does not wedge
the page. Imported messages older than source establishment are baseline-only.

Calendar uses `events.list` with `singleEvents:true` and `showDeleted:true`.
The initial expansion covers the previous day through the next **30 days**;
the frozen bounds stay identical across baseline pages. Incremental requests
retain the original sync token while paging and omit the API-forbidden time
filters. Events outside the window are baseline-only, except a known near-term
event moved outside it remains assessable. Seven days before window expiry the
collector drains current deltas, then refreshes the horizon in the same source
generation. Unchanged/newly encountered events remain baseline-only; changed
known events remain candidates and supersede stale evidence. Authorized deferred
candidates survive unchanged maintenance. This is source maintenance, not a
notification cooldown. Calendar updates outside this coverage are not promised
as proactive candidates. The provider expands recurrence into stable instance
IDs and `originalStartTime`; masters never become alert candidates.

Calendar 410 first persists an empty reset transition, then performs a new full
sync. A definitive Calendar 403/404 emits `initiative_source_access_lost` so the
repository fences queued evidence and invalidates its generation before retry;
restored access establishes a silent baseline. Rate limits, server failures and
API configuration errors are not treated as revoked permission.
Cancelled tombstones use saved prior evidence without an event GET. The
collection's IANA timezone fills missing all-day start/end/original-start zones.
An old event first encountered without prior evidence remains an update, so the
importance normalizer defers for missing context instead of inventing a creation.
Resource snapshots are capped at 32 KiB; oversized evidence becomes an explicit
incomplete marker, never a silently clipped factual assessment. Collection pages
are 25 entries, a Gmail history page may contain at most 10,000 distinct message
IDs in memory, durable cursors cap at 128 KiB, and a collection transition has a
60-second deadline. Oversized/malformed provider pages fail
without advancing the cursor. No content enters raw error messages.

Provider contracts: [Gmail history](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.history/list),
[Gmail profile](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile),
[Calendar synchronization](https://developers.google.com/workspace/calendar/api/guides/sync),
[Calendar list parameters](https://developers.google.com/workspace/calendar/api/v3/reference/events/list).

## Conversation discovery and source worker

- `conversation-source.ts` reads completed human invocations and their latest final
  reply from owner-visible, undeleted chats and Buds across the selected owner's
  account. Input rows explicitly hidden from the model, internal/unlisted threads,
  foreign ownership and automation/subagent invocations cannot trigger. Existing
  history is silently baselined at activation; pages contain at most 50 turns.
  A fixed database activation timestamp and durable source-generation evidence
  receipts prevent late transaction commits from falling behind a moving cursor. Bounded request/reply excerpts explicitly mark truncation.
- `conversation-source.test.ts` uses isolated PostgreSQL to verify baseline,
  cross-chat discovery, exclusions, replay and cancellation.
- `worker.ts` drains at most two leased source pages at a time and checks current
  authority before collection and before cursor/evidence commit. Google collectors
  additionally checkpoint each request. Pagination continues promptly; ordinary
  source polling retries after a minute. These operational timers do not govern
  whether notifications are helpful. Shutdown aborts collection and awaits it.
- `worker.test.ts` verifies exact selected account/calendar forwarding, paging,
  authority loss before collection/commit, private failure sanitization, empty
  claims and stop races. It makes no external requests.
