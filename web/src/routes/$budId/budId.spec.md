# $budId

## Atomic new chat

`new.tsx` submits one `POST /api/threads` with a creation key and opening message.
Retries within the mounted composer preserve the exact body, client ID and viewport
for unchanged user intent; duplicate submissions are guarded synchronously. The
destination loader still performs canonical recovery, covering execution before
the create response. Requires durable service mode and migration 0048; no fallback
to two writes. Browser reload does not persist the in-memory pending request.

Nested routes for bud-specific views (new thread and existing thread).

## Purpose

Provides the route components under `/$budId/`:
- `/$budId/` (index) - Redirect to most recent thread or `/new`
- `/$budId/new` - New thread creation view
- `/$budId/$threadId` - Existing thread conversation view

## Files

### `index.tsx`

**Route**: `/$budId/`

Redirect-only route that auto-selects content based on thread availability.

**Behavior**:
```typescript
loader: async ({ params }) => {
  const threads = await apiFetchJson(`/api/threads?bud_id=${params.budId}`)

  if (threads.length === 0) {
    throw redirect({ to: '/$budId/new' })
  }

  const mostRecent = threads.sort(compareThreads)[0]
  throw redirect({ to: '/$budId/$threadId', params: { threadId: mostRecent.thread_id } })
}
```

