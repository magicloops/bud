# threads

Thread-route submodules split out of the top-level `routes/threads.ts` composition root.

## Purpose

Keeps browser-visible thread ownership checks explicit while splitting the old monolithic thread transport file into smaller route groups:
- core thread CRUD
- message history/create flows
- read-watermark updates for unread-attention state
- agent state/stream/cancel and structured question-response submission
- terminal create/ensure/input/history/snapshot/stream
- user-clicked file viewer session creation

## Files

### Shared read loaders and `open.ts`

`state-loader.ts` resolves the current authorized machine inventory including
online CLI compatibility. For model inspection and budget estimation,
`loadInspectionContext` uses `InvocationRepository.reservedContext` scoped by
viewer and thread, even with a separate worker. It uses the reserved origin,
model and reasoning, or previews a human turn with the thread defaults.
Reuse a live budget only for its matching active turn. The result describes
current eligibility, which can change before the next provider request.

`summary-loader.ts` owns the list/open summary projection (attention, model and
terminal fields). `message-loader.ts` owns the bounded history query and settled
timings. `state-loader.ts` shares the authorized durable/runtime projection;
ordinary `/agent/state` never reconstructs context. The dedicated authorized
`/context-budget` route owns optional reconstruction.

`GET /api/threads/:threadId/open?limit=100` authorizes the thread, accepts limits
1–200 and returns `thread`, `transcript`, `agent_state`, `stream_cursor`, and
`included:{web_view:false,browser:false,context_budget:<supplied>}`. No optional resource
or idle budget reconstruction runs. Both runtime overlays and attachment use the
same snapshot captured synchronously before canonical reads; no later cursor can
replace it. Required-load failures fail the response. This compound read is not
an atomic DB snapshot. Client adoption awaits complete transcript publication and
replay reconciliation tests.

### `creation-repository.ts` and `creation-repository.test.ts`

Atomic opening-message creation, owner/key fingerprint receipts, current-state
retry recovery and post-commit invocation publication. PostgreSQL tests cover
concurrent retries, rollback at each insert, owner/tenant inheritance, deletion
tombstones and execution of the exact generated migration.

`insertThread` stamps `thread.bud_commit` from the locked Bud's current
`content_commit` for new chats and forks. Owner and CLI starts capture
this revision alongside the conversation boundary. Keyed retries return
the same thread and revision even after another publication.

Every way of starting work is one operation with two independent choices
(design D8): `BudChoice` (`existing`, `new`, `clone`) and `ThreadContext`
(`fresh`, or `fork` of a thread at its current end).

- `resolveBudChoice(tx, owner, choice, provenance?)` finds, creates or clones
  the Bud inside the caller's transaction. A new Bud's `machineIds` must be the
  owner's.
- `ThreadCreationRepository.create(…)` is the thread with its first message.
  It takes an optional `bud` choice, `context`, `origin` and provenance
  (`createdByThreadId`, `listed`). A creation the caller refuses in `prepare`
  leaves nothing behind, a Bud made for it included.
- `ThreadCreationRepository.createWithoutMessage(…)` is the same operation
  with no first message: a forked thread nobody has typed in yet, or
  (`context: null`) a cloned Bud with no thread. With a key it is idempotent
  through the same receipts.
- A fork is on its source's Bud (`fork_requires_same_bud`), locks the source
  row while it reads the boundary (`../../agent/fork-context.ts`), starts on the
  source's model, retains the inherited checkpoint for history, continues
  the source's terminal handle counter, and needs nothing from a machine.
  Covered against PostgreSQL in `../../agent/fork-context.test.ts`.

`insertThread(tx, …)` is the one place a thread row is inserted. It runs in the
caller's transaction, checks that the owner owns the Bud, stamps the Bud's
tenant and admits nothing. Its callers are `ThreadCreationRepository.create`,
the empty-thread branch of `POST /api/threads`, automation admission and
contact-bootstrap admission; each keeps its own transaction and invocation
origin. No other code inserts into `thread` (scripts and test fixtures aside).

