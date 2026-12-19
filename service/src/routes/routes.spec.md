# routes

HTTP API route handlers using Fastify.

## Purpose

Defines REST API endpoints for managing buds, threads, messages, terminal sessions, the authenticated current-user surface, browser-mediated Bud device claims, Phase 4 proxy/file sessions, and product web-proxy sites. Most product routes are prefixed with `/api/`; the web-proxy gateway also registers the configured wildcard proxy-domain host route.

All browser-facing Bud/thread/message/terminal routes now require an authenticated viewer and resolve resources through ownership checks. Cross-user resource access returns `404`, while `401` is reserved for missing browser auth.

## Files

### `device-auth.ts`

Bud bootstrap endpoints for QR/link device claims and daemon redemption of service-generated install claims.

Claim approval resolves the daemon's requested display name against the
owner's other Buds via `pickMachineName` (`src/machine-name.ts`): collisions get
numeric suffixes (`host-2`, `host-3`, …), stable across re-claims.

Claim approval also persists `bud.accent_color`: a first claim takes the next
free palette color in creation order among the owner's Buds
(`assignBudAccentColor`, `src/bud-accent.ts` — first Bud pink, second orange,
…); a re-claim keeps the existing (possibly user-chosen) color.

**Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/device-auth/start` | Start a pending device claim and return claim URL + poll secret |
| `POST` | `/api/device-auth/poll` | Bud-only polling endpoint for claim approval + secret delivery |
| `GET` | `/api/device-auth/flows/:flowId` | Public claim-page read surface with safe device metadata |
| `POST` | `/api/device-auth/flows/:flowId/approve` | Authenticated browser approval endpoint |

**Behavior**:
- `start` persists requested device metadata plus `installation_id`
- `start` accepts optional `claim_id` from `BUD_CLAIM_ID`; valid 10 minute install claims are redeemed immediately into an approved Bud secret, while invalid/expired/redeemed claim identifiers fail explicitly instead of falling through to the wrong signed-in user
- `poll` never exposes Bud secrets to the browser; only the daemon can retrieve `device_secret`
- `approve` reuses an existing `bud_id` when `installation_id` already belongs to the same user
- conflicting claims (`installation_id` already owned by another user) are rejected with `installation_claim_conflict`

### `device-install-claims.ts`

Authenticated install-claim issuance and status routes for one-command Bud setup.

**Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/device-install-claims` | Create a 10 minute single-use install claim for the signed-in user and return a complete copyable install command |
| `GET` | `/api/device-install-claims/:installClaimId` | Read one owned install claim status without exposing the bearer token |

**Behavior**:
- all routes call `requireViewer(...)`
- claim tokens are high-entropy bearer values stored only as SHA-256 hashes
- create returns both `install_command` and `public_install_command`; the authenticated command carries `BUD_CLAIM_ID`
- reads filter by `device_install_claim.created_by_user_id` and return `404` for signed-in non-owners
- daemon redemption stamps the resulting Bud owner from the issuing claim owner

### `buds.ts`

The agent Buds a viewer owns. A Bud is not a device: device facts are on the
machines it has been granted (see `machines.ts`).

`POST /api/buds/:budId/clone` clones an owned Bud through the thread creation
repository's `createWithoutMessage` (Bud choice `clone`, no thread), idempotent
by `creation_key`. Buds serialize `cloned_from_bud_id` and `listed`.
`GET /api/buds` returns listed Buds only unless `include_unlisted=true`; `PATCH`
accepts `listed`.

`accent_color` on the wire is never NULL: rows created before colors were
persisted are resolved with `withFallbackAccentColors` (positionally by
creation order, skipping persisted colors — the same rule the web mirrors),
so the color never depends on list position. The list is ordered by
`created_at` asc (`bud_id` tiebreak), a stable order, so the bud rail never
reshuffles and rail position matches the positional accent order.

**Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/buds` | List the signed-in user's Buds, oldest first. Each has `bud_id`, `name`, `accent_color`, `created_at`, `default_machine_id` (null when the Bud has no machine) and `machines` (granted machines, default first, each with `is_default`) |
| `PATCH` | `/api/buds/:bud_id` | Update an owned Bud's presentation: `name` (trimmed, 1–120) and/or `accent_color` (an in-range `oklch(L C H)` string — `isValidBudAccentColor`: L 0.55–0.85, C 0–0.35, H 0–<360); at least one field |

**Key Functions**:
- `serializeBud(bud, machines)` - Convert a Bud row and its granted machines to the API shape
- `loadBudMachines(owner, budIds)` - Granted machines for the owner's Buds, owner-filtered in SQL on both the grant and the machine

**Authorization**:
- All Bud routes call `requireViewer(...)`
- Bud-scoped routes resolve ownership through `getAuthorizedBud(...)`; another user's Bud is `404 bud_not_found`

### `machines.ts`

The viewer's machine inventory and the terminals open on a machine. A machine
belongs to the account; a Bud uses it through a grant.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/machines` | List the signed-in user's machines, oldest first, each with `bud_ids` (the Buds granted it; may be empty) |
| `GET` | `/api/machines/:machine_id/sessions` | List open terminals on an owned machine with `thread_id`, `bud_id`, `thread_title`; plus `machine_online` |
| `DELETE` | `/api/machines/:machine_id/sessions/:session_id` | Close one terminal on an owned machine; returns `closed_on_machine` |

**Key Functions**:
- `serializeMachine(machine)` - API shape of a machine; never includes the device secret or public key

**Authorization**:
- `requireViewer(...)`, then `getAuthorizedMachine(...)`; another user's machine is `404 machine_not_found`
- Session inventory is filtered to `terminal_session.created_by_user_id = viewer.userId`; a close also checks the session is on this machine and is the viewer's own

### `bud-content.ts` / `bud-content.test.ts`

The owner's routes for a Bud's own content (`BUD.md` and skills), agent
architecture phase 4c. Registered by `registerBudContentRoutes`.

| Route | Purpose |
|---|---|
| `GET /api/buds/:budId/content` | Current commit, `BUD.md`, file list, the Bud's skills (description, validity, files) and the built-in skills |
| `GET /api/buds/:budId/content/file` | One file at a commit |
| `PUT /api/buds/:budId/content` | Edit files against `expected_commit` |
| `GET /api/buds/:budId/content/log` | Changelog, paged by `before` |
| `GET /api/buds/:budId/content/commits/:commit` | One commit's diff |
| `POST /api/buds/:budId/content/restore` | Restore an earlier commit's content |

Ownership: content belongs to the Bud. Every route resolves the Bud with
`getAuthorizedBud` for the viewer before the pointer or the blob store is read;
another user's Bud is `404`. A commit id from the request is only looked up in
that Bud's own history. Writes go through `BudContentChanges`
(`../bud-content/accept.ts`) attributed to the viewer, and never overwrite: an
edit against a commit that is no longer current is `409` `stale_commit`.
Changelog entries name the thread that made a change only when it still exists
and belongs to the viewer.

The PostgreSQL test drives the Bud's tools and these routes against a real
repository: reads, patches, refusals, attribution, an automation run, two
threads patching at once, skills (loading a built-in and an own skill,
replacing a built-in, the catalog a thread sees, every invalid-skill refusal,
the catalog limit), edits, conflicts, the changelog, diffs, restore, and
another user's Bud on every route.