**Features**:
- Fetches threads for the current bud
- Inherits auth gating from parent `/$budId`
- Redirects to most recent thread (by `last_conversation_at`, then `created_at` and thread ID descending)
- Redirects to `/new` if no threads exist
- Error handling: throws on fetch failure (doesn't mask errors)

### `new.tsx`

**Route**: `/$budId/new`

New thread creation view - allows users to start a new conversation.

**IMPORTANT**: See bidirectional comment in file header linking to `$threadId.tsx`. These routes share layout structure and must be updated together.

**Features**:
- Empty terminal display with placeholder message
- Message composer for initial message; optimistic text and reserved progress render through ChatTimeline before creation/send completes, clearing on failure
- Reuses `WorkspaceShell` so the top bar / split panes / composer frame stay aligned with the existing-thread route
- Loads `/api/models?bud_id=<route bud id>` through the shared
  `useAvailableModels(budId)` hook using the normalized snake_case catalog
  contract (`service_default_model`, `default_model`,
  `default_reasoning_effort`, model `display_name`, `provider_model`,
  capabilities, per-model `reasoning`, and optional machine-local source
  metadata)
- Normalizes the selected reasoning level against the selected model and default reasoning metadata, omitting model fields only if the model list has not loaded yet
- Follows the service default reasoning level (e.g. GPT-5.6 Luna's `high`) until the user explicitly picks one — the pre-load `'low'` seed never sticks just because the default model also supports it
- Shows ds4 `Fast`/`Thinking` reasoning choices from `/api/models` without a
  ds4-specific route branch
- Generates a browser UUIDv7 `client_id` before the first message send
- Thread creation flow:
  1. POST `/api/threads` with `{ bud_id, model, reasoning_effort }` to create the thread and persist its initial model preference
  2. POST `/api/threads/:id/messages` to send first message with `{ text, client_id, model, reasoning_effort }` and read `{ message_id, client_id, message }`
  3. Navigate to `/$budId/$threadId`
- Terminal initialization (xterm.js) but no connection
- Terminal toggle; Web view is hidden until a proxy is attached to a thread
- The shared `ViewMode` type includes `file`, but new-thread mode does not surface the file toggle because no opened file exists yet
- Top bar title remains the static `New Thread`

**State**:
- `messageText` - Controlled input
- `status` - idle | dispatching | streaming
- `error` - Error messages
- `reasoningEffort` - Agent thinking level, normalized from selected model metadata
- `viewMode` - terminal | web

### `content.tsx`

**Route**: `/$budId/content`

The Bud's instructions, skills and history page. `validateSearch` keeps
`commit` only when it is a 40-character hex id. The component reads the Bud's
name from `useBudRouteContext()`, keys `BudContentScreen` by `budId`, passes
`initialCommit`, a "← Threads" link, and `onOpenThread` (navigation to
`/$budId/$threadId` for the thread links in the history). It has no loader:
the screen reads the content itself and reads it again after a write and when
the window regains focus, because the Bud can change the same files at any
time and no stream announces it.

### `$threadId.tsx`

**Route**: `/$budId/$threadId`

Main thread view with chat, terminal, and workspace composition behavior (~375 lines after the runtime/presentation split).

**IMPORTANT**: See bidirectional comment in file header linking to `new.tsx`. These routes share layout structure and must be updated together.

**Loader**:
```typescript
const { transcript: messagePage, agent_state: agentState, thread } =
  await apiFetchJson(`/api/threads/${params.threadId}/open?limit=100`)
return { messagePage, agentState, thread }
```

**Major Features**:

1. **Chat Timeline**
   - Provides the mounted thread ID for matching Google consent cards to their originating thread
   - Loads the latest paged transcript window from loader data
   - Loads one `/open` response containing transcript, agent state and canonical thread summary
   - Delegates transcript/message-state ownership to `useThreadMessages(...)` in `web/src/features/threads/`
   - Passes the hook-owned chronological `ApiMessage[]` directly into `ChatTimeline` instead of creating an extra route-local mapped/sorted copy
   - Updates via SSE agent stream
   - Role-based rendering (user, assistant, reasoning, tool)
   - Consumes the paged `{ messages, page }` API contract and the create-message `{ message }` payload for canonical optimistic-row replacement
   - Prepends older history through `before=<page.before_cursor>` and preserves the visible scroll anchor while doing so
   - Canonical latest-page refetches preserve already-loaded older history instead of replacing the whole local transcript window
   - Timeline row UI state (copy/payload) is message-local and memoized inside `ChatTimeline`, reducing whole-list churn during streaming and interaction
   - Passes active-agent indicator state into `ChatTimeline` so thinking/compaction feedback renders as a non-transcript footer beneath the latest message instead of as an external sibling
   - Owns the agent-work collapse inputs: `liveTurnId` (from loader/bootstrap agent state, noted on `tool_call`/`reasoning_start`/`message_start` events, cleared by that turn's `final`) and session-local `turnOutcomes` from `final` events (reset on thread switch); both are passed into `ChatTimeline` for the work-group projection

2. **Terminal Integration**
   - Delegates xterm/session/reconnect ownership to `useTerminalSession(...)` in `web/src/features/threads/`
   - The hook owns xterm.js + `FitAddon`, terminal SSE attach/reconnect/recovery, keyboard/paste translation, and terminal history replay
   - Delegates terminal overlays, the status bar, and terminal menu rendering to `ThreadTerminalPane` in `web/src/components/workbench/`
   - Passes `openAddMachine` (from `BudRouteContext`) as the pane's `onAddMachine`, so a Bud with no machine gets an "Add a machine" action on the terminal's "No machine" overlay
   - A thread can hold several terminals. `useThreadTerminals(...)` owns the live list (from the thread row's `terminals`, falling back to the loader's `/open` thread when the thread is outside the loaded list window) and the selection; the route passes `selectedSessionId` to `useTerminalSession({ sessionId })`, so the pane renders and streams one terminal at a time and switching tabs reconnects to the other. With none selected the hook resolves the thread's default (`POST /terminals {ensure_default:true}`) and reports it back (`onTerminalResolved` → `noteTerminal`); a terminal the service no longer has is dropped (`onTerminalGone` → `forgetTerminal`), and selection falls back to the default, then the oldest
   - Open (`POST /terminals` with a fresh `request_key`, limit shown as a pane notice) and close (`DELETE /terminals/:sessionId`, behind a confirm) come from the pane's tab strip
   - `terminal.open` / `terminal.close` / `terminal.list` tool results update the list immediately from their `terminals` payload
   - `ThreadTerminalGridPane` is keyed by the rendered session so geometry assertion and scroll state restart per terminal
   - `TerminalTagContext` is provided as true once the thread has more than one live terminal or the loaded transcript shows several, which turns on the `t2` tags on terminal tool rows
   - The dev `DebugPanel` receives the session being rendered

3. **Agent Stream**
   - Runtime bootstrap from `/api/threads/:id/open`
   - Delegates SSE attach/resume/reconnect/resync ownership to `useAgentStream(...)` in `web/src/features/threads/`
   - Keeps feature hook error callbacks stable so route rerenders do not
     retrigger web-view fetches or agent stream reconnects
   - Parses `agent.message_start`, `agent.message_delta`, `agent.message_done`, `agent.reasoning_start`, `agent.reasoning_delta`, `agent.reasoning_done`, `agent.tool_call`, `agent.tool_result`, `agent.message`, `agent.compaction_start`, `agent.compaction_done`, `agent.compaction_failed`, `thread.title`, `agent.resync_required`, and `final`
   - Accepts additive assistant timing fields on `agent.message_start` and `agent.message_done`, including `started_at`, `finished_at`, `duration_ms`, and `duration_source`
   - Shows provider reasoning rows live and after refresh through the same `useThreadMessages(...)` reconciliation path as assistant/tool rows
   - Renders pending `ask_user_questions` prompts in the timeline and submits responses to the thread-scoped question-response route
   - Keeps the stream attached across `final`, so the same thread view remains ready for the next turn without a close/reopen race
   - Applies `thread.title` patches into the Bud-level thread-summary state so the thread list and workspace top bar update live
   - Shared auth-expiry detection before reconnecting, including reconnect-loop aborts after redirect
   - Relies on `useAgentStream(...)` bootstrap recovery to close native EventSource stale-cursor loops, refetch `/open` and reconcile loaded older message IDs, and reconnect from the refreshed stream cursor
   - Tracks the authorized `/agent/state.environment`. Reconcile on grant or default changes, owner feed readiness, presence, foreground return and manual refresh. Only apply the latest response for this visit. Terminal presence updates a known grant without redirecting local work.
   - Tracks `/agent/state.last_error` on loader bootstrap, normal state refresh, and stream resync so non-cancel runtime failures render in the composer error slot even if the live failed final event was missed
   - Passes the route-owned cancel action into the shared composer so the send button becomes a context-budget-aware stop button during dispatching/streaming agent turns
   - Preserves the local dispatching state if the immediate post-send `/agent/state` refresh races ahead of backend active-turn visibility, so the stop affordance remains available before the first stream token/tool event
   - Defers Stop clicks made during the dispatching startup gap until `/agent/state` or SSE reports an active turn, avoiding a no-op early cancel request while still honoring the user's cancellation intent
   - Shows `Compacting context...` while automatic compaction is active; on completion upserts `agent.compaction_done.message` (the durable `role: "compaction"` row) into the thread store, falling back to a session-only notice only when an older service omits it; failures stay session-only notices; applies `agent.compaction_done.context_budget` immediately when present and refreshes `/agent/state.context_budget` after successful compaction
   - Suppresses the generic timeline activity footer during live assistant text streaming from `agent.message_start` / `agent.message_delta`, then allows it to return after a short delay following `agent.message_done` only when the turn continues
   - Preserves visible reasoning rows as normal transcript content while leaving thread previews, notifications, and model replay to the backend contracts

4. **Bud-Level Thread State**
   - Parent `/$budId` route now owns mutable `threads` state rather than treating loader data as immutable
   - Child routes receive `threads`, `upsertThreadSummary(...)`, `patchThreadSummary(...)`, and `removeThreadSummary(...)` through a Bud-route React context
   - The same context carries `forkThread(threadId)` and `forkingThreadId`; the parent route makes the call and navigates to the fork
   - Thread-detail upserts merge canonical fields like `title` and `last_message_preview` without clobbering `terminals`, which only list, `/open` and owner-feed rows carry (mutation responses omit it; the live title update passes `terminals: undefined` so the loader's older copy cannot overwrite the feed's)

5. **Connection Management**
   - Terminal connection states: connected, reconnecting, offline, disconnected
   - Automatic reconnection on SSE close
   - Heartbeat monitoring
   - Active recovery polling while the browser is stranded in reconnecting/offline
   - Disconnect overlay during prolonged outages

6. **Terminal Features**
   - Input buffering and batching for explicit browser-derived terminal bytes only
   - Raw `Ctrl+C` over the normal terminal input path from both keyboard and the terminal menu
   - History backfill on connect
   - Scroll-to-top detection for truncated-history affordances

7. **Shared Workspace Frame**
   - Reuses `WorkspaceShell` with the same top bar, left/right pane contract, composer slot, and debug-panel slot as `/$budId/new`
- Reuses `useAvailableModels(budId)` so model fetching/default selection,
  Bud-local ds4 availability, and per-model reasoning normalization match the
  new-thread flow
- Uses the same `/api/models` reasoning metadata for ds4 `Fast`/`Thinking`
  selections as new-thread mode
- Initializes the selector from the loaded thread's `effective_model` and `effective_reasoning_effort`
- Persists selector changes through `PATCH /api/threads/:threadId/model-preference` and optimistically patches Bud-level thread-summary state
- Shows Bud-local ds4 options with a local-Bud source label while leaving
  endpoint/mode details hidden
   - Tracks `context_budget` from `/agent/state`, passes it to the shared composer meter, applies post-compaction stream snapshots, and refreshes it after user sends, model preference changes, bootstrap resyncs, cancel requests, and final turn events
   - The route now primarily composes `useThreadMessages(...)`, `useAgentStream(...)`, `useTerminalSession(...)`, `useFileViewer(...)`, `useWebView(...)`, `ThreadTerminalPane`, `FileViewerPane`, and `WebViewPane`

8. **File Viewer**
   - Assistant message file actions call `useFileViewer(...)` only after a user click
   - `POST /api/threads/:threadId/files/open` creates the short-lived session, then the hook fetches `HEAD` and `GET` through the existing `/api/files/:fileSessionId` edge
   - Opening a file switches the right pane to `file` mode; close returns to `terminal`
   - File mode preserves the mounted `ThreadTerminalPane` underneath an overlay so the xterm DOM instance is not destroyed while previewing files
   - Repeated clicks reuse ready non-expired entries, while reload and expired entries create a fresh audited session
   - Absolute POSIX candidates are supported by the web open flow and normalize to the backend-returned workspace-relative session path
   - Markdown previews can open absolute POSIX links with `source.kind = "markdown_preview"` while unsupported local/relative preview links stay inert
   - The first pass supports Markdown, source/code, and unknown UTF-8 text; binary/image/PDF preview and line scrolling remain follow-ups

9. **Web View**
   - Delegates proxied-site and thread web-view state to `useWebView(...)`, passing the Bud's default machine (`defaultMachineId` from `BudRouteContext`); with no machine the Web view stays idle
   - Exposes the Web view toolbar button only while that thread has an attached proxy, including during transport errors
   - The Web view tab can create or reuse an owned loopback proxied site for
     the Bud's default machine
   - Existing owned sites can be attached to the thread so multiple threads can
     point at the same local app
   - The pane mints one-time viewer grants and loads the endpoint-host iframe
     through the hosted bootstrap URL
   - Terminal/Web tab switches preserve the mounted Web view pane so the iframe
     is not recreated with a consumed bootstrap URL
   - Standalone open uses a fresh grant and top-level navigation as the
     fallback for browsers that block embedded cookie access
   - Passes HTTP and WebSocket/HMR transport readiness through to the Web view
     pane so proxied-site failure states are visible in the right pane
   - When terminal recovery transitions back to connected, the route triggers a
     guarded Web view refresh only if an active Web view has an unavailable HTTP
     transport snapshot
   - Live `web_view.changed` events refresh the owned attachment. An open reveals Web only when its revision still matches and the user has not switched panes during refresh. Detach clears the attachment. Historical tool rows remain readable.

10. **Ask User Questions**
   - Pending `ask_user_questions` rows render the `QuestionRequestCard` inside the timeline
   - Submission posts `ask_user_questions_response_v1` payloads to `/api/threads/:threadId/agent/question-requests/:requestId/responses`
   - Submission reconciliation delegates to `submitQuestionResponseFlow(...)` in `web/src/features/threads/question-response-submit.ts`
   - Live continuations keep the stream connected while fallback/idempotent responses refresh the transcript/runtime bootstrap
   - The route maps `/agent/state.phase === "waiting_for_user"` and live `ask_user_questions` tool calls to a paused UI status
   - The route maps `/agent/state.phase === "waiting_for_terminal"` and live `terminal.wait` tool calls to `waiting_for_terminal` ("Waiting on terminal"): the agent is idle until the terminal settles; the composer stays enabled (a follow-up message supersedes the wait server-side) and Stop remains available
   - The timeline thinking indicator is hidden while paused for user input
   - Normal composer input stays enabled while a pending structured prompt is visible; follow-up sends use the normal message route and let the service close the prompt

**Terminal auto-open**: the agent's FIRST `terminal.*` tool call in a
fresh chat expands a collapsed viewer to the terminal — derived from the
transcript (fires only when loaded history has no prior terminal tool
rows), once per thread visit, desktop only, and never replaces an open
web/file view. No storage. When it fires, the pane selects the terminal that
call names: a result's `terminal_session_id` / `terminal_handle`, or the
call's `args.terminal` handle resolved through the thread's `terminals`, else
the default. A terminal tool already pending when the thread loads selects its
terminal the same way. A terminal pane the user already has open is never
switched to another tab.

**State**:
```typescript
// UI state
status: 'idle' | 'dispatching' | 'streaming' | 'waiting_for_user' | 'waiting_for_terminal'
messages: ApiMessage[]
messagePage: ApiMessagePage['page']
viewMode: 'chat' | 'terminal' | 'web' | 'file' | 'browser' | 'none'  // chat-first: desktop starts 'none' (viewer collapsed); clicking the active tab collapses
transcriptMode: 'chat' | 'model'  // session-only, reset on thread switch; 'model' hides the mounted ChatTimeline while showing ModelContextView, preserving inspection/disclosure
terminalMenuOpen: boolean

// Feature-hook state exposed to the route
terminalState: string
terminalConnection: 'connected' | 'reconnecting' | 'offline' | 'disconnected'
terminalReadiness: { ready, confidence, trigger, hints }
terminalHasOutput: boolean
terminalOutputTruncated: boolean
activeFileEntry: FileViewerEntry | null
activeWebView: ApiThreadWebView | null
webViewStatus: 'idle' | 'loading' | 'ready' | 'error'
questionSubmitError: string | null
contextBudget: ApiContextBudget | null
agentEnvironment: ApiAgentEnvironment | null
error: string | null
assistantActivityGate: AssistantActivityGateState
activeCompaction: ApiAgentCompactionStartEvent | null
contextCompactionNotices: ChatTimelineNotice[]  // failures + legacy-service completions only; completed compactions are transcript rows
// draft reasoning rows are represented inside messages as synthetic role: "reasoning" rows until persisted
```

**Terminal Event Handling**:

| Event | Action |
|-------|--------|
| `output` | Decode base64, write to xterm (no resize - xterm handles rendering) |
| `status` | Update terminal state |
| `ready` | Update readiness indicators |
| `terminal.machine_offline` / `terminal.machine_online` | Record presence for the machine named by the payload's `machine_id` (`updateMachineStatus`; the status context maps it to Buds) and trigger recovery |
| `heartbeat` | Track last event time |
| `history` | Backfill initial output |

**Resize Optimization**: Terminal resize requests are only sent when dimensions actually change (window resize, panel toggle). Output events don't trigger resize - xterm handles content rendering internally. Dimension tracking via `lastSentDimensionsRef` prevents redundant requests.

**Connection Recovery**:
- SSE close → Start reconnect timer
- Exponential backoff: 1s, 2s, 4s, ... up to 30s
- On reconnect: rerun `terminals/:sessionId/ensure`, fetch authoritative session state, backfill history, and only then return to `connected`
- If the SSE stream remains open but the machine is offline, the terminal hook keeps polling `terminals/:sessionId/ensure`; if the stream itself closes, reconnect attempts are driven only by the backoff timer
- Web view recovery watches the terminal connection transition to `connected`
  and only refreshes the Web view REST snapshot when the current active Web view
  was gated by unavailable HTTP proxy transport

## Types

From `@/lib/api-types` / `@/lib/terminal-data`:
- `ApiMessage` - Message from API (`message_id`, `client_id`, role, content)
- `ApiMessagePage` - Paged transcript window with opaque cursors
- `ApiContextBudget` - Context meter snapshot attached to `/agent/state`
- `ApiAgentCompactionStartEvent` - Live compaction activity event used for the thinking label
- `decodeTerminalData()` - Base64 decode helper

From `@/components/workbench/chat-timeline`:
- `ChatTimelineNotice` - Non-transcript timeline marker state for route-owned activity notices

## Dependencies

| Import | Purpose |
|--------|---------|
| `@tanstack/react-router` | Route definition, navigation |
| `@/components/workbench/*` | UI components |
| `@/components/debug-panel` | Dev-only debug info |
| `@/contexts/layout-context` | Thread panel toggle |
| `@/contexts/bud-status-context` | Bud online status |
| `@/features/threads/*` | Extracted transcript, agent-stream, terminal session, file-viewer, and web-view hooks |
| `@/features/threads/assistant-activity-indicator-state` | Client-side gate for hiding the timeline activity footer while assistant text is visibly streaming |
| `@/lib/file-paths` | File-open candidate payload type |
| `@/lib/transport`, `@/lib/api-types`, `@/lib/messages`, `@/lib/models`, `@/lib/auth-redirect` | Split API/runtime helpers |
| `lucide-react` | Icons |

---

*Referenced by: [../routes.spec.md](../routes.spec.md)*

## Durable invocation mode

The existing-thread view displays canonical invocation status from SSE. Pending
inventory hints trigger coalesced cheap state reads; the five-second thread poll
is removed in favor of one cheap backstop state read per visible minute. Only full bootstrap adopts a new stream cursor. Requests are fenced
by owner/thread and generation; foreground/reconnect reconcile canonical state.

For unexpected `needs_review` interruptions, an inline notice says what the run
recorded (`invocationReviewPrompt`, from the row's `review` facts) and offers a
single Stop run button. It mentions the terminal and offers terminal access only
when the run used a terminal tool. A `failed` or `expired` run shows its final
state as a note with a Dismiss button, remembered per run in local storage. The
button submits the existing owner-authorized timestamp-bound abandonment request;
no additional checkbox is required. Duplicate submissions and obsolete visits
remain guarded. Explicit Stop during execution completes cancellation without a
second review once the worker finishes or fenced lease recovery releases it.
History and uncertain command evidence remain intact. New-thread layout is unchanged.

Pending app-data requests render once at their original tool position from the
canonical `pending_data_requests` snapshot, including after cold bootstrap.
Allow/Deny acts inline; View details opens the shared read-only dialog. The live permission tool
event requests a state refresh instead of adding a generic running tool row;
pending invalidation clears resolved cards; transcript events supply results.
New-thread layout is unaffected because permission requests require a persisted
thread. Browser interaction remains unverified.

Routine Queued/Preparing/Running/Completed/Canceled/Waiting-for-answer strips
are omitted. Only retry, Bud/model unavailable, failed, expired and needs-review
notices remain. Canonical cancellation availability reaches the existing composer
Stop control even while queued or waiting for input; there is no second Stop row.
Review controls and owner-authorized cancel paths remain unchanged. New-thread
composition retains its default behavior and requires no invocation notices.

Live automation activation requests refresh durable state and set waiting-for-user
status. Cold recovery uses `pending_automation_requests`; the timeline renders
the shared review at its original tool position. No separate top-of-chat automation
panel is added. New-thread layout is unaffected because proposals require an
existing admitted invocation. Decisions use the existing owner-authorized human
endpoint; pending and transcript events reconcile resolution.

Existing-contact tool events enter waiting state only when their public args
identify a committed pending existing-contact review; no-work/error tool calls
continue as ordinary activity. Cold state recognizes `pending_bootstrap_requests`
and renders the shared review in place. Pending hints remove resolved reviews; transcript events supply results. New-thread layout remains unaffected.


ChatDataContext now opens from the top-bar settings icon beside the transcript
toggle, with Automations and Data access inside a native modal rather than above
the conversation (see `plan/chat-settings-modal.md`).
Active rules are selected by the saved execution target, not their originating
chat or edited draft. Data access explicitly describes the owner-wide grant.
Owner/thread changes remount the modal and cancel reads; closing aborts reads. New-thread layout
remains unchanged because these controls require a persisted conversation.

## Preserving model selection intent

New-thread sends include model/effort only after a deliberate picker change.
Existing-thread sends otherwise omit those fields and let the service resolve
the saved preference. Picker changes still PATCH preferences and may accompany
send while persistence is in flight. Bootstrap/default/fallback display does not
become an explicit preference write. A missing local selection stays selected
across catalog changes. The composer offers recovery using live availability.
Other server warnings clear on deliberate replacement. A rejected model
selection restores the unsent draft. Accepted messages are never resubmitted.

## Web streaming parity (September 13, 2026)

Thread content is keyed by authenticated owner and thread ID. State/bootstrap refreshes capture the current
visit, request sequence and stream revision; obsolete responses cannot rewind
streamed activity. `message_done` classification reaches message state immediately,
and explicit nonempty final completion suppresses progress before persistence.
Same-thread loader refresh does not reset live lifecycle state after stream activity.
Send responses are fenced by visit as well. Existing authenticated owner-scoped
REST/SSE boundaries remain unchanged; no new endpoints or owner stamping.

Both new and existing sends render immediate response space with spinner grace.
Existing chat remains mounted when model view is selected so inspection survives;
zero-size geometry does not resume follow. Route passes `responseActive` separately
from spinner visibility to the shared timeline. See the parity plan for outstanding
browser layout, focus and performance validation.

Spinner eligibility no longer applies a second invocation-state check over live
status. Snapshot mapping is centralized in the tested `getStatusFromAgentState`
helper; fresh stream activity can advance it without waiting for a DB refresh.
Explicit stream waits/final and accepted recovery snapshots continue to suppress
progress. See [debug note](../../../../debug/web-spinner-stale-snapshot.md).

Post-send durable admission (`pending`/`leased`/`running` with inactive runtime)
keeps dispatching progress visible through worker startup. Accepted blocked/waiting
or terminal states still clear it; no cosmetic timer masks the transition.

## Browser pane integration

`useBrowserPane` owns one event-driven inventory reader and visit-local reveal identities.
Its thread-scoped `stateFeed` is passed to BrowserViewer and shared with lifecycle
controls, avoiding separate subscriptions or healthy metadata polls.
Only new committed handoffs reveal
Browser once. Existing history and first inventory are baselines; repeated events
never override dismissal. Explicit inline links use the same open context. The
shared viewer uses the right split pane (narrow layouts: a peer view); its identity
survives resize/polling. Composer autofocus is keyed to thread, not viewer mode,
so automatic reveals do not steal focus. Terminal receives its existing hidden
file-overlay mode while Browser is selected. Dismissal releases viewer control
without closing the remote browser or resuming the agent. New-thread layout needs
no discovery until creation navigates into the existing-thread route.

New threads have no browser session, so their layout remains unchanged.

The thread supplies the shared browser wait-action context: mounted-viewer return,
matching-session control errors and authenticated invocation-specific cancellation.
The previous top-of-chat return notice is replaced by durable inline cards.


Browser wait actions receive visibleSessionId only in browser view mode; selecting another pane restores the inline Open browser entry point.

## Turn timing wiring

The existing-thread route forwards `agent.turn_timing` to the message hook's
settled lookup and passes that lookup to ChatTimeline. The owner/thread-keyed
workbench remount clears it on identity changes. Timing callbacks do not mutate
turn/spinner status or trigger transcript refreshes.


## Requesting-client browser geometry — M4

Both `new.tsx` and `$threadId.tsx` snapshot `requestViewport` before clearing the
composer or creating a thread, and send optional `browser_viewport` in the message
body. This measures the intended browser peer/split surface even when it is not
mounted. No browser is opened by sending a non-browser request; geometry remains
metadata outside prompt text. Divider changes affect only the next send/explicit
Fit, never a passive remote resize.

## Invocation lifecycle stream

The existing-thread route now merges canonical `agent.invocation_changed` events
into its bounded durable state and maps selected-invocation progress immediately.
A queued sibling does not replace a reserved invocation's status; a delayed
running notification does not erase active streaming/terminal-wait presentation.
Bootstrap recovery uses `/open` and bounded loaded-history reconciliation.


Thread open omits optional context-budget/browser/web-view work explicitly. Recovery
uses the shared early checkpoint; persisted rows beat replayed synthetic/insert
rows. `transcript.message` uses the canonical decoder and `transcript.invalidated`
starts recovery. Pending inventory hints replace the old durable-state polling fallback. New chat uses one atomic create/opening-message POST and retries the
same mounted request/key; no cross-reload retry persistence is claimed.


## Optional context budget and compact tools

The owner/thread-keyed route mounts `useContextBudget` after the `/open` loader
resolves. Initial optional budget loading does not block transcript paint or stream
attachment. Accepted `/open` recovery preserves omitted budget values and starts
an independent budget refresh. Explicit state/compaction budgets supersede older
optional reads; those reads never apply agent lifecycle or stream cursors.
Failures retain the last known meter. Explicit refreshes after send, model
change, cancel and final start independent `/context-budget` reads; pending-inventory
recovery is event-driven. Browser notices use structured tool payloads only.

## Fork

A thread is forked from its rail row (`thread-panel.tsx`, the Bud route's
`forkThread(threadId)`); the top-bar fork button was removed (2026-12-08) ahead
of forking from a chosen message (TODO.md).
`useForkSource(initialThread)` resolves the thread this one was forked from and
the route passes a `ForkMarker` to `ChatTimeline` (`forkMarker`), whose link
navigates to the source thread. A fork's own transcript starts empty: the
inherited conversation is model context only, so the marker and
`FORK_EMPTY_NOTE` are all the empty fork shows. The fork appears in the thread
list three ways: the parent route upserts the fork response, the fork's loader
upserts its `/open` row, and the owner feed publishes the inserted thread row.
`new.tsx` is unchanged and stays the "New chat" entry in the thread panel.

## Threads an agent starts

Ownership: the open thread is the viewer's (the loader's `/open` 404s
otherwise). `GET /api/threads/:thread_id/started` and
`PATCH /api/threads/:thread_id/listed` are authorized by the service through
that thread, and links to other threads go through their own loaders.

- **Started list**: `useStartedThreads(threadId, liveTurnId !== null)` feeds
  `StartedThreads`, a collapsed strip at the top of the chat pane. The route
  calls `refresh()` for historical thread tool results. While a turn is live,
  the hook polls for CLI starts in the visible tab even with no prior child.
- **Markers**: `useStartedBySource(initialThread)` gives the "Started by"
  marker (`startedByMarker`), above the fork marker; a thread can have both.
- **Links**: the route provides `ThreadLinksContext`: `openThread` navigates
  to `/$budId/$threadId` (with a null Bud it reads `GET /api/threads/:id`
  first and reports a missing thread in the error line), `budIdForThread`
  answers from the started list, `budAccentColor` from the route context's `buds`.
  It also carries `budId` and `openBudContent`, which navigates to
  `/$budId/content` (with `?commit=`), for the link on a `bud_apply_patch` row.
- **Listed**: `useThreadListed(initialThread, upsertThreadSummary)` drives
  `ThreadListedNotice` at the top of the chat pane. Adding to the list upserts
  the returned row; removing passes a `listed: false` row, which the Bud route
  removes. While the thread is unlisted the route does not upsert it (the
  loader row, title updates and model-preference responses are all skipped),
  so it never shows in the thread panel; its title then comes from the loader
  row and the live `thread.title` event (`liveTitle`).
- **Unlisted Bud**: see `routes.spec.md` (`loadBudsForRoute`).

## Web view listener availability

`$threadId.tsx` passes Web pane visibility into `useWebView` to limit site inventory polling to the active pane.

## Content links

`content.tsx` accepts optional `path` and `commit` search parameters.
The content screen opens the selected file at the current or historical
revision through the normal owner-scoped Bud content API.