`POST /api/threads` accepts `opening_message` using the message schema and requires
`creation_key` (1–128 characters) on that path. Viewer and Bud authorization precede
the transaction; a locked owner/Bud check repeats inside it. A fresh request returns
201 with `thread_id`, `thread`, `message`, `invocation` and `agent`; equivalent
retries return 200 with stable identities and current durable state. Conflicting
semantic input returns 409 `creation_key_conflict`; a deleted result returns 404.
Legacy mode returns 503 `durable_admission_required` without creating a thread.
Empty thread creation retains its existing response. No stream cursor is supplied.
The explicit initial thread model precedes an opening-message override. Retries
do not re-resolve defaults, validate model availability or generate another title.

### `shared.ts`

Shared Zod schemas, cursor helpers, model-selection serialization/metadata helpers, ownership-aware thread lookup, and Bud-local model availability validation helpers.

### `core.ts`

`GET /api/threads` and the list feed return listed threads only (`listed` on
the thread and on its Bud, filtered in SQL by `loadThreadSummaries({ listedOnly })`;
the feed ignores an unlisted thread it never showed and removes one that was
just unlisted). `GET /api/threads/:threadId/started` returns the threads a
thread's agent started with `state` and `started_count`
(`loadStartedThreadStates`). `PATCH /api/threads/:threadId/listed` lists or
unlists a thread. `POST /api/threads/:threadId/cancel` also stops threads the
thread started (`cancelStartedThreads`).

`POST /api/threads/:threadId/fork` forks an owned thread on its own Bud through
`createWithoutMessage` and returns `{ thread_id, thread }`. Serialized threads
carry `forked_from_thread_id`, `created_by_thread_id` and `listed`.

Thread list/create/read/delete routes plus `PATCH /api/threads/:threadId/model-preference` for owned model/reasoning selection persistence.

### `core.test.ts`

Focused route-handler coverage for thread-list serialization.

**Current Coverage**:
- `GET /api/threads` maps unread-attention state into `has_unseen_attention` and `last_attention_kind`
- thread-list serialization includes stored/effective model-selection fields
- `PATCH /api/threads/:threadId/model-preference` persists a validated concrete selection and rejects missing models
- `PATCH /api/threads/:threadId/model-preference` rejects unavailable
  Bud-local ds4 before updating the thread

### `messages.ts`

Thread message history, read-watermark, and create/send routes, including follow-up supersession of pending `ask_user_questions` prompts, first-message title kickoff, and user-message `path_context` stamping from cached terminal cwd when available. Create-message responses include the full serialized user message so clients can replace optimistic rows with canonical timestamps and metadata.

Message history returns normal user/assistant/tool/system transcript rows plus persisted `role: "reasoning"` display artifacts and `role: "compaction"` marker rows (one per completed context checkpoint; `content` is the summary the model now carries — see `agent/compaction-message.ts`). Both artifact kinds are browser-visible, owner-scoped through the same route, and intentionally excluded from model-visible reconstruction, thread previews, attention, and push notification side effects.

Create-message now resolves the current Bud environment before agent startup, but it does not run preflight context sync or `terminal_observe` before persisting the user message. When the Bud is offline, the route skips cached terminal path-context stamping, still persists the user message, and starts an offline-aware agent turn. Successful create responses include an `agent` object with `started`, `mode`, `machine_status`, and `stream_cursor` so clients can treat Bud-offline startup as a successful send rather than a failed request.

Terminal freshness is handled inside `AgentService` before provider calls: if DB/runtime state shows terminal output, cwd, readiness, or human input may be newer than the latest model-visible terminal tool result, the provider request receives a transient freshness hint telling the model to call `terminal.observe` when terminal state matters.

### `messages.test.ts`

Focused route-handler coverage for the thread read-watermark route.