### `buds.test.ts` / `machines.test.ts`

Registration and handler coverage for the two route families, including the
second-user `404` on every route before any read or write.

### `device-auth.test.ts`

Focused coverage for daemon bootstrap claim redemption.

**Current Coverage**:
- valid install claim identifiers passed to `/api/device-auth/start` redeem into owner-stamped Bud rows (with a palette `accent_color`) and mark the install claim consumed
- requested names collide with the owner's existing Buds → numeric suffix
- the persisted accent is the next free palette color after resolving the owner's other Buds (legacy NULL rows count positionally)

### `device-install-claims.test.ts`

Focused route-handler coverage for authenticated install-claim issuance.

**Current Coverage**:
- route registration for issue/read endpoints
- unauthenticated issuance returns `401`
- create stamps `created_by_user_id`, returns a service-generated command, and never returns a device secret
- signed-in non-owner reads return `404`
- generated shell commands quote claim tokens safely

### `threads.ts`

Thin composition root for the split thread-route family.

Registers the route groups now implemented under [threads/threads.spec.md](./threads/threads.spec.md).

### `me.test.ts`

Focused route-handler coverage for the current-user notification and push-endpoint routes.

**Current Coverage**:
- notifications summary returns badge-ready unseen-thread counts
- push endpoint upsert writes owned defaults and returns the normalized registration payload
- push endpoint upsert accepts the production and staging Bud APNs topics and rejects unknown APNs topics
- deleting an unknown owned push endpoint returns the expected `404 push_endpoint_not_found`

### `threads/` → [threads/threads.spec.md](./threads/threads.spec.md)

Ownership-focused thread submodules:
- core thread CRUD
- message history/create
- read-watermark updates for unread-attention state
- agent state/stream/cancel
- terminal create/ensure/input/history/snapshot/stream
- user-clicked file viewer session creation

**Thread Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/threads` | List the signed-in user's threads (optionally filtered by owned `bud_id`) |
| `POST` | `/api/threads` | Create a new owned thread on an owned Bud |
| `GET` | `/api/threads/:thread_id` | Get owned thread details |
| `PATCH` | `/api/threads/:thread_id/model-preference` | Persist the owned thread's concrete model/reasoning selection |
| `DELETE` | `/api/threads/:thread_id` | Soft delete an owned thread |

**Message Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/threads/:thread_id/messages` | Get owned messages with cursor pagination (`limit`, optional `before` / `after`) |
| `POST` | `/api/threads/:thread_id/messages` | Send a user-owned message (with cached cwd path context when available), triggers agent |
| `POST` | `/api/threads/:thread_id/read` | Advance the viewer's read watermark to a specific owned transcript row |
| `GET` | `/api/threads/:thread_id/agent/state` | Get the owned best-effort in-flight runtime snapshot plus draft assistant/reasoning, context budget, and last runtime-error snapshots for the thread |
| `GET` | `/api/threads/:thread_id/agent/stream` | SSE for owned agent events |
| `POST` | `/api/threads/:thread_id/agent/question-requests/:request_id/responses` | Submit an owner-scoped response to a pending `ask_user_questions` tool request |
| `POST` | `/api/threads/:thread_id/cancel` | Cancel an owned running agent |
| `GET` | `/api/threads/:thread_id/waits` | The owned thread's pending `thread_wait`s, with each awaited thread's state |
| `POST` | `/api/threads/:thread_id/waits/stop` | Stop one awaited thread (`{ thread_id }`) or every unfinished one, outright |

**Thread File Viewer Endpoint**:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/threads/:thread_id/files/open` | Create a short-lived owned file session from a user-clicked relative or daemon-resolved absolute POSIX path in the thread transcript, copying trusted source-message path context for relative opens when present |

**Terminal Endpoints** (Thread-Scoped):

A thread can hold several terminals. Every per-terminal route names a session id and resolves it through `getThreadSession(threadId, sessionId)` after the thread is authorized: a session that belongs to another thread, or is closed, is `404 no_terminal_session` before anything is read, written or streamed. The former thread-level routes (`/api/threads/:thread_id/terminal…`) are removed with no aliases.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/threads/:thread_id/terminals` | List the thread's live terminals, oldest first: `{ terminals: [{ session_id, handle, label, is_default, state, cwd, … }] }` |
| `POST` | `/api/threads/:thread_id/terminals` | Open a terminal (DB only). `{ ensure_default: true }` returns the default terminal, creating it only if the thread has none; otherwise opens another (`cwd?`, `label?`, `request_key?` for idempotent retry). `201` when created, `409 terminal_limit_reached` at 8 live terminals |
| `DELETE` | `/api/threads/:thread_id/terminals/:session_id` | Close a terminal (its shell is terminated) |
| `POST` | `/api/threads/:thread_id/terminals/:session_id/ensure` | Ensure the owned terminal is running on bud |
| `GET` | `/api/threads/:thread_id/terminals/:session_id` | Get one terminal's info |
| `GET` | `/api/threads/:thread_id/terminals/:session_id/snapshot` | Line-oriented snapshot for initial render: emulator `history` + `screen` observes → `{ session_id, mode, integration, alt_screen, history_text, screen_text, cols, rows, ring_next_offset }`; `lines` query (default 1000, cap 2000); `404 no_terminal_session` / `503 machine_offline` / `502 observe_failed` |
| `GET` | `/api/threads/:thread_id/terminals/:session_id/stream` | SSE stream for an owned session; `Last-Event-ID` (or `last_event_id` query, or `from_offset` query which wins on first connects) is the stringified byte offset the client last applied — on resume, stored output replays from that offset before live attach (proto 0.3 §6.7.7), and new `terminal.event` frames are forwarded verbatim. `?grid=1` additionally registers the connection as a grid-sync viewer for its lifetime (§6.8: refcounted `terminal_grid_watch` arming; `terminal.grid` frames flow live-only) |
| `POST` | `/api/threads/:thread_id/terminals/:session_id/input` | Send input as the signed-in human user |
| `POST` | `/api/threads/:thread_id/terminals/:session_id/interrupt` | Send human Ctrl+C, reject older pending terminal waits as interrupted, and return dispatch metadata |
| `POST` | `/api/threads/:thread_id/terminals/:session_id/resize` | Resize an owned terminal |
| `GET` | `/api/threads/:thread_id/terminals/:session_id/history` | Get owned output history (`bytes`, optional `since_offset`); responses include `start_offset`, `end_offset`, `truncated`, and `next_offset` continuation from the fixed offset-range reads |

**Validation Schemas** (Zod):
- `CreateThreadSchema` - `bud_id` required, `title` optional, optional `model` / `reasoning_effort` accepted for initial thread preference persistence
- `CreateMessageSchema` - `text` required, `client_id` optional UUID, `cwd`, `model`, and broad `reasoning_effort` optional; selected model/reasoning semantics are validated against the LLM catalog before an agent turn starts
- `UpdateThreadModelPreferenceSchema` - optional raw `model` / `reasoning_effort` fields parsed before catalog validation; the route requires a non-null model and persists the resolved concrete pair
- `MarkThreadReadSchema` - `last_seen_message_id` required UUID
- `ThreadParamsSchema` - UUID validation
- `MessagesQuerySchema` - `limit` plus exclusive `before` / `after` opaque cursors
- `TerminalEnsureBodySchema` - Optional `shell`, `cwd`, `cols`, `rows`
- `TerminalResizeBodySchema` - Required `cols`, `rows`
- `TerminalInputBodySchema` - Required `input`
- `OpenThreadFileBodySchema` - Required file `path`, optional source metadata, optional line/column, and first-pass `viewer_intent: "preview"`; relative paths use message-time cwd hints when available, while absolute POSIX paths are daemon-preflighted before session creation
- `QuestionRequestParamsSchema` - `thread_id` plus bounded `request_id` for owned `ask_user_questions` response submission