**Current Coverage**:
- `POST /api/threads/:threadId/read` upserts the watermark when the seen message is newer
- stale read-watermark updates return `updated: false` and do not rewrite the row
- message history serialization preserves intermediate assistant `metadata.assistant_phase: "commentary"`
- message history serialization includes persisted `reasoning` rows while keeping them display-only
- create-message rejects invalid explicit model/reasoning selections before duplicate lookup or persistence
- create-message rejects ds4 `max` reasoning while the effective ds4 context
  window is below the 393,216 token max-thinking requirement
- create-message rejects unavailable Bud-local ds4 before user-message insert

### `agent.ts`

Agent runtime routes for `/agent/state`, `/agent/stream`, `/cancel`, `/waits`, and `ask_user_questions` response submission.

**Behavior**:
- `GET /waits` returns the thread's pending `thread_wait`s with each awaited thread's state (`listPendingThreadWaits`, owner-scoped in SQL). `POST /waits/stop` `{ thread_id? }` stops one awaited thread or every unfinished one outright (`InvocationRepository.stopThread`, then `AgentService.cancelThread` for each thread touched); only unfinished targets of this thread's pending waits can be named (`unfinishedAwaitedThreads`), anything else is `404 awaited_thread_not_found`. Nothing is admitted to the stopped threads; their running terminal commands get ctrl+c (`cancelThread(…, { interruptCommands: true })`), as do those of threads stopped by `/cancel`'s cascade (the cancelled thread's own terminals are left alone)
- authorizes the owning thread before state reads, SSE attach, cancel, or question-response submission
- enriches `/agent/state` with the owning Bud's current `environment` snapshot on idle and active responses
- enriches `/agent/state` with a best-effort `context_budget` snapshot after authorization, using only a runtime decision for the matching active turn; idle reconstruction moved to GET `/context-budget`
- passes through runtime-only `last_error` snapshots so fast non-cancel agent failures can be recovered by `/agent/state` without creating transcript rows
- passes through `draft_assistant.started_at` so refreshes can recover active assistant draft timing from service timestamps
- passes through `draft_reasoning` snapshots so refreshes can recover visible in-flight provider reasoning before the durable reasoning row is emitted
- reconstructs a pending `browser_request_handoff` in the existing `pending_tool` shape from the owned durable handoff and waiting invocation, including its turn identity; stale browser prompts are removed after resolution even when process-local runtime state is empty or outdated
- `/agent/stream` may emit additive `agent.compaction_start`, `agent.compaction_done`, and `agent.compaction_failed` activity markers from `AgentService`; they omit replacement histories. Successful compaction may include an optional post-compaction `context_budget` snapshot and (additive) `message`, the persisted `role: "compaction"` transcript row for the checkpoint.
- `/agent/stream` emits `agent.reasoning_start`, `agent.reasoning_delta`, and `agent.reasoning_done` for visible provider reasoning, with `agent.reasoning_done.message` carrying the persisted `role: "reasoning"` row
- `/agent/stream` failed `final` events carry sanitized `error`, `error_code`, and `retryable` fields rather than raw provider or daemon transport messages
- accepts `POST /api/threads/:threadId/agent/question-requests/:requestId/responses`
- validates submitted answers against the persisted question request row
- returns whether the accepted response continued a live tool call, created a fallback user message, or matched an already-answered idempotent retry
- logs known question-response failures with thread/request/viewer ids plus a redacted response-body summary that omits raw freeform answer values

### `agent-question-response.test.ts`

Focused route-level integration coverage for structured question-response submission.

**Current Coverage**:
- `/agent/state` includes runtime `last_error` after authorization
- `/agent/state` includes runtime `draft_reasoning` after authorization
- owned submissions call `AgentService.submitQuestionResponse(...)` and serialize accepted continuation status
- unauthenticated callers receive `401`
- signed-in non-owner and cross-thread/missing request submissions receive `404`
- repository/request validation failures map to stable route errors
- malformed stored question requests fail closed with a service-side contract error
- validation-failure logs include safe diagnostic shape without raw text answer values

### `model-context.ts`

Read-only "model view" route: `GET /api/threads/:threadId/model-context`
(design/full-transcript-mode.md approach B; plan/model-view-transcript-mode.md).

**Behavior**:
- authorizes the owning thread first (`401` unauthenticated, `404` non-owner) before any load
- resolves the thread's effective model/reasoning exactly like the agent loop, runs `AgentConversationLoader.loadWithDiagnostics` for that provider, then inserts the Bud environment's runtime instructions with `applyRuntimeInstructionsWithSources`
- serializes canonical messages to snake_case blocks with per-message provenance (`source`) and per-message token estimates; adds the environment's tool list, tool-schema tokens, compaction boundary, the system prompt `scope`/`version`, `turn_active`, and the same accounting used by `/context-budget`
- model-view per-message/top-level token counts remain heuristic composition; nested `context_budget` is the shared provider-anchored utilization total when compatible
- `buildModelContextDocument` / `serializeCanonicalBlock` are pure and unit-tested; the handler is thin

### `model-context.test.ts`

**Current Coverage**:
- route registration, `401` unauthenticated, `404` for signed-in non-owners with no conversation load
- document serialization: provenance kinds in order, string content normalized to a text block, `assistantPhase` → `assistant_phase`, nested tool results, redacted reasoning payloads dropped, per-message tokens summing (with tool schemas) to `estimated_input_tokens`
- misaligned provenance is rejected

### `files.ts`

Thread-scoped file viewer route for `POST /api/threads/:threadId/files/open`.

**Behavior**:
- authorizes through `requireAuthorizedThreadAccess(...)` and derives `budId` from the owned thread
- accepts workspace-relative path candidates and absolute POSIX candidates
- rejects home, parent traversal, Windows, URL, NUL, empty, backslash, and directory path forms at the service boundary
- requires file-read transport availability and daemon `files.resolve.absolute_posix` capability before absolute POSIX preflight
- sends daemon `file_resolve` for absolute POSIX inputs and creates sessions only from daemon-approved results under a known root (`workspace`, or `fs` for files outside the daemon's workspace)
- parses optional line/column metadata and carries it into display metadata and viewer hints
- loads the clicked source message by authorized thread/user and copies trusted `metadata.path_context` into file-session display metadata
- omits message-time path context for absolute POSIX opens because the absolute candidate resolves through daemon policy rather than cwd context
- creates a viewer-owned `file_session` under the resolved root (`workspace` unless the daemon returned `fs`), with `stat/read/range` permissions, the default short TTL, and a 1 MiB preview byte cap
- persists daemon preflight content identity on absolute POSIX sessions
- stores click source metadata such as assistant `message_id` / `client_id` when supplied by the UI

### `terminal.ts`

Thread-scoped terminal routes for session create/ensure/read, snapshot, SSE attach, human input/interrupt/resize, and history reads (terminal proto 0.3).

Many terminals per thread (agent-architecture phase 1): the routes live under `/api/threads/:threadId/terminals`. `GET /terminals` lists the live terminals; `POST /terminals` opens one through `TerminalSessionManager.openTerminal` (`ensure_default` for the pane's first view, otherwise an explicit open with `cwd`, `label` and an idempotent `request_key`; `409 terminal_limit_reached` at the cap); `DELETE /terminals/:sessionId` closes one. Every other route is `/terminals/:sessionId/{ensure,snapshot,stream,input,interrupt,resize,history}` and resolves the session with `getThreadSession(threadId, sessionId)` after authorizing the thread, so a session id from another thread (or a closed one) is `404 no_terminal_session` before any listener is attached or byte read. The thread-level routes are deleted. Lost terminals (agent-architecture phase 1b): a terminal in state `lost` serializes with `lost_at` and `lost_reason`; `ensure`, `snapshot`, `interrupt`, `input` and `resize` answer `409 { error: "terminal_lost", session_id, lost_reason }` for one without sending anything to the machine (a snapshot that finds the holder gone mid-request answers the same); `POST /terminals/:sessionId/restart` calls `TerminalSessionManager.restartTerminal` and returns the terminal, or `409 not_lost`, `503 machine_offline`, `404 no_terminal_session`. The stream route still attaches for a lost terminal: it touches nothing on the machine and is how a viewer learns of a restart. Thread summaries (`summary-loader.ts`: list, detail, owner feed) carry `terminals: [{ session_id, handle, label, state, is_default }]` from a correlated subquery instead of `session_id` / `session_state` / `has_terminal_session`, so a thread with several terminals is still one row.

- The stream route treats `Last-Event-ID` as the stringified byte offset the client last applied: a numeric cursor triggers durable output replay from that offset (via `readOutputRange`, internally paginated) before attaching live, with offset-based dedupe between replayed and live `terminal.output` events. `?from_offset=<n>` carries the same cursor via the query string for first connects (browsers cannot set `Last-Event-ID` on a fresh EventSource) and wins over the header when both are present. Non-numeric/absent cursors fall back to the in-memory buffer replay. Output SSE events carry offset ids; `terminal.event` and other non-output events carry no id.
- `GET /terminal/snapshot?lines=<N>` (default 1000, cap 2000) serves the Phase 3 line-oriented initial render: it observes the daemon emulator's `history` view (scrollback text) then its `screen` view on the same session and responds with `{ session_id, mode, integration, alt_screen, history_text, screen_text, cols, rows, ring_next_offset }`. `ring_next_offset` comes from the SCREEN observe (the daemon's `terminal_observe_result` watermark) so resuming the stream via `?from_offset=ring_next_offset` yields no duplication; a line that scrolls off between the two observes is lost from the snapshot only (accepted). Errors: `404 no_terminal_session`, `503 machine_offline` (pre-check plus observe-time race), `502 observe_failed` on daemon observe failure/timeout. Mode/integration fall back to the runtime context and the watermark to the durable stream offset for older daemons that omit observe facts.
- The history route serves `since_offset` reads through `readOutputRange(...)` (covering-chunk trim, explicit `truncated`/`next_offset`) and tail reads through the byte-budget `tailOutput(...)`.
- The interrupt route sends a human Ctrl+C as a dispatch-only `terminal_send` (no `wait_for`/`await` field) and rejects older pending terminal waits as `interrupted`, so a long awaited agent tool can return a conservative tool result instead of remaining pending for the full awaited budget. The HTTP response keeps the `submitted` field name (mapped from the runtime's `dispatched`).

### `terminal.test.ts`

Focused route-handler coverage for the terminal interrupt route, the snapshot route, and the offset-resume SSE stream (durable replay from `Last-Event-ID` and `?from_offset`, overlap dedupe against live events, verbatim `terminal.event` forwarding). It also covers the collection routes (list; default and explicit open with the request key passed through; strict body; the `409` cap response; close) and asserts that every per-terminal route returns `404` for a session the thread does not own without touching the terminal or attaching a stream listener.

**Current Coverage**:
- owned terminal interrupt returns dispatch metadata from the terminal manager
- missing active sessions return `404 no_terminal_session`
- snapshot observes history-then-screen, reports the screen observe's `ring_next_offset`, caps `lines` at 2000, falls back to runtime context/stored watermark for older daemons, and returns `401`/`404`/`503`/`502` on the auth/no-session/offline/observe-failure paths
- `?from_offset` stream resume replays durable output from the cursor before live events, filters overlapping live chunks, and wins over a conflicting `Last-Event-ID` header

### `files.test.ts`

Focused route-handler coverage for the thread file-open route.

**Current Coverage**:
- unauthenticated requests return `401`
- signed-in non-owner thread requests return `404`
- owned requests create viewer-scoped file sessions with thread ownership, viewer byte cap, permissions, path metadata, and viewer hints
- absolute POSIX opens call daemon preflight and persist resolved metadata
- unsupported URL-style path forms return `400 invalid_file_path`
- daemon outside-root absolute denials return `403`

### `registration.test.ts`

Regression test for the split thread-route registration surface.

**Current Coverage**:
- the split core/message/agent/terminal/file modules register the expected endpoint set
- route registration remains duplicate-free after the decomposition

## Ownership Notes

- every exported route module resolves thread ownership at the route boundary through `requireAuthorizedThreadAccess(...)`
- SSE attach happens only after ownership is resolved
- terminal routes still stamp and enforce the owning human through the terminal runtime
- file viewer session creation stamps the acting viewer on `file_session.created_by_user_id` and never trusts a client-supplied Bud id
- thread model-preference updates resolve through the same owned-thread boundary and return `404` for signed-in non-owners
- question-response submission resolves the thread owner first, loads requests by `(thread_id, question_request_id)`, stamps `answered_by_user_id`, and returns `404` for cross-thread or cross-user request ids
- normal message creation resolves ownership first, returns duplicate `client_id` retries with the serialized existing message before side effects, then asks `AgentService` to close pending question requests as skipped before persisting and returning the new serialized user message
- create-message derives Bud environment from the owned thread's Bud id; clients cannot supply or override the environment/Bud identity used for offline startup
- thread creation, thread model-preference updates, and fresh message sends
  validate `ds4-deepseek-v4-flash` against the owned thread's Bud before
  durable side effects; absent/offline/unhealthy Bud-local ds4 returns
  `424 local_model_unavailable`

---

*Parent spec: [../routes.spec.md](../routes.spec.md)*

## Optional durable admission mode

Durable admission is the only message path: the service always starts in durable mode, and the legacy detached-turn branch of `POST /messages` was removed (agent-architecture phase 0). Without a durable repository the route returns `503 durable_admission_required`. Message creation uses atomic message/invocation admission and returns canonical `invocation` plus `agent.started: false, queued: true`. Retries of existing messages recover their invocation identity. New admissions do not supersede pending questions or launch a detached turn. Thread model preferences and message metadata commit with admission.

`/agent/state` adds up to 50 owner-scoped recent/reserved `invocations` and up to 20 persisted `pending_questions`, allowing recovery independent of process-local runtime state. `/cancel` stamps durable cancellation before stopping the local executor. Answer responses may report `continuation: "durable_invocation"` and `invocation_id`; they do not create legacy fallback messages. Ownership is resolved before these reads/writes, and repository queries repeat owner/thread filtering. Route fixtures and PostgreSQL tests cover the integration; real OAuth and both-client adapters remain gates.

`POST /api/threads/:threadId/agent/invocations/:invocationId/abandon` requires the
owned thread and body `{ acknowledge_possible_effects: true, expected_updated_at:
"<ISO timestamp from invocation state>" }`. Only `needs_review` work can be
abandoned; a changed state returns 409, wrong owner/thread/id returns 404, absent
authentication returns 401, and missing acknowledgement returns 400. An already
abandoned invocation is idempotent. The transaction preserves uncertain action
intents, records an owner-stamped review action, fences the old lease and releases
the reservation with `user_abandoned_after_review`. It neither cancels a newer
local turn nor sends/replays terminal commands. Response is `{ invocation }` using
the existing canonical serializer. Legacy mode returns 404 for this operation.

Durable `/agent/state` also returns `pending_data_requests`, bounded to 20 owned
pending requests joined to their reserved invocation and waiting action. Each
entry includes request/turn/call/client IDs, creation time and the public request
serializer. The route authorizes the thread before repository reads; SQL repeats
owner/thread/action matching. Approval and cancellation remove the pending entry.
This recovery works independently of the process-local pending tool snapshot.

Durable `/agent/state` also returns `pending_automation_requests`, bounded to 20
owned pending proposals with matching reserved invocation and waiting action.
Entries contain `proposal_id`, `turn_id`, `client_id`, `call_id`, `proposal` and
`created_at`. Thread authorization precedes repository access, which repeats
owner/thread filtering. Route fixtures verify no proposal reads for anonymous
or non-owner callers and recovery with an empty process-local pending tool.

Existing-contact reviews use the separate `pending_bootstrap_requests` array with
the same bounded, owner/thread/action-bound identity envelope and public bootstrap
proposal serializer. It is present in durable mode even when new proposal issuance
is disabled, allowing recovery of existing work. Route tests verify authorization
before reads, an empty runtime snapshot and removal after resolution.

## Model preference intent and retirement

Thread creation with no explicit selection leaves model/effort null. Normal
message admission resolves stored preferences or the service default without
writing the resolved fallback/default back into the thread. Explicit supported
requests and model-preference PATCH remain deliberate preference writes.
Known retired client submissions may fall back at message admission. Serialized
threads add nullable `model_warning`; message selection metadata records
`model_fallback_from` and `reasoning_adjusted` when applicable. All reads/writes
retain the existing authenticated owner checks and owner stamping.

Browser handoff recovery does not overwrite a different running or completed
turn's runtime identity. Stop can also cancel a non-reserving browser handoff when
no active/queued run takes priority. Browser inventory remains the separate source
for the paused-browser notice; private control no longer prevents chat admission.

## Inline browser waits

Authorized `/agent/state` adds `pending_browser_waits` with original turn,
invocation and pending-tool identity (bounded 50, owner/thread SQL scoped).
`POST /cancel` optionally accepts `{invocation_id}`; the ID is re-resolved by
owner/thread. Missing/foreign IDs return 404. Canceling an older waiting invocation
does not stop a different active runtime turn. Existing bodyless cancel is unchanged.

## Settled turn timing

The paged messages response adds `turn_timings: [{turn_id,work_duration_ms}]`.
After existing viewer/thread authorization, one bounded invocation query uses the
page's distinct turn IDs plus owner and thread predicates. Nonterminal turns are
omitted; unknown terminal/review totals are null. `/agent/state.invocations` exposes
the same optional settled field through invocation serialization. No model context
or message payload is rewritten; no additional endpoint or ownership authority.

## Stable conversation ordering

`core.ts` orders owned lists by `last_conversation_at`, `created_at`, then
`thread_id`, all descending. `shared.ts` and list responses expose the canonical
ordering timestamp independently of generic activity.

`list-stream.ts` registers `GET /api/me/thread-list/stream`: shared owner-scoped
full-row upsert/remove feed with bounded queues, checkpoint ordering, auth-checked
delivery/heartbeats and explicit resync. The per-Bud changed→GET feed is retired.


## Browser request geometry — M4

`shared.ts` validates optional `browser_viewport:{width,height}` (integer CSS
pixels, 240–2560 by 160–2560). `messages.ts` stores it in user-message metadata
in both durable admission and ordinary insertion, preserving existing owner and
tenant inheritance. No browser allocation, prompt text or continuous device state.
Browser dispatch uses the durable invocation's exact input message. Malformed
sizes reject before persistence; route tests verify validation and admission data.

### Open and read-watermark validation

`open.test.ts` covers 401/404 before reads, bounded strict query validation,
one runtime boundary before all canonical reads, omitted idle context work,
no-store and required-load failure. The summary loader also joins the owned Bud.
Mark-read delegates to `db/thread-read-state.ts`: conditional SQL upsert prevents
concurrent rewinds and returns the stored watermark plus the shared owner-scoped
notification `summary`, including for stale/idempotent requests.

Message history/open and live transcript use `agent/message-view.ts` for compact
tool results. Tool payload no longer repeats in wire content and metadata.


## Performance route modules

- `creation-repository.ts` / `.test.ts`: atomic owner-key receipt and first admission;
  PostgreSQL retry/rollback/deletion and exact migration tests.
- `summary-loader.ts`: shared owner/Bud SQL projection with bounded tuple pagination.
- `message-loader.ts`: bounded transcript page and settled turn timings.
- `state-loader.ts`: shared runtime/durable state; no context reconstruction.
- `open.ts` / `.test.ts`: one fresh checkpoint before authorized required reads.
- `change-listener.ts` / `.test.ts`: one shared LISTEN connection; validates migration,
  detects continuity loss; exact SQL commit/rollback/join/ownership fixtures.
- `list-cursor.ts`: versioned opaque owner/filter-bound tuple cursor validation.
- `list-feed.ts` / `.test.ts`: bounded per-owner materialization/read coordinator,
  250 ms coalescing, checkpoint tests and continuity invalidation.
- `messages.ts` also registers read-only POST `/messages/reconcile`, max 200 UUIDs,
  owner/thread-filtered rows plus missing requested IDs; route auth/bounds fixtures.

All these reads resolve the viewer first. List/open summaries repeat owned Bud and
thread predicates; reconciliation resolves owned thread then owner-scopes message
SQL. Read-only routes stamp no rows. No additional runtime dependencies.

Thread/Bud ownership changes and thread deletion emit reset hints. Reset invalidates
replay and ends HTTP agent attachments after a resync frame; clients must authorize
again before opening/attaching. This does not change OAuth revocation policy.

## Shared client state follow-ups

`shared.ts` and `message-loader.ts` use v2 thread-bound history cursors with exact
PostgreSQL microseconds and strict timestamp/UUID tuple comparisons. Invalid/old
cursors return 400 `invalid_message_cursor`; owner authorization precedes reads.
`message-cursor.test.ts` validates real PostgreSQL traversal, equal timestamps,
foreign scope and deleted anchors.

`pending-events.ts` / `.test.ts` coalesce bounded owner/thread hints, recheck current
thread/Bud ownership and publish `agent.pending_requests_changed` with an empty
payload. Loss/overflow invalidates runtime replay. Its queue/drain/generation
logic intentionally duplicates `agent/transcript-events.ts`. `change-listener.ts`
exports `requiredThreadChangeTriggers` (migrations 0049/0050), verifies all are
enabled at readiness and shares one LISTEN connection for list, transcript and
pending hints; tests execute trigger SQL in an isolated schema against copies of
the real pending-table definitions.

GET `/context-budget` authorizes before runtime/environment/context work and returns
only `{context_budget}` with no-store. State/open include only matching active-turn
budgets (`activeTurnContextBudget` in `state-loader.ts`, shared with the budget route); omission means no update, and open's inclusion flag means supplied.
See [handoff](../../../../plan/client-state-performance/mobile-api-handoff.md).

## Machine and Bud split (agent architecture phase 2a)

- `thread.bud_id` is the agent Bud. Thread rows add `machine_id` to each `terminals` entry.
- Terminal routes serialize `machine_id`. `POST /terminals` opens on the default machine of
  the thread's Bud and answers `409 no_machine` or `409 machine_not_granted`.
- Thread delete refuses (`409 session_active_machine_offline`) while any of the thread's
  terminals is on a machine that is not connected.
- `files.ts` `resolveFileMachine`: the recorded `path_context.machine_id` while the Bud still
  holds a grant; for a stamp with a working directory and no machine, `bud.origin_machine_id`
  while granted; with no path context, the default machine. Otherwise
  `424 FILE_MACHINE_UNAVAILABLE`. It never falls back from a recorded machine to another.
- `shared.ts` `sendLocalModelAvailabilityError` checks a machine-local model against the
  Bud's granted machines, and ds4 against the default machine.

## Live web view changes

`agent.ts` subscribes only after the viewer passes thread authorization.
The [CLI resolver](../../agent/web-view-cli.ts) rechecks the committed
request, owner, default machine and attachment. `web_view.changed`
carries identifiers and the attachment revision for an open, or a detach
signal. It has no transcript cursor or replay. Disconnect removes the
listener. The existing authorized attachment endpoint supplies the URL.

## Delegation

[CLI v13](../../../../docs/proto.md#delegation-commands) uses
`ThreadCreationRepository.createInTransaction` so Bud creation, fork snapshot,
first input, admission and CLI receipt share a commit. The existing browser
entry point owns its own transaction. Started threads and pending waits still
come from their owner-scoped routes.