**Message History Contract**:
- `GET /api/threads/:thread_id/messages` now returns an envelope: `{ messages, page }`
- page results are always ordered oldest-to-newest within the returned window
- cursors are opaque but derived from `(created_at, message_id)` so tied timestamps remain stable
- persisted transcript rows now expose required `client_id` alongside `message_id`
- persisted reasoning rows are returned through the same message history contract with `role: "reasoning"` and `metadata.model_visible: false`; they are display-only and are excluded from future model-visible context, previews, attention, and push
- `before` requests older history than the cursor boundary (exclusive)
- `after` requests newer history than the cursor boundary (exclusive)
- the latest-page request is `GET /api/threads/:thread_id/messages?limit=<n>` with no cursor
- page metadata includes `has_more_before`, `has_more_after`, `before_cursor`, `after_cursor`, `returned`, and `limit`

**Agent Stream Contract**:
- `GET /api/threads/:thread_id/agent/state` returns the current best-effort runtime snapshot with `active`, `turn_id`, `phase`, `can_cancel`, `stream_cursor`, `pending_tool`, `draft_assistant`, `draft_reasoning`, `updated_at`, `context_budget`, and runtime-only `last_error`
- `context_budget` is a best-effort snapshot of conversation usage since the latest context checkpoint, measured against the automatic-compaction threshold when enabled or the usable input window when compaction is disabled. The primary `estimated_input_tokens` includes both canonical message content and normal agent tool-schema overhead, with `message_estimated_tokens` and `tool_schema_tokens` exposing the split. Active turns prefer the runtime's latest backend compaction-decision snapshot; idle turns use durable reconstruction.
- `pending_tool` now carries `client_id` and `started_at` in addition to `call_id`, `name`, and `args`
- `phase` may be `waiting_for_user`; in that state `pending_tool.name` can be `ask_user_questions` and `pending_tool.args` is the normalized `ask_user_questions_request_v1` payload with `request_id`
- `draft_assistant` now carries `client_id` and `started_at` in addition to `text` and `updated_at`
- `draft_reasoning` carries visible in-flight provider reasoning segments keyed by `client_id`
- `GET /api/threads/:thread_id/agent/stream` emits `agent.message_start`, `agent.message_delta`, `agent.message_done`, `agent.reasoning_start`, `agent.reasoning_delta`, `agent.reasoning_done`, `agent.tool_call`, `agent.tool_result`, `agent.message`, `agent.compaction_start`, `agent.compaction_done`, `agent.compaction_failed`, `thread.title`, `agent.resync_required`, `final`, and `heartbeat`
- agent payloads include a per-turn `turn_id`
- assistant draft events now include top-level `client_id`; `agent.message_start` includes `started_at`, and `agent.message_done` includes `started_at`, `finished_at`, `duration_ms`, and `duration_source`
- assistant draft events are client-side only; the persisted assistant row still arrives later as `agent.message`
- reasoning draft events include top-level `client_id`; the persisted reasoning row arrives later as `agent.reasoning_done.message`
- tool events expose the real `call_id` plus top-level `client_id`
- `agent.tool_call` now includes service-side `started_at`
- `agent.tool_result` exposes a compact `summary` and explicit `output_truncation_reason` alongside the canonical persisted tool row
- `agent.tool_result` now also exposes `started_at`, `finished_at`, `duration_ms`, and `duration_source`
- web-view details are in `message.tool_payload` rather than duplicated outer result fields
- user-question results expose `message.tool_payload.result` with the completed `ask_user_questions_tool_result_v1` Q/A summary
- successful `agent.tool_result` / `agent.message` payloads include the persisted canonical transcript row under `message`
- those embedded canonical assistant/tool rows reuse the same `client_id` already exposed by the earlier runtime and stream payloads
- embedded canonical tool, reasoning, and assistant rows now expose the same work metadata shape under `message.metadata` (`turn_id`, `started_at`, `finished_at`, `duration_ms`, `duration_source`), while tool `message.content` is human summary text and `message.tool_payload` carries the structured result
- terminal tool rows may include `message.metadata.path_context_before` and `message.metadata.path_context_after`; assistant/user rows may include `message.metadata.path_context`
- `agent.message_done` carries the full draft assistant text just before canonical persistence
- `agent.message` may now arrive for an intermediate visible assistant text segment before later tool calls; the embedded `message.metadata.segment_kind` distinguishes `intermediate` from `final`
- `agent.reasoning_done` embeds the persisted canonical `role: "reasoning"` transcript row, while `agent.reasoning_start` / `agent.reasoning_delta` are client-side draft events
- `agent.compaction_start`, `agent.compaction_done`, and `agent.compaction_failed` are live activity markers for automatic context compaction; they carry token counts and sanitized status metadata but no transcript row, summary, or replacement history. Successful compaction may carry an optional post-compaction `context_budget`.
- `final` still marks completion, but the stream remains attached; the route no longer relies on attach-time replay to bootstrap the next turn
- no-cursor attaches are live-only; they do not replay buffered `agent.*` or `final`
- bounded replay can resume from `after=<cursor>`, the standard `Last-Event-ID` header, or the optional `last_event_id` query parameter
- the SSE frame `id:` is the opaque runtime cursor used for bounded replay
- when the provided resume cursor is still in the bounded in-memory window, only newer buffered events replay
- when the resume cursor is missing, the route emits `agent.resync_required` and the client should refetch `/messages` plus `/agent/state`

**Message History Examples**:

Latest page:
```json
{
  "messages": [
    {
      "message_id": "6c06d627-9043-4d71-a9cc-8b35ef3f7c59",
      "client_id": "0195d4d2-3ef4-74a7-9a40-9c4bb0b7fd1c",
      "role": "assistant",
      "display_role": "Assistant",
      "content": "Latest reply",
      "metadata": {},
      "created_at": "2026-03-22T20:15:04.000Z"
    },
    {
      "message_id": "4b6d4e04-c407-49b0-9738-80985d95cf9b",
      "client_id": "0195d4d2-42ef-7266-99ff-2fa4d4dc2ff2",
      "role": "user",
      "display_role": "User",
      "content": "Newest prompt",
      "metadata": {},
      "created_at": "2026-03-22T20:15:09.000Z"
    }
  ],
  "page": {
    "limit": 2,
    "returned": 2,
    "has_more_before": true,
    "has_more_after": false,
    "before_cursor": "eyJjcmVhdGVkX2F0IjoiMjAyNi0wMy0yMlQyMDoxNTowNC4wMDBaIiwibWVzc2FnZV9pZCI6IjZjMDZkNjI3LTkwNDMtNGQ3MS1hOWNjLThiMzVlZjNmN2M1OSJ9",
    "after_cursor": "eyJjcmVhdGVkX2F0IjoiMjAyNi0wMy0yMlQyMDoxNTowOS4wMDBaIiwibWVzc2FnZV9pZCI6IjRiNmQ0ZTA0LWM0MDctNDliMC05NzM4LTgwOTg1ZDk1Y2Y5YiJ9"
  }
}
```

Older page via `before`:
```json
{
  "messages": [
    {
      "message_id": "d7d8f7e8-2947-4ba4-91d9-c5f2966d661f",
      "client_id": "0195d4d2-1f15-7095-9cfe-0b87a8b6fd3d",
      "role": "user",
      "display_role": "User",
      "content": "Older prompt",
      "metadata": {},
      "created_at": "2026-03-22T20:14:01.000Z"
    }
  ],
  "page": {
    "limit": 2,
    "returned": 1,
    "has_more_before": false,
    "has_more_after": true,
    "before_cursor": "eyJjcmVhdGVkX2F0IjoiMjAyNi0wMy0yMlQyMDoxNDowMS4wMDBaIiwibWVzc2FnZV9pZCI6ImQ3ZDhmN2U4LTI5NDctNGJhNC05MWQ5LWM1ZjI5NjZkNjYxZiJ9",
    "after_cursor": "eyJjcmVhdGVkX2F0IjoiMjAyNi0wMy0yMlQyMDoxNDowMS4wMDBaIiwibWVzc2FnZV9pZCI6ImQ3ZDhmN2U4LTI5NDctNGJhNC05MWQ5LWM1ZjI5NjZkNjYxZiJ9"
  }
}
```

Empty response at the beginning of history:
```json
{
  "messages": [],
  "page": {
    "limit": 2,
    "returned": 0,
    "has_more_before": false,
    "has_more_after": true,
    "before_cursor": null,
    "after_cursor": null
  }
}
```

**Create Message Flow** (POST /messages):
Before creating a user message, validates the selected LLM model/reasoning pair without observing the Bud terminal:
1. Resolve explicit `model` / `reasoning_effort`, otherwise use the stored thread selection, otherwise the service default (`gpt-6-luna` + its catalog default `high`)
2. Return `400 invalid_model` or `400 invalid_reasoning_effort` before duplicate handling, message insert, thread preference persistence, or agent start when the submitted selection is unsupported
3. Duplicate owned `client_id` retries return the existing user message without mutating the thread preference
4. Fresh explicit selections, missing old thread selections, and invalid stored selections update `thread.model_id` / `thread.reasoning_effort` to the resolved concrete pair
5. Resolve the Bud environment and stamp cached terminal cwd path context only when normal online mode has cached cwd metadata
6. Persist the user message and start the agent turn
7. The agent loop computes terminal freshness from DB/runtime state before provider calls and injects a transient hint when terminal state may be stale
8. Normal sends no longer call `contextSyncService.checkAndSync(...)`, `terminal_observe`, or the context-summary LLM before the primary agent LLM call

**First-Message Title Flow** (POST /messages):
- after the durable user row is written and the agent turn is successfully started, the route launches a fire-and-forget thread-title task
- the task only proceeds when the just-written row is still the canonical first user message on the thread and `thread.title` is still `NULL`
- successful title writes emit `thread.title` on the same `/agent/stream` channel and use the same bounded replay cursor space as the agent events

**Ownership Enforcement**:
- `requireAuthorizedThreadAccess(...)` gates thread/message/terminal routes
- thread lists filter to `thread.created_by_user_id = viewer.userId`
- message reads also filter by their row-level owner columns
- new thread/message/session rows are stamped with the acting or owning user id
- terminal input writes `terminal_session_input_log.user_id` for human-originated input
- SSE routes authorize before attaching listeners, so cross-user clients never attach buffered streams
- terminal interrupt is authorized at the same thread boundary as terminal input/stream/history and returns `404 no_terminal_session` when no active owned session exists
- thread file-open is authorized at the same thread boundary, derives the Bud from the owned thread, creates `file_session.created_by_user_id` for the acting viewer, daemon-preflights absolute POSIX paths before DB session creation, and returns `404 thread_not_found` for signed-in non-owners
- question-response submission is authorized at the same thread boundary, validates request ownership by `(thread_id, question_request_id)`, stamps `answered_by_user_id`, and returns `404` for signed-in non-owners or request ids that belong to another thread
- thread web-view attachment is authorized at the same thread boundary, derives the Bud from the owned thread, and only attaches owned `proxied_site` rows for that Bud
- thread SSE routes send an initial heartbeat frame on empty-buffer/live-only attaches so the HTTP response stays in SSE mode even before the first real event arrives
- `POST /api/threads` now returns `{ thread_id }`
- `POST /api/threads/:thread_id/messages` now accepts optional `client_id`
- duplicate user-message retries with the same owned-thread `client_id` short-circuit with `200 { message_id, client_id }` and do not launch a second agent turn
- fresh user-message writes return `201 { message_id, client_id }`
- `POST /api/threads/:thread_id/read` only advances the watermark forward and ignores stale or duplicate rewinds
- `GET /api/threads/:thread_id/agent/stream` may also emit `thread.title { thread_id, title, source, updated_at }`

### `me.ts`

Authenticated current-user endpoint backed by shared cookie-or-token auth helpers.

**Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/me` | Return normalized user/session/profile/account-linking state for either cookie or bearer auth |
| `GET` | `/api/me/notifications/summary` | Return the current unseen-thread badge count for the signed-in user |
| `PUT` | `/api/me/push/endpoints/:installation_id` | Upsert an owned push endpoint registration |
| `DELETE` | `/api/me/push/endpoints/:installation_id` | Delete an owned push endpoint registration |
| `PATCH` | `/api/me/profile` | Update the signed-in user's Bud-owned profile fields for either cookie or bearer auth |
| `GET` | `/api/me/accounts` | Return linked-provider account inventory for either cookie or bearer auth |
| `GET` | `/api/me/sessions` | Return Better Auth browser-session inventory for the current user |
| `POST` | `/api/me/account-links/:provider/start` | Start a provider-link flow for GitHub/Google and return the authorization URL |
| `POST` | `/api/me/logout` | Sign out the current Better Auth browser session |
| `POST` | `/api/me/oauth/revoke` | Revoke an OAuth access or refresh token through Bud's auth surface |

**Response Shape**:
- `user` - Better Auth user identity (`id`, `email`, `email_verified`, `name`, `image`)
- `auth_type` - `cookie` or `bearer`
- `session` - Current session/token metadata (`id`, `expires_at`); bearer mode reports `id: null`
- `profile` - Bud-owned profile metadata (`username`, timestamps)
- `linked_accounts` / `linked_providers` - Provider-linking summary for settings/account UI

**Profile Updates**:
- `PATCH /api/me/profile` currently supports `username`
- input is validated and normalized through `auth/session.ts`
- invalid usernames return `400 invalid_username`
- uniqueness conflicts return `409 username_taken`

**Native Account Surface**:
- `GET /api/me/accounts` returns linked account rows from `auth.account` with snake_case metadata, scopes, and token-presence flags
- `GET /api/me/notifications/summary` returns `{ unseen_thread_count, updated_at }`, where the count is the number of owned threads whose latest attention-worthy output is newer than the viewer's read watermark
- `PUT /api/me/push/endpoints/:installation_id` upserts one owned device-install registration with provider metadata, endpoint token, and per-kind delivery preferences
- APNs endpoint registration only accepts configured Bud topics, defaulting to `chat.bud.app` and `chat.bud.app.staging`; unknown APNs `app_id` values return `400 invalid_app_id`
- push endpoint registration removes stale rows for the same provider token or installation id when they belong to another user, so account switches cannot leave the prior account with a deliverable endpoint
- `DELETE /api/me/push/endpoints/:installation_id` removes one owned device-install registration and returns `404` for unknown install ids owned by the signed-in user
- `GET /api/me/sessions` returns the user's Better Auth browser sessions with `is_current` and `is_active` markers
- `POST /api/me/account-links/:provider/start` returns a snake_case Bud-owned payload:
  - cookie auth uses Better Auth `linkSocialAccount` (`strategy: "session_link"`)
  - bearer auth uses Better Auth `signInSocial` with `requestSignUp: false` to rely on implicit same-email linking (`strategy: "implicit_sign_in"`)
- bearer-mode provider-link starts are therefore limited to existing-account / same-email linking semantics; they are not a replacement for explicit cookie-session account-linking
- `POST /api/me/logout` currently signs out cookie-backed browser sessions only
- `POST /api/me/oauth/revoke` wraps Better Auth's `/oauth2/revoke` endpoint behind a Bud route so mobile clients do not need to call Better Auth directly
- mobile/public-client revoke callers must send `client_id`; bearer logout is revocation + local token clearing rather than cookie-session sign-out

**Dependencies**:
- `../auth/session.js` - Shared viewer resolution and `user_profile` bootstrap
- `./device-auth.ts` - Uses the same browser session model for claim approval

### `models.ts`

Available LLM model listing for authenticated product clients.

**Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/models` | Return model inventory for the authenticated viewer |
| `GET` | `/api/models?bud_id=<owned-bud-id>` | Return global model inventory plus healthy Bud-local model options for one owned Bud |

With `bud_id`, `default_model`, `default_reasoning_effort` and each model's
`is_default` name the Bud's default model when it has one that is offered now,
matching what a new thread with no model of its own starts on
(`threads/creation-repository.ts`); otherwise the service default.
`service_default_model` is always the service's.

### `models.test.ts`

Route-level coverage for the catalog-backed model inventory.

**Current Coverage**:
- configured Anthropic/OpenAI providers return the sorted product catalog
- configured direct local-dev ds4 provider adds `ds4-deepseek-v4-flash` with a `service_local_dev` source marker
- direct local-dev and Bud-local ds4 entries expose `Fast` and `Thinking`
  reasoning metadata while keeping ds4 `max` hidden for the current 100k
  context profile
- global inventory excludes Bud-local ds4 when direct service-local ds4 is not
  configured
- a Bud's defaults name its own default model and reasoning, fall back to the
  service default when it has none or its model is not offered now, and keep
  `service_default_model` as the service's
- owned Bud-scoped inventory adds healthy Responses-backed Bud-local ds4 with a
  `bud_local` source marker
- signed-in non-owner Bud-scoped inventory returns `404`
- response includes `service_default_model`, `default_model`, and `default_reasoning_effort`
- response includes per-model `reasoning` metadata
- response omits a public `available` flag

**Auth Notes**:
- now uses the shared `requireViewer(...)` contract instead of remaining public
- returns a normalized snake_case payload so web and mobile share one contract
- top-level response includes `service_default_model`, `default_model`, and `default_reasoning_effort`
- model entries are sourced from `service/src/llm/model-catalog.ts` and filtered to configured providers
- model entries expose product `id`, `provider`, `provider_model`, `display_name`, `is_default`, capability limits, and model-specific `reasoning`
- ds4 model entries additionally expose `source: { kind: "service_local_dev" }`
  because this Phase 1 path is enabled by service-local config, not remote Bud
  capability inventory, plus `reasoning.kind:
  "ds4_responses_reasoning_effort"` with `Fast`/`Thinking` levels
- Bud-local ds4 model entries expose
  `source: { kind: "bud_local", bud_id }`, `request_mode:
  "ds4_openai_responses"`, and `compatibility: ["openai_responses"]`; they
  never expose the daemon-local URL or endpoint selectors
- `reasoning.levels` is the client source of truth for valid `reasoning_effort` values, including ds4's semantic `Fast`/`Thinking` labels
- no `available` flag is emitted; configured catalog entries are treated as live

### `proxy.ts`

Phase 4.2 localhost proxy session and edge routes.

**Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/machines/:machine_id/proxy-sessions` | Create a short-lived owned proxy session for a loopback `localhost`, `127.0.0.1`, or `::1` target |
| `GET` | `/api/machines/:machine_id/proxy-sessions` | List owned proxy sessions for an owned machine |
| `GET` | `/api/proxy-sessions/:proxySessionId` | Read one owned proxy session |
| `DELETE` | `/api/proxy-sessions/:proxySessionId` | Revoke one owned proxy session |
| `GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS` | `/api/proxy/:proxySessionId/*` | Authorize the owned proxy session; proxy allowed HTTP methods and bounded request bodies through the daemon over the selected WebSocket/HTTP2 data-plane carrier; fail closed for unsupported methods, missing transport, or service limits |

**Security Notes**:
- all routes call `requireViewer(...)`
- Bud-scoped create/list routes resolve ownership through `getAuthorizedBud(...)`
- optional `thread_id` on create must belong to the same viewer and Bud
- session reads/revokes filter by `proxy_session.created_by_user_id` in SQL
- proxy targets are limited to loopback `localhost`, `127.0.0.1`, or `::1`
  plus an explicit port; omitted `target_host` defaults to `localhost`
- proxy sessions report degraded state when no active carrier has `localhost_http_proxy` support; the edge returns `424` instead of opening daemon work
- proxy transport payloads include selected-carrier health and skipped candidate reasons so operators can diagnose WebSocket/H2/QUIC fallback without route-specific branches
- the edge route supports `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`,
  and `OPTIONS`; request bodies are buffered under
  `PROXY_SESSION_MAX_REQUEST_BODY_BYTES` and forwarded as same-stream data
  frames before daemon accept/reject
- each proxied request creates durable `bud_operation` / `bud_stream` rows before sending daemon `proxy_open`
- proxied requests enforce owner checks before stream registration plus per-Bud concurrency, max response bytes, chunk/credit, idle, and TTL limits

### `proxy.test.ts`

Route-registration and route-auth coverage for the Phase 4.2 proxy session and edge route family, including unauthenticated `401`, signed-in non-owner `404`, and owned session serialization.

### `proxied-sites.ts`

Durable product web-proxy routes and private endpoint-host gateway.

**Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/machines/:machine_id/proxied-sites` | Create or reuse a long-lived owned proxied site for a machine's loopback target |
| `GET` | `/api/machines/:machine_id/proxied-sites` | List owned proxied sites for an owned machine |
| `GET` | `/api/proxied-sites/:proxiedSiteId` | Read one owned proxied site |
| `PATCH` | `/api/proxied-sites/:proxiedSiteId` | Rename, update default path, enable, or disable one owned proxied site |
| `DELETE` | `/api/proxied-sites/:proxiedSiteId` | Disable one owned proxied site |
| `GET` | `/api/threads/:threadId/web-view` | Read the current owned thread web-view attachment |
| `POST` | `/api/threads/:threadId/web-view/attach` | Attach an owned proxied site to the authorized thread |
| `DELETE` | `/api/threads/:threadId/web-view` | Detach the current thread web view without disabling the site |
| `POST` | `/api/proxied-sites/:proxiedSiteId/viewer-grants` | Mint a short-lived one-time bootstrap URL for the owner |
| `GET/HEAD/POST/PUT/PATCH/DELETE/OPTIONS` | `/*` on configured proxy endpoint hosts | Bootstrap private viewer cookies and proxy authorized HTTP traffic through daemon `proxy_open` |
| `GET WebSocket upgrade` | `/*` on configured proxy endpoint hosts | Authorize the endpoint-host viewer cookie and bridge browser WebSocket traffic through daemon `proxy_ws_*` frames |
| `GET/HEAD` | `/__bud/share` on endpoint hosts | Share link landing page (sharing on only) |
| `POST` | `/__bud/share/peek` on endpoint hosts | `{ token }` → the link's label and state; uses nothing up |
| `POST` | `/__bud/share/accept` on endpoint hosts | `{ token }` → uses the link, sets the guest cookie, `{ state: "accepted", redirect }` |

**Security Notes**:
- product routes call `requireViewer(...)`
- For durable site creation an omitted `target_host`
  reuses the only live view, defaults to localhost for a new view, and
  returns 400 `proxied_site_host_required` if several views are live.
  With reuse enabled, an explicit host without an exact match can return
  409 `proxied_site_overlap` with `existing_host` for localhost and numeric
  loopback aliases. Retry with that host or set `allow_distinct_host: true`
  for a separate target. The existing `reuse_existing: false` creates a fresh site.
- Bud-scoped routes resolve ownership through `getAuthorizedBud(...)`
- thread attachment derives Bud identity from `requireAuthorizedThreadAccess(...)`
- signed-in non-owners receive `404`
- proxy-domain gateway traffic resolves endpoint host to `proxied_site` from direct `Host` headers or trusted Cloudflare-forwarded `x-forwarded-host`, validates enabled/expiry state, validates the endpoint-host viewer cookie, and only then allocates daemon operation/stream rows
- forwarded proxy gateway hosts are trusted only when the request carries the configured `PROXY_EDGE_SECRET`; direct Render-origin spoof attempts remain unrouted before database or daemon work
- viewer grants are one-time and short-lived; viewer sessions use a host-only `HttpOnly` cookie with a 7-day max age and roughly 1-day Better Auth refresh check
- local targets are limited to `127.0.0.1`, `::1`, or exact `localhost`; daemon revalidates localhost resolution before connecting
- HTTP gateway supports common mutation methods plus bounded request bodies,
  forwards endpoint-host local-app cookies after stripping proxy viewer and
  reserved Bud proxy cookies, and filters local-app `Set-Cookie` values before
  browser emission; redirect rewriting remains follow-up work
- a gateway request with no valid viewer cookie is `401 { error: "proxy_viewer_unauthorized", message }`; the fixed `message` (`PROXY_VIEWER_UNAUTHORIZED_MESSAGE`) is "This web view is private. Open it from Bud while signed in." and names no site, owner or machine
- WebSocket upgrades require the same endpoint-host viewer cookie before daemon work allocation and use the `localhost_websocket_proxy` carrier family for HMR/app-level sockets
- proxied-site API responses include separate HTTP proxy `transport` and WebSocket/HMR `websocket_transport` readiness so clients can distinguish static preview from full dev-server fidelity
- disabling a proxied site closes active proxied WebSocket runtime sessions in addition to blocking future HTTP and WebSocket gateway requests
- every path under `/__bud/` on an endpoint host is Bud's (`isReservedGatewayPath`): none reaches the app, and unknown ones are `404`
- share links (plan/web-view-sharing, behind `PROXY_SHARING_ENABLED`): the gateway
  tries the owner's viewer session, then a guest session from `bud_proxy_guest`
  (`resolveGatewayAccessor`). Guest requests are checked against the guest limits
  before any daemon work, keep the site open as the owner's use does, and on a
  navigation get Bud's own HTML pages instead of JSON errors; their other errors
  name nothing about the machine (`{ error: "not_available" }`). `accept` requires
  the endpoint host's `Origin`, is rate-limited per client address, and answers
  `owner_link` without using the link when the owner's own viewer cookie is
  present. Turning sharing off refuses existing guest sessions too
- `holdGuestStreamSlot`: a guest request's concurrent-stream slot. Taken after the asynchronous admission checks, and not at all when the browser has already gone (`browserGone`): its close is emitted once, so a slot taken then would never be given back. The WebSocket gateway likewise stops for a socket no longer open
- a guest's accessor carries a `GuestStreamGuard` (`guestStreamGuard`), so its response or WebSocket always has one:
  it ends when the share is revoked, paused or expired, or over its daily bytes,
  and it is not opened on the machine if the share ended while it was being set up
- origin (`fromAnotherOrigin`), for the owner and for guests: a WebSocket upgrade,
  or a request that is not `GET`/`HEAD`/`OPTIONS`, whose `Origin` is not the
  endpoint host's own is refused (`1008 origin not allowed`;
  `403 cross_origin_request`) before the site is read. Web views are sibling
  hosts, one site to a browser, and the owner's cookie is `SameSite=None`, so the
  cookie alone does not show a request came from the web view's own pages. A
  request with no `Origin` (curl, a server) is let through on its cookie
- a guest's request for a service worker script (`Service-Worker: script`) is
  `403 service_worker_not_available`: a worker would outlive the visit and run
  on Bud's own share page on that host, where it could read the next link's token

### `proxied-site-shares.ts`

Create and resume compare `expected_target` (`machine_id`, `target_host`,
`target_port`) with the owner-authorized site. A stale target returns
`409 share_target_changed`. A valid guest token on an offline machine or
confirmed stopped port returns `not_available_now` without consuming a use.

The owner's share links for one web view. Registered by `registerProxiedSiteRoutes`.
Every route resolves `requireViewer` and the site with `getAuthorizedProxiedSite`
(`404` for anyone else's); all are `404` while `PROXY_SHARING_ENABLED` is off.
Responses are `no-store`.

| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/api/proxied-sites/:proxiedSiteId/shares` | `machine_name` from the authorized machine, `shares` (no tokens): every share that can still be revoked, then the newest 50 that have ended. `live_count`: how many can still be revoked. `data_access`: the app keys a guest could read through, given through any web view of the same app. `other_web_views`: the owner's other web views of the same app with links that still work (`proxied_site_id`, `display_name`, `endpoint_host`, `live_count`) |
| `POST` | `/api/proxied-sites/:proxiedSiteId/shares` | `{ expected_target, label, expires_in_seconds?, max_sessions?, data_access_ack?, landing_path? }` → `{ share, link }`. `landing_path`: where the link takes a guest, default `/`; a query or fragment is dropped, and a path under `/__bud` or off the site is a `400`. `expires_in_seconds`: 3600–2592000, default 86400, null for never. The only response with the link. `409 share_data_access_changed` (with `data_access`) when the acknowledgement isn't exactly the app's current keys; `409 proxied_site_unavailable`; `429 share_limit` |
| `POST` | `/api/proxied-sites/:proxiedSiteId/shares/:shareId/confirm` | `{ expected_target, data_access_ack }`: resume a share paused by a newly approved key |
| `DELETE` | `/api/proxied-sites/:proxiedSiteId/shares/:shareId` | Revoke one share and its guest sessions; ends their open responses and WebSockets |
| `DELETE` | `/api/proxied-sites/:proxiedSiteId/shares` | Revoke all of the site's shares. `?scope=app`: all of them on every one of the owner's web views of the same app |

### `proxied-site-shares.test.ts`

The reserved `/__bud/` prefix; a stream slot not taken for a browser that left
during admission, given back once on close, and refused when all are taken;
ending one share's streams only; a WebSocket
closing when its share goes over its daily bytes, through the hook that settles
its rows; the private cache policy; and,
with `BUD_DATA_DB_TEST=1`, the routes and gateway on PostgreSQL: `404`s while off,
`401`/`404` ownership, the link returned once, the live count, the landing page's
headers and that it names nobody, `peek`/`accept` (origin check, the owner's own
link, used up), guest pages with the machine offline, another origin's request
and WebSocket refused for a guest and for the owner, a guest's service worker
refused, a guest refused on another site and over its limit, the WebSocket
upgrade, revoke, the off switch refusing existing guests, and no daemon work on
any refusal.

### `proxied-sites.test.ts`

Route-registration and route-auth coverage for the durable product web-proxy
routes, including unauthenticated `401`, signed-in non-owner `404`, owned site
serialization, owner-only viewer grant minting, bootstrap grant rejection and
cookie setting, viewer-session refresh, gateway route registration, trusted
forwarded-host routing and spoof rejection,
unauthenticated/invalid-cookie WebSocket upgrade rejection before daemon
allocation, disabled/expired WebSocket upgrade rejection, authorized
endpoint-host WebSocket open dispatch, browser/daemon text and binary
forwarding, browser and daemon close propagation, oversized-message and
open-timeout service closes, data-plane reset cleanup, and per-site/per-Bud
WebSocket limit enforcement. Explicit foreign-owner viewer-session fixtures reject
both HTTP and WebSocket access before any daemon operation allocation.

### `files.ts`

Phase 4.4 file session and daemon-backed file edge routes.

**Endpoints**:

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/machines/:machine_id/file-sessions` | Create a short-lived owned file session for a workspace-relative path |
| `GET` | `/api/machines/:machine_id/file-sessions` | List owned file sessions for an owned machine |
| `GET` | `/api/file-sessions/:fileSessionId` | Read one owned file session |
| `DELETE` | `/api/file-sessions/:fileSessionId` | Revoke one owned file session |
| `GET/HEAD` | `/api/files/:fileSessionId` | Authorize an owned file session and selected stat/read/range permission, then stream stat/read/range work through daemon `file_open` over the selected WebSocket/HTTP2 data-plane carrier |

**Security Notes**:
- all routes call `requireViewer(...)`
- Bud-scoped create/list routes resolve ownership through `getAuthorizedBud(...)`
- optional `thread_id` on create must belong to the same viewer and Bud
- session reads/revokes filter by `file_session.created_by_user_id` in SQL
- file sessions are limited to the `workspace` root key and POSIX-style root-relative paths with no traversal segments
- permissions default to `stat`, `read`, and `range`; `range` implies `read`, and `read` implies `stat`
- file sessions report degraded state when no active carrier has `file_read` support
- file transport payloads include selected-carrier health and skipped candidate reasons so operators can diagnose WebSocket/H2/QUIC fallback without route-specific branches
- ready sessions support `HEAD`, full `GET`, and single-byte-range `GET` by sending `file_open` over the selected control side and streaming bytes from the selected data-plane carrier
- thread-scoped file sessions include the active thread terminal session id on `file_open` when available, letting the daemon try tmux pane-cwd resolution before workspace-root fallback for unhinted opens
- thread-scoped file sessions include a `resolution_hint` on `file_open` when the clicked source message has server-stamped path context, letting the daemon prefer message-time cwd over click-time cwd
- file reads enforce owner checks before stream registration plus per-Bud concurrency, max bytes, chunk/credit, idle, and TTL limits
- daemon re-checks workspace root/path, symlink, regular-file, max-byte, range content-identity, and during-read identity policy before sending bytes

### `files.test.ts`

Route-registration and route-auth coverage for the Phase 4 file session and edge route family, including unauthenticated `401`, signed-in non-owner `404`, and owned session serialization.

**Model Response Shape**:
```json
{
  "models": [
    {
      "id": "claude-opus-4-7",
      "provider": "anthropic",
      "provider_model": "claude-opus-4-7",
      "display_name": "Claude Opus 4.7",
      "is_default": false,
      "capabilities": {
        "vision": true,
        "tools": true,
        "streaming": true,
        "structured_outputs": false,
        "context_window_tokens": 1000000,
        "usable_context_window_tokens": 1000000,
        "reserved_output_tokens": 128000,
        "usable_input_window_tokens": 872000,
        "max_output_tokens": 128000
      },
      "reasoning": {
        "kind": "anthropic_output_effort",
        "levels": [
          { "value": "low", "label": "Low" },
          { "value": "medium", "label": "Medium" },
          { "value": "high", "label": "High" },
          { "value": "xhigh", "label": "Extra high" },
          { "value": "max", "label": "Max" }
        ],
        "default_level": "xhigh"
      }
    }
  ],
  "service_default_model": "gpt-6-luna",
  "default_model": "gpt-6-luna",
  "default_reasoning_effort": "high"
}
```

### Browser routes (`../browser/routes.ts`, `../browser/agent-capture.ts`)

Registered by `registerBrowserRoutes(...)` from the browser broker rather than
this folder; listed here so the route inventory is complete. Details live in
[../browser/browser.spec.md](../browser/browser.spec.md). "Live viewer" below
means `requireViewer(...)` plus a still-unexpired Better Auth session row;
"Origin" means the request `Origin` must be in `betterAuthTrustedOrigins`
(enforced for every non-GET request and every WebSocket upgrade). All replies
are `Cache-Control: no-store`. `BrowserError` maps to `404 browser_not_found`,
zod failures to `400 browser_invalid_request`, and other broker errors to `409`.

| Method | Path | Authorization |
|--------|------|---------------|
| `GET` | `/api/machines/:machine_id/browser` | Live viewer; `getAuthorizedMachine(...)` else `404`; reads the owner's active browser resource |
| `POST` | `/api/machines/:machine_id/browser/lifecycle` | Live viewer + Origin; `getAuthorizedMachine(...)` else `404`; body `{revision, operation: stop\|reset, confirmed}`; `202` persists intent, does not mean completion |
| `GET` | `/api/threads/:thread_id/browser-sessions` | Live viewer; `getAuthorizedThread(...)` else `404`; inventory filtered by owner in SQL, includes pending handoff |
| `GET` | `/api/browser/sessions/:session_id` | Live viewer; owner-scoped SQL lookup (`control.repository.get(owner, id)`) else `404`; optional `viewer_id` query adds `owns_control` |
| `POST` | `/api/browser/sessions/:session_id/control` | Live viewer + Origin; owner-scoped lookup inside the coordinator; `operation` is one of acquire, renew, release, return, close, recover (`recovery_ticket`), reopen, show_window, hide_window; controller identity is auth session + `viewer_id` |
| `POST` | `/api/browser/sessions/:session_id/viewport` | Live viewer + Origin; owner-scoped; private controller must match auth session + `viewer_id` |
| `POST` | `/api/browser/sessions/:session_id/input` | Live viewer + Origin; owner-scoped; frame/document/focus-bound gestures, 24 KiB body |
| `GET` (WebSocket) | `/api/browser/sessions/:session_id/media` | `preValidation`: live viewer + Origin and owner-scoped session lookup before upgrade; first message `{viewer_id}` within three seconds re-resolves the viewer and liveness; bounded receiver (1,420,000 bytes) |
| `GET` (WebSocket) | `/ws/browser-media` | Daemon leg, no browser auth: first message `{ticket}` is a one-use five-second ticket issued over the authenticated control carrier and bound to carrier/session/generation/epoch |
| `POST` | `/api/browser/captures` | Daemon upload: `Authorization: Bearer <one-use ticket>` bound to live carrier/invocation/session/epoch/owner, rechecked before storage; `403 browser_capture_revoked`; 1.42 MB body |
| `GET` | `/api/threads/:thread_id/browser-images/:image_id` | `requireViewer(...)` (cookie or bearer); `getAuthorizedThread(...)` else `404`; image lookup scoped by owner and thread |

## Response Formats

**Thread Response**:
```json
{
  "thread_id": "uuid",
  "bud_id": "string",
  "title": "string | null",
  "created_at": "ISO date",
  "last_activity_at": "ISO date",
  "last_message_preview": "string | null",
  "message_count": 0,
  "pinned": false,
  "archived": false,
  "model": "gpt-5.5",
  "reasoning_effort": "low",
  "effective_model": "gpt-5.5",
  "effective_reasoning_effort": "low",
  "model_selection_source": "thread",
  "has_unseen_attention": true,
  "last_attention_kind": "assistant_completed | human_input_requested | null",
  "terminals": [
    { "session_id": "sess_…", "handle": "t1", "label": null, "state": "ready", "is_default": true }
  ]
}
```

**Message Response**:
```json
{
  "message_id": "uuid",
  "client_id": "uuidv7",
  "role": "user | assistant | tool | system | reasoning",
  "display_role": "string",
  "content": "string",
  "metadata": {},
  "created_at": "ISO date"
}
```

**Create Message Response**:
```json
{
  "message_id": "uuid",
  "client_id": "uuidv7"
}
```

**Message Page Response**:
```json
{
  "messages": [
    {
      "message_id": "uuid",
      "client_id": "uuidv7",
      "role": "user | assistant | tool | system | reasoning",
      "display_role": "string",
      "content": "string",
      "metadata": {},
      "created_at": "ISO date"
    }
  ],
  "page": {
    "limit": 100,
    "returned": 100,
    "has_more_before": true,
    "has_more_after": false,
    "before_cursor": "opaque cursor",
    "after_cursor": "opaque cursor"
  }
}
```

## Dependencies

| Import | Purpose |
|--------|---------|
| `fastify` | Request/reply types |
| `zod` | Request validation |
| `node:crypto` | Install-claim token generation and hash-at-rest storage |
| `drizzle-orm` | Query helpers |
| `../db/client.js` | Database access |
| `../db/message-client-id.js` | UUIDv7 generation for persisted user-message `client_id` values |
| `../db/schema.js` | Table schemas |
| `../agent/index.js` | Agent service |
| `../runtime/*.js` | Manager classes |
| `../ws/gateway.js` | Bud status helpers |

---

*Referenced by: [../src.spec.md](../src.spec.md)*

## Proxy hostname resolution

`GET /api/proxied-sites/resolve?endpoint_host=...` requires a viewer and returns serialized site metadata after an exact hostname + owner SQL lookup. Missing/foreign sites return 404, unauthenticated requests 401. The resolver neither fetches the hostname nor attaches/renews/mutates a site. Existing viewer-grant checks still enforce enabled/expiry state. Reads return Cache-Control: no-store.

## Mobile performance read paths

`GET /api/threads/:thread_id/open` combines the canonical summary, bounded
transcript and early runtime state with an attachment cursor. See the thread spec.
Mark-read and notification summary share the SQL aggregate in
`db/thread-read-state.ts`; mark-read returns an additive `summary` after its
conditional watermark upsert, including on stale requests.

Thread list GET is now bounded `{threads,page,feed_checkpoint}` and owner SSE is
`/api/me/thread-list/stream`. The per-Bud list route is removed. Thread messages
include a bounded read-only POST `/messages/reconcile` for mutation recovery.
See the thread folder spec and mobile handoff for ordering and release constraints.

## Shared client state performance

Thread composition shares the existing change listener with `PendingRequestEvents`,
drains publication at close and forces replay recovery on notification loss.
Migration 0050 is required at startup. Thread state/open avoid reconstruction;
GET `/api/threads/:threadId/context-budget` is the separate authorized meter read.
Message pagination uses exact v2 cursors; web/mobile reset rejected old boundaries.
See [thread spec](./threads/threads.spec.md) and the client-state-performance plan.

## Buds, grants and machines (agent architecture phase 2b)

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/buds` | Create a Bud; `machine_id` (the viewer's own) becomes its default machine. `404 machine_not_found` for another user's |
| `DELETE` | `/api/buds/:bud_id` | Delete the Bud and its threads (soft), remove its grants, revoke what its threads held on machines |
| `PUT` | `/api/buds/:bud_id/machines/:machine_id` | Grant a machine to a Bud or move the default. Both must be the viewer's own (`404 bud_not_found` / `machine_not_found`) |
| `DELETE` | `/api/buds/:bud_id/machines/:machine_id` | Remove a grant and revoke (`404 grant_not_found`) |
| `DELETE` | `/api/machines/:machine_id` | Remove a machine from the account; every Bud loses its grant |

`PATCH /api/buds/:bud_id` also takes `default_model` / `default_reasoning_effort`, validated
like a thread's model preference. Revocation is in `../machines/revocation.ts`; the routes
finish it after commit. `device-auth.ts` no longer creates a Bud on claim: `approve` takes
`{ bud_id? }` and an install claim `{ bud_id? }`, granted through `grantMachine`.
`threads/list-stream.ts` sends `machine_presence` to a machine's owner.

## Web view listener availability

The machine site list accepts `thread_id` for workbench refreshes. It checks the viewer, machine ownership, thread ownership and current grant. Guest HTTP and WebSocket opens on a known stopped endpoint return generic unavailability before reserving streams or contacting the daemon.

## Bud machine mirrors

`buds.ts` projects mirror state and commit for the viewer's granted machines.
`bud-content.test.ts` exercises pinned loads, prerequisite failures and the
daemon download authorization lifecycle. Browser content reads retain the
existing viewer and Bud checks, including for paths opened from chat.

`bud-content.test.ts` checks that the Contacts skill appears in the merged
skill catalog, system prompt and owner-visible built-in list. No additional
browser routes are needed for the terminal commands.
