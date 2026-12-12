# workbench

Main application components - the core workspace UI.

## Purpose

Provides the main layout components for the Bud workbench: navigation rail,
thread panel, workspace shell, chat timeline, command composer, terminal views,
file viewer, and proxied web-view pane.

## Files

### `bud-rail.tsx`

Left sidebar navigation showing connected buds.

**Types**:
- `BudCapabilities` - Device capabilities (sessions, terminal)
- `BudProfile` - Bud data (id, label, color, status); status, tags and capabilities are those of the
  Bud's default machine, filled in by the `/$budId` layout

**Features**:
- Numbered bud buttons with accent colors
- Online/offline status indicators (green/orange dots)
- Real-time status from `BudStatusContext` (keyed by Bud id, derived from the default machine's presence)
- Theme toggle button (light/dark/system)
- Global account-settings button beneath the theme toggle
- "+" button (`onCreateBud`): the `/$budId` layout opens `CreateBudDialog`

**Styling**:
- Background uses the same secondary tint as account settings and the thread list panel.
- Neobrutalist design: thick borders, hard shadows
- Hover lift effect (`-translate-y-0.5`)
- Active state removes shadow

### `thread-panel.tsx`

Thread list sidebar for conversation navigation.

**Type**: `ThreadSummary` - Thread metadata including:
- `thread_id`, `bud_id`, `title`
- `last_conversation_at`, `last_activity_at`, `last_message_preview`, `message_count`
- `terminals`: the thread's live terminals, oldest first (`session_id`, `handle`, `label`, `state`, `is_default`); replaces the former `has_terminal_session` / `session_state` / `session_id`
- stored/effective model selection fields (`model`, `reasoning_effort`, `effective_model`, `effective_reasoning_effort`, `model_selection_source`)

**Features**:
- Sorted by persisted conversation timestamp, then creation and ID (descending); tool/stream activity cannot reorder rows
- "New chat" lives IN the list as the first card-shaped item (dashed border
  + Plus icon; solid accent border when the new-thread route is active) —
  no separate header button
- Header: hamburger (closes the panel via `onToggleOpen`; the workspace top
  bar hides its own hamburger while the panel is open), centered bud name
  (button → Bud settings, General tab) and a gear (→ General tab) via
  `onOpenBudSettings(tab)`. Terminal sessions are a tab inside that modal;
  the former Layers shortcut is gone
- Account settings are intentionally not shown here because this header is Bud-scoped
- Delete button with confirmation dialog
- Fork button beside delete (hover or keyboard focus; `onForkThread(threadId)`). Every row's fork button is disabled
  while `forkingThreadId` is set, and that row's stays visible. The parent Bud layout makes the call, opens the fork
  and reports a failure through the shared mutation-status banner
- Delete success/failure now bubble up through `onStatusChange(...)` so the parent Bud layout can show a visible shared mutation-status banner instead of silently logging or only updating local button state
- Terminal indicator (icon + one state dot) when the thread has any terminal: `summarizeThreadTerminals` gives `active` if any terminal is active, else the default terminal's state; a count follows the icon when there is more than one, and the tooltip says "N terminals"
- The delete confirm notes that the thread's terminal(s) will be closed
- Message count badges
- Relative timestamps ("just now", "5m ago")
- Titles can update live from `thread.title` stream events because the parent Bud route now patches thread summaries in local state

**Session State Colors**:
| State | Color |
|-------|-------|
| `active` | Green |
| `ready`, `idle` | Blue |
| `creating`, `pending` | Yellow (pulsing) |
| `closed` | Gray |

### `fork-marker.tsx`

`ThreadSourceMarker({ kind, source, onOpenThread })`: a quiet line at the top
of a transcript naming the thread this one came from. `kind: "fork"` reads
"Forked from <title>"; `kind: "started"` reads "Started by <title>" (the
thread whose agent started this one). `ForkMarker` and `StartedByMarker` are
the two kinds. `source` is a `ThreadSource`
(`features/threads/use-fork-source.ts`): `found` links to the source thread
through `ThreadLink` (an untitled one reads "an untitled thread"), `deleted`
reads "a deleted thread" and `unavailable` "another thread", both without a
link. Also exports `FORK_EMPTY_NOTE`, the line `ChatTimeline` shows under the
fork marker while the fork has no messages of its own.

`fork-marker.test.tsx` renders `ChatTimeline` with and without markers: the
empty fork (marker plus note, no plain empty state), a fork with messages
(marker above them, no note), a partial page (`hasOlderMessages`: no marker
yet), a thread that is not a fork, and a thread with both markers ("Started
by" first).

### `thread-link.tsx`

`ThreadLink({ budId, threadId, onOpenThread?, className, style, children })`:
the one link to another thread, used by the markers, the started list, agent
message rows and tool rows. With a Bud it is a plain anchor to
`/<bud_id>/<thread_id>`, so it needs no router: a plain click goes through
`onOpenThread` (default: `ThreadLinksContext.openThread`) and modified clicks
are left to the browser. With `budId` null it first asks
`ThreadLinksContext.budIdForThread`; if that knows nothing it is a button that
calls `openThread(null, threadId)`, and it renders nothing when there is no
page to ask.

### `thread-waits-strip.tsx`

`ThreadWaitsStrip({ waits, stopping, error, onStop, onOpenThread, alignToPaneRef })`: what this
thread is waiting for (`thread_wait`), above the composer; an empty hidden
`div` when no wait is pending, and the composer stays usable. It is a rounded box
inset to the transcript column with `useComposerColumnAlignment` (from
`chat-pane-resize.tsx`, as the composer aligns its text), or `px-4` before the
pane is measured. The wrapper stays mounted while empty because that hook
measures from mount only (its effect re-runs only when its refs change). A header ("Waiting for 2 threads",
"Waiting for the first of 3"; with several waits it counts every thread and
each group gets its own heading) with a spinner, a collapse toggle (open by
default) and "Stop all" while two or more threads can still be stopped (with
one, its own Stop does the same). One row per
awaited thread: its title linked to the thread ("Untitled thread" otherwise),
its state label, and "Stop" on threads still queued, working or waiting for
their owner. Stop buttons are disabled while a stop runs ("Stopping…"); an
error shows under the strip. Stop ends that thread's work outright; the
results still arrive in the transcript once the wait's condition is met.
Rendered in `started-threads.test.tsx`.

### `started-threads.tsx`

`StartedThreads({ threads, onOpenThread })`: the threads this thread's agent
started, as a strip above the transcript in the chat pane. Nothing when the
list is empty. Collapsed (the default) it is one line: "Started N threads" and
the per-state counts from `summarizeStartedThreads`, in the foreground colour
and bold when any thread is waiting for the person. Open, it lists one row per
thread (title or "Untitled thread", "started N" when that thread started
threads of its own, and the state label), scrolling past about eight rows. A
row is a `ThreadLink` to the row's own `bud_id`, which can differ from the
open Bud. `waiting_for_you` is an accent pill; `failed` uses the destructive colour.

### `thread-listed-notice.tsx`

`ThreadListedNotice({ listed, startedByThread, pending, error, onSetListed })`:
a line above the transcript. An unlisted thread reads "This thread is not in
your thread list." with "Add to list"; a listed thread an agent started reads
"This thread is in your thread list." with "Remove from list"; any other
thread shows nothing. The button is disabled while a change is in flight and a
failure shows under it.

### `agent-message-attribution.ts`

`agentMessageAttribution(message)`: `{ name, budId, threadId }` for a message
another thread's agent sent here (`role: "system"`, `metadata.origin ===
"agent"`), else null. The name is `source_bud_name`, then `display_role`, then
"Another Bud"; ids come from `source_bud_id` and `source_thread_id`. Nothing
is read from the message text.

`threadWaitDelivery(message)`: `{ until, threads }` for the results of this
thread's own `thread_wait` (an `agent`-origin system row with
`metadata.kind === "thread_wait_delivery"`), else null; each thread is
`{ threadId, budId, title, status, reason }` from metadata.
`threadWaitDeliverySummary` is the collapsed line ("2 threads finished",
"1 of 3 threads finished"). `ChatTimeline` renders a delivery as
`ThreadWaitDeliveryRow`, a quiet collapsed row listing each thread (linked)
and how it ended, expandable to the delivered text, instead of a message from
a Bud. Node-tested in `agent-message-attribution.test.ts`.

`started-threads.test.tsx` renders `StartedThreads`, `ThreadListedNotice`,
`ThreadLink`, `ThreadToolLink` and agent message rows in `ChatTimeline`: the
collapsed summary and opened rows with each row's own Bud in its link, the
waiting-for-you mark, both notice forms, the tool link with and without a Bud,
click handling, the agent message's name, accent, link and lack of
user/system styling, one link per thread for a wait on several, and the
collapsed `thread_wait` delivery row.

### `chat-timeline.tsx`

`startedByMarker?: ReactNode` and `forkMarker?: ReactNode` are rendered, in
that order, at the start of the transcript once no older messages remain to
load. With a fork marker, the empty state is `FORK_EMPTY_NOTE` instead of
"No messages yet".

A message from another thread's agent (`agentMessageAttribution`) renders as
an ordinary message row: the sending Bud's name in the header, a dot in that
Bud's accent when `ThreadLinksContext.budAccentColor` knows the Bud, the name
linked to the sending thread when the row names one, "· from another thread",
and the content through the assistant Markdown renderer. It has no user rail
and no system or automation styling, and it stays visible when generic system
rows are hidden.

A top-level tool row shows `ThreadToolLink` ("Open thread") under its content
when the result names another thread; the rest of the row is unchanged.

Tool payload lookup is shared with work-group details through `tool-payload.ts`.
Canonical results and locally synthesized pending forms both use `tool_payload`,
supplemented by service timing and local pending metadata. Display content is never
parsed as tool JSON. Null/missing payloads retain plain-text rendering without
resurrecting a tool from metadata. `tool-payload.test.ts` covers continuations,
pending forms, null payloads and structured-payload precedence.

Google `connect_request` results render dedicated connected-apps cards outside
work disclosures. Each card requests exactly the service/access declared by the
server for the task, when the stamped thread matches the mounted thread. The card
honors a named connection or explicit Add request, and asks the user to select an
account for ambiguous grants. Owner/thread/account/service/access changes cancel
obsolete inventory reads and OAuth navigation. Consent returns to the originating
chat without automatically resuming Google work. Mounted coverage lives in
connected-apps/google-connect-card.test.tsx.

Message list with auto-scroll and full-height message rendering.

**Type**: `ChatMessage` - Thread message data keyed by stable `client_id` identity

**Props**:
- `messages` - Array of ChatMessage
- optional `notices` - Non-transcript timeline markers: failed compactions, and completed compactions only when the service is too old to send the durable row
- optional `liveTurnId` / `turnOutcomes` - Agent-work projection inputs (active run's turn id; session-local `final`-event outcomes) owned by the thread route
- optional `activityIndicatorVisible` / `activityIndicatorLabel` - Route-owned active-agent footer state rendered after the latest timeline item
- optional upward-pagination props for older transcript loading and scroll-anchor preservation

**Features**:
- Consumes chronologically ordered thread messages directly from `useThreadMessages(...)` instead of re-sorting the full list locally on every render
- Projects messages through `createTimelineProjector()` (features/threads/agent-work-projection): reasoning, non-question tool calls, and intermediate assistant commentary render as one `AgentWorkGroup` row per turn; user/system/final-assistant/question rows and `role: "compaction"` marker rows stay top-level (a mid-turn compaction splits that turn's work into two groups around the cut)
- Work-group and per-item expansion state is ephemeral component state keyed by stable projection ids (turn ULIDs — globally unique, never persisted)
- Visible DOM geometry drives the single viewport owner; the old `scrollSyncKey` and competing scroll writers are removed.
- The route owns footer visibility, including gaps while a live work group exists; assistant text streaming suppresses it and existing wait/compaction states retain their presentation.
- Follow visible content growth only while follow intent remains active; manual disclosure cancels pending follow before mutation.
- "Stick to bottom" behavior with manual scroll override
- Older history loads automatically while scrolling up: a sentinel above the first row is observed (`IntersectionObserver`, root = the scroll container, 600px top margin so the fetch starts before the user hits the top); the observer is re-created after each load so a still-visible sentinel (short page, tall viewport) keeps loading until the pane overflows. Shows "Loading older messages…" while fetching; after a failed fetch auto-loading pauses and a retry control appears; nothing renders once there is no older history
- Supports parent-owned scroll-container refs so route logic can preserve the viewport anchor while prepending older pages
- Copy message button (appears on hover, bottom-right)
- Tool payload viewer now lazy-loads `@microlink/react-json-view` only when a payload is expanded, with a plain JSON fallback while the viewer chunk loads
- Per-message copy/payload state now lives inside memoized message rows, so toggling one message does not force the full timeline to churn through list-wide UI state maps
- Messages render at their natural height without the former 500px clamp or expand/collapse row controls
- Role-based avatar colors and styling
- Reasoning renders in collapsed activity sections by default; expanded details use muted Markdown with no assistant file-open actions.
- Tool content renderers for specialized display
- Assistant draft rows render through the shared Streamdown-backed role renderer in streaming mode without Streamdown text-reveal animation or caret chrome until the canonical persisted assistant row replaces them
- Pending `ask_user_questions` tool rows render an inline response form and submit through a parent-owned callback
- `role: "compaction"` rows render as `CompactionRow` (`features/threads/compaction-row-state.ts`): collapsed, the same centered pill as the live notice ("Context compacted · Mid-turn · 245k → 12k"); expanded (click, when a summary exists), the summary the model now carries, rendered with the assistant markdown renderer under a "What the model now remembers of the conversation above" caption. Session-only compaction notices remain for failures and for older services without the row
- Active-agent thinking/compaction feedback renders as a non-transcript footer inside the scrollable timeline so the newest message remains fully visible above it
- The parent thread route now passes the hook-owned message objects directly, preserving `client_id` identity without an extra route-local remap step
- Assistant messages can expose explicit file-open actions for conservative local path references parsed from Markdown links and inline code; actions call a parent callback and never create file sessions during render

**Note**: Renders the scrollable message area plus non-transcript timeline footers. Parent component provides the container wrapper.

### `automation-attribution.ts` and `automation-attribution.test.ts`

Recognizes server-stamped system-origin automation input, retaining its recorded
name/revision/run/event identity independently of current rule state. The name
comes from `automation_name` metadata; messages admitted before it began with
"Automation: <name>", which is the fallback. Tests reject
ordinary messages and text-only impersonation, and cover incomplete metadata.
Chat timeline renders these as compact expandable Triggered by rows even when
generic system messages are hidden. Expanded rows retain full original input;
model context and persisted transcripts are unchanged. The expanded row links to the exact rule via `/automations?rule=...`, where
existing delivery history is available. Original historical revision IDs stay
visible even when current rule state has changed.

### `chat-pane-resize.tsx`

Drag-to-resize for the chat-pane ↔ terminal/web/file divider (md+ only).

**Exports**:
- `useChatPaneWidth()` — `{ width: string | null, setFraction }`; the
  dragged split is stored as a FRACTION of the pane row (localStorage
  `bud:chat-pane-fraction`, shared by the `$threadId` and `new` routes),
  so opening the thread panel or resizing the window shrinks both sides
  proportionally. `width` is the CSS value `clamp(280px, N%, 70%)`; null
  means the responsive defaults (`20rem` md / `24rem` lg).
- `ChatPaneResizeHandle` — absolutely-positioned strip over the pane's
  right border, rendered inside the (relative) chat pane. Pointer capture
  keeps the drag alive over the terminal/iframe; double-click resets to
  the defaults; arrow keys nudge ±24px when focused (`role="separator"`).
- `useComposerColumnAlignment(paneRef, elementRef)` — ResizeObserver-backed
  alignment of a full-width element (composer, top bar, waiting strip) with the transcript
  column: `paddingLeft` (820px centering + 8/15/30px gutter tiers + 3px
  rail) and `controlsRight` (column text edge when chat is the only view;
  classic 12px when a viewer is open).

The pane consumes the width via a CSS variable
(`md:w-[var(--chat-pane-width,20rem)]`), so mobile's `w-full` never sees
custom widths.

### `agent-work-group.tsx`

One turn's presentation under [web/mobile parity](../../../../plan/web-mobile-streaming-parity.md).

- `ActivitySection` renders one initially collapsed header: newest introduced
  tool/reasoning summary while live, or reasoning-step/tool-call counts when completed,
  Cpu/Wrench icon, and running/failure counts. Reasoning item titles strip leading,
  trailing and paired inline Markdown decoration; expanded details keep Markdown.
  Opening shows compact item rows; full existing tool/Markdown details mount only
  after opening an item. Tool titles use `tool_payload.tool` alongside command/input
  summaries; `terminal.open` / `close` / `list` rows and thread tool rows
  (`kind: "thread"`) use the result's `summary`. An expanded tool item ends
  with `ThreadToolLink` ("Open thread") when its result names another thread.
  Terminal send/observe/wait rows carry a `TerminalHandleTag` (`t2`) after the
  title once the thread has shown several terminals (`TerminalTagContext`). Browser rows use a globe and intent summary, with the tool name in expanded
  details. Browser exec details extract summary and code from pending fields or
  completed args, rendering JavaScript with the shared Markdown code-block renderer.
  Fences inside code remain literal. Outcome guidance remains in details. Both generic and specialized tool details offer Show/Hide payload;
  full JSON is formatted only while that disclosure is open. Null historical
  payloads retain their original text without an empty payload control.
- Commentary remains at the timeline root with stable message keys through
  streaming and intermediate classification. Explicit completed final folds prior
  work into a closed `AgentWorkGroup`; final Markdown retains its host identity.
- Expanded Worked for bodies have 8px top padding below the disclosure button.
- Expanded tool/reasoning details use a shared 20px left inset past the chevron
  and gap, aligning browser content with the globe. Details have 8px top spacing
  and bottom padding.
- The full Worked for label, including duration, is italic when collapsed and
  normal when expanded.
- The full-width Worked for section uses the message hover background (`secondary/40`)
  and retains that background across its header and contents while expanded.
- Inner disclosure choices survive the final fold. Reopening no-commentary work
  shows compact items directly. Inactive work without final remains unfolded.
- Memoized sections compare message references and only their own expansion bits;
  weak summary/segment caches avoid reparsing unchanged content. Disclosure IDs
  are pruned when membership disappears and reset on thread remount.
- Buttons expose aria-expanded/controls. Focus lost by final consolidation moves
  to the work disclosure with preventScroll. Browser accessibility validation is pending.

A collapsed tool item reads `<tool> · <detail>`. For `terminal.open` / `close` /
`list`, the thread tools and the Bud's own-file tools (`kind: "bud_content"`)
the detail is the service's one-line `summary`.

### `agent-work-group.test.tsx`

Server-render tests cover collapsed live sections, 50-call/zero-detail mounting,
parallel active counts, completed disclosures, no/empty commentary, semantic
boundaries and the timeline footer. Compact-contract regressions cover tool names,
pending command summaries, null historical payloads, and mounted lazy payload
disclosure for generic browser and specialized terminal tools.

### `streaming-parity.test.tsx`

Mounted React tests use dev-only `react-test-renderer` to verify commentary/final
host identity, disclosure persistence, same-tick message updates, stale removal,
A → B → A older-response fencing, and viewport policy with simulated DOM geometry.
These tests do not measure actual layout, painting, accessibility or frame timing.

### `use-transcript-viewport.ts`

Single owner of transcript scroll intent, offset reads and offset writes. Raw
measurements remain in refs/closures; only Jump to latest threshold transitions
publish React state. At most one cancellable animation-frame follow is queued,
and it rechecks follow, user gesture, selection and nonzero viewport on execution.
Manual inspection precedes disclosures. Passive resize/near-bottom clamping cannot
resume following; deliberate scroll-to-bottom, Jump or a new send can. Resize
observes visible content (including asynchronous Markdown layout), ignores hidden
zero-size geometry, and invalidates the handoff floor on width changes.
Older-page publication captures a visible element before mutation and compensates
only its remaining displacement, avoiding double compensation with native anchoring.

### `thinking-indicator.tsx`

Reserves a typography-relative response row immediately while progress is eligible;
the spinner appears after a 500 ms visual grace if work is still eligible.
Explicit activity labels (such as compaction) bypass the grace.
Given `toolWriting` (the tool call the model is writing, from output activity),
the label is `describeToolWriting`: the tool in words ("Writing a terminal
command..."), and after 3 s its size and elapsed time ("30 KB · 1m 12s"). The
component ticks once a second for the elapsed time; a fixed label wins.
The old entrance-height animation, 40px cap and dedicated follow loop are removed.
The assistant body also has a one-line minimum. Timeline handoff measures the
previous response-region height as a temporary floor while natural text consumes
it, clearing on termination/waits, width change, disclosure or final folding.
`responseActive` is execution eligibility independent of spinner visibility.

Existing normalized output activity controls eligibility: working permits progress,
text/awaiting_completion suppress it, and waits/final override it. No provider or
inactivity inference. Word rotation remains; spinner rotation respects reduced motion.
Browser geometry and performance acceptance remain pending; see the plan/debug note.

**Message Styling by Role**:
| Role | Avatar | Background |
|------|--------|------------|
| User | "U" | accent color |
| Assistant | "B" | muted |
| Reasoning | "B" | muted |
| Tool | tool icon | accent soft |

### `command-composer.tsx`

Build tag (`data-testid="web-build-tag"`, first item in the bottom controls row, left of the model selector): shows `shortBuildVersion(buildDescribe())` (e.g. `v0.1.13`); clicking toggles the full git-describe string (`v0.1.13-2-g2a57857`), which is always in the tooltip. The same describe is logged to the console at boot (`main.tsx`); see `lib/build-info.ts`.

Message input form with options.

**Props**:
- `messageText` / `onMessageChange` - Controlled input
- `status` - UI state (idle, dispatching, streaming, waiting_for_user, waiting_for_terminal)
- `onSubmit` - Form submission handler
- optional `canCancelInvocation` - Canonical durable cancellation availability, including queued/waiting work, enables the existing Stop button without an extra status strip
- optional `onCancelAgentTurn` - Existing-thread cancel action that switches the send button into stop mode while the agent is dispatching, streaming, or waiting on the terminal
- `models` / `selectedModel` / `onModelChange` - Model selector
- `reasoningEffort` / `onReasoningChange` - Reasoning level selector
- optional `disabledReason` - Human-readable reason to disable normal message composition while a structured prompt is pending
- optional `contextBudget` - Thread context budget snapshot shown as the send button radial ring and tooltip
- optional `environment` - Bud environment snapshot used to show composer-level offline status without disabling normal message sends
- `error` - Route-owned runtime/submission error text rendered above the textarea with preserved line breaks for stable diagnostic codes

**Features**:
- Multi-line textarea
- Enter to submit (Shift+Enter for newline)
- The textarea submits with a named form field so route handlers can read the live form payload during submit instead of relying only on possibly stale controlled state
- Model selector dropdown (grouped by provider); both selectors render as
  plain text with a custom chevron (`FitSelect`: `appearance-none` select in a
  relative wrapper + lucide `ChevronDown`, width hugging the selected label)
  instead of bordered buttons, so they blend into the controls row
- Bud-local ds4 options are labeled with a compact local-Bud source marker while
  endpoint/request-mode details remain hidden from the selector
- Reasoning effort dropdown derived from the selected model's `/api/models` metadata, including provider-specific values such as `xhigh`, `max`, and ds4's semantic `Fast`/`Thinking` options
- Hides the reasoning selector when a model only exposes `none`
- Circular context-aware submit button with loading state only during message dispatch
- In existing-thread mode, the circular context-aware submit button becomes a stop control while the agent is dispatching or streaming, calls the route-owned cancel action, and remains enabled even when the textarea is disabled during dispatch
- The submit button renders context-budget usage as a radial border from 0-100%
  starting at the top and moving clockwise, and exposes the context tooltip on
  hover/focus
- Keeps text entry, model/reasoning controls, and submit available during `waiting_for_user` and `waiting_for_terminal` (a follow-up message supersedes a pending terminal wait); `disabledReason` remains available for other caller-owned disable cases
- Shows a compact notice when `/agent/state.environment` reports `machine_offline` ("This Bud's machine is offline.") or `no_machine` ("This Bud has no machine yet."); the composer remains usable because the agent can still respond without machine tools
- Shows sanitized runtime agent failures from `/agent/state.last_error` or failed `final` events in the existing composer error slot, not in the transcript
- Consumes shared `ModelInfo[]` from `@/lib/models` rather than owning a route-local model type

### `context-send-button.tsx`

Circular composer submit control with the context-budget ring and popover.

**Props**:
- optional `contextBudget` - `ApiContextBudget` from `/agent/state`
- optional `modelLabel` - catalog display name for the budget's model (falls back to the id)
- `disabled` - caller-owned form disable state
- `dispatching` - whether to show the loading spinner instead of the send icon
- optional `stopMode` / `onStop` - switch the control to a non-submit stop button for active agent turns
- optional `onViewModelContext` - renders a "View what the model sees" link in the popover footer that closes it and switches the transcript to the Model view

**Features**:
- submits the composer form through a native circular `button type="submit"`;
  stop mode switches to `type="button"` with a square icon and "Stop response"
  accessible label
- shows the visual percentage against the effective compaction budget as a
  top-origin clockwise radial border (black progress over a Bud accent-muted
  track), clamped to 100%
- **Popover** (`@/components/ui/popover`, controlled): opens on hover on
  pointer devices (150ms in / 120ms out, content hover keeps it open), on
  focus for keyboard users, and on tap when the button is disabled (empty
  composer) — a tap on an enabled button is the send action and is never
  intercepted. Escape / outside click close it.
- Popover leads with utilization, used tokens against the effective limit,
  remaining capacity. The model name is omitted visually (retained in the send
  button’s accessible summary). The provider-usage-plus-additions label is omitted; measured
  and estimate-only basis labels remain visible.
- **Estimated composition** is always visible (not collapsible). It contains
  the existing segmented bar/category legend plus compaction count and reply reserve.
  Category colors remain fixed across Buds; category shares describe estimated
  composition, not provider-measured attribution. Model-view access stays visible.
- policy/provenance diagnostics (Bud cap, hard window, basis/confidence,
  source/phase) render only behind a "Diagnostics" disclosure when
  `config.showSystemMessages` is on
- handles unknown budget snapshots (reason in the footer, no breakdown)
  without crashing the composer

### `context-budget-meter-state.ts`

Pure presentation helpers for the context budget send-button popover and ring.

The `bud_content` category (the Bud's own `BUD.md` in the prompt) has its own
"Bud instructions" row, apart from "System prompt"; a Bud with no content has
no such row.

Utilization uses the service primary total. Category shares use their own heuristic
sum, not that primary total; they are not measured provider token attribution.
The popover omits the anchored-total basis label; unchanged measured input retains
the measured basis. No proportional category rescaling.


**Responsibilities**:
- map usage percentage to normal/elevated/near/over/unknown tones
- format visual percentages and rounded token counts such as `312k`
- build the structured presentation: `headline`, `subline`, `rows` (display
  groups over the API `breakdown` — user+assistant text → Messages, system
  prompt+runtime instructions → System prompt; sorted largest first;
  categories under 0.5% fold into "Other"; older services without a
  `breakdown` fall back to the messages / tool-schemas split), `footer`, and
  `diagnostics`
- first footer line: `Estimated`, `Measured by provider`, or
  `Provider usage + estimated additions`; remaining footer details contain
  compaction count and reply reserve, rendered below the always-visible composition.
  The anchored basis line is not displayed in the popover
- keep policy numbers and provenance out of product copy (diagnostics only)
- clamp radial ring progress from 0-100%

### `context-budget-meter-state.test.ts`

Node-runner coverage for rounded token formatting, ring clamping, headline /
subline copy, breakdown grouping + sorting + "Other" folding, footer variants
(accounting basis, compaction count fallbacks, disabled compaction, stale),
the no-breakdown fallback, the diagnostics/product-copy split, and unknown
snapshots.

### `question-request-card.tsx`

Inline structured prompt form for pending `ask_user_questions` tool calls.

**Props**:
- `request` - normalized `ApiAskUserQuestionsRequest`
- `onSubmit` - callback receiving the request plus an `ask_user_questions_response_v1` payload
- optional `disabled` / `error`

**Features**:
- renders boolean, single-choice, multi-choice, text, number, and place question kinds
- a `place` question is a row ("Home — 3327 26th St", or the saved place's name for a move) with "Choose on map", opening `PlacePinDialog` seeded by `placeQuestionStart` (search for `query`, or the saved `place_id`'s centre and radius; radius from `place.radius_m`, else 100); the chosen pin, radius, name and address (when given) become the answer, and the row shows the address, and the service saves the place when it accepts it
- a refused place answer (409 `place_not_found`, `place_limit_reached`) shows as words via `placeErrorMessage` and the prompt stays to retry or skip
- one question: no per-question skip or answered count, and the way out is "Skip"; a lone yes/no or single choice is answered by the click (`submitsOnClick`), with options as buttons and no submit button
- two or more questions: per-question skip, "n of N answered", and "Skip all"
- "Skip all" (and the lone "Skip") sends the skipped response; when a question is `important` it asks first, in place of the footer (`needsSkipConfirmation`)
- footer: the way out on the left, submit on the right (bud-mobile `plan/chat-card-simplification.md`, Phase 2W)
- a chosen place shows its name and address ("Pin chosen on the map" without one), not coordinates
- generates a browser UUIDv7 `client_response_id`
- submits only normalized answer payloads; labels remain display-only
- delegates default answer state, skip behavior, and response-payload construction to `question-request-response.ts`
- keeps unsupported question kinds non-crashing by allowing the user to skip them

### `question-request-response.ts`

Pure response-state and payload helpers for the structured prompt form.

**Responsibilities**:
- build initial per-question answer state for boolean, single-choice, multi-choice, text, and number questions
- build skip-all and per-question skipped answer payloads
- `submitsOnClick(request)` and `needsSkipConfirmation(request)`: which controls the card shows
- convert local form state into the `ask_user_questions_response_v1` route payload with a browser `client_response_id`
- keep labels display-only by submitting ids and normalized answer values

### `question-request-response.test.ts`

Node-runner coverage for structured prompt response helpers.

**Coverage**:
- initial answer state for every v1 question kind
- answer payload construction for boolean, single-choice, multi-choice, text, number, and place questions
- per-question skip and skip-all payload construction

### `model-context-view.tsx`

Read-only "what the model sees" rendering for the chat pane
(plan/model-view-transcript-mode.md). Fetches
`GET /api/threads/:id/model-context` on mount and whenever `refreshKey`
changes (the thread route keys it on turn end + compaction count); shows a
refresh button, a stale headline while a turn is active, and a friendly
message when the service predates the endpoint (`404`).

**Props**: `threadId`, `refreshKey`, optional `modelLabel`.

**Rendering** (from `buildModelViewPresentation`): headline + subline, then
one block per model message in exact order, with a collapsed "Tools · N · Xk
tokens" block placed right after the system-prompt block (providers render
tool schemas into the prompt root after the system text; it renders first
only when there is no system prompt) — sticky mini-header (label, provenance badge, token count), a
left rail in the popover's category palette; text and reasoning render
through the transcript's `MarkdownContent` (local links inert), tool args
as a JSON `CodeBlock`, tool results as a `CodeBlock` — pretty-printed JSON
when the result parses as an object/array (`prettyJson`), plain code
otherwise — clamped at 40 lines with "Show all"; images inline. A banner
marks the compaction summary row.

### `workspace-shell.tsx`

Responsive shell (design/responsive-web-layout.md): below `md` it is a
single-pane shell — `ViewMode` gains `'chat'`, the top bar shows the chat
tab, the composer renders only with the chat view, and the debug pill is
hidden. Panes stay MOUNTED and hide via CSS (terminal/iframe state
preservation). Tablet (`md..lg`) shows chat (w-80) + the last-used
workbench view; the thread panel is an overlay drawer below `lg` and the
bud rail lives inside the drawer below `md`. View toggle buttons are
icon-only below `md` with aria-labels.

Shared frame for the two workbench routes.

**Props**:
- `title`
- `view` / `onViewChange`
- optional `transcriptMode` / `onTranscriptModeChange` - forwarded to the top bar's Model-view (unfold/fold) toggle
- optional `chatSettings` - forwards the conversation settings modal trigger beside the transcript toggle
- optional `fileViewLabel`
- `onToggleThreads`
- `status`
- `leftPane`
- `rightPane`
- `composer`
- optional `debugPanel`

**Purpose**:
- Keeps `/$budId/new` and `/$budId/$threadId` on the same top-bar / split-pane / composer structure
- Reduces divergence between the new-thread workspace and existing-thread workspace while larger runtime decomposition is still pending

### `file-viewer-pane.tsx`

Presentation component for the thread file viewer right-pane mode.

**Purpose**:
- renders create/load/ready/error states from `useFileViewer(...)`
- presents Markdown, source/code, and plain UTF-8 text files
- passes file-open actions into ready Markdown previews so absolute POSIX links can open through the file viewer with `source.kind = "markdown_preview"`
- keeps unsupported local/relative Markdown-preview links inert instead of navigating to same-origin web-app 404s
- handles too-large, unsupported-binary, not-found, denied, expired, offline, content-changed, and generic error states
- renders a compact top header on the app background surface with filename-as-copy-path plus quiet full-opacity copy-content, reload, and close icon controls
- in the existing-thread route, renders as an overlay above the still-mounted terminal pane so xterm is preserved while files are open
- stays presentation-only: session creation and file fetch flow live in `web/src/features/threads/use-file-viewer.ts`

### `share-web-view-dialog.tsx`

`ShareWebViewDialog`: makes and manages share links for one web view
([plan](../../../../plan/web-view-sharing/implementation-spec.md)). The form has who
it's for, an expiry (1 hour to 30 days, 24 hours preselected, or **Until revoked**),
"Works once" on by default (off: up to N people or devices, or no limit, with a
forwarding warning), the app's data access in plain words with a required
acknowledgement, and the exposure notice. A new link is shown once with Copy. The
list shows each link's state, "Not opened yet" or "Opened <time> · <browser>", uses,
expiry, Revoke, Resume for a paused link, and Revoke all (shown from the server's
`live_count`, not from the rows listed). A `409` with
`data_access` refreshes the data list and clears the acknowledgement. The
acknowledgement is of the exact keys shown when the owner ticked it, for this
site: if the list changes after any refresh the tick no longer counts, and Make
link and Resume send the ticked keys, never the ones now listed. The dialog is
for the web view it was opened on and names it (title and host) under its
heading: `web-view-pane.tsx` holds that site, not the thread's active one, which
an agent can change while the dialog is open.

"Opens at" is where the link takes a guest: the path of the page the owner had
open, shown and editable, with any query or fragment left out and a note saying
so. The dialog and link rows identify the machine and local address. A port
link covers the whole service. The port reuse warning repeats for indefinite
links. Create and resume send the original target and app generation. A port
with personal data access offers revocation and points to the verified app.
When other web views of the same
app have links that still work (`other_web_views`), a notice lists them, "Revoke
all" becomes "Revoke all on this web view", and "Revoke every link to this app"
revokes across them (`?scope=app`).

### `share-web-view-state.ts`

The dialog's rules as plain functions: `landingPathOf` and `hasQueryOrFragment`
(a link opens at a path, never a query or fragment), and `acknowledgedKeyIds`
(the tick covers exactly the keys shown when it was ticked, for that site).

### `share-web-view-state.test.ts`

Unit tests for both (`pnpm test`).

### `share-web-view-dialog.test.tsx`

Render tests (`pnpm test:render`): the dialog opened on one web view keeps that
site's name, link, list and port, and sends Make link, Revoke and Revoke all to
it, after the pane's active web view changes; the landing path sent has no
query; and links on another web view of the same app are shown with the
app-wide revoke.

### `web-view-pane.tsx`

Presentation component for the thread Web view right-pane mode.

**Purpose**:
- shows a Share action (`Share2`) for an open site when the service answers its
  share list (`useShareableSite`; a 404 while sharing is off hides it), opening
  `ShareWebViewDialog`
- renders create/load/ready/error states from `useWebView(...)`
- lets users enter a loopback port, optional host/path, and display title for
  an owned proxied site, defaulting the manual host picker to `localhost`
- syncs host/port/path controls from the active proxied site when the active
  site changes, while keeping the Name field as an optional override for the
  next Open action
- keeps the Site/Host/Port/Path/Name/Open controls collapsed by default behind
  a top-header settings icon, preserving the iframe and form state when toggled
- exposes an existing-site picker for the current Bud so multiple threads can
  attach to the same durable proxied site
- renders the private `bud.show`/`proxy.localhost` iframe bootstrap flow and
  shows standalone-open fallback actions when embedded access fails
- includes compact reload, detach, and standalone-open icon controls plus a
  visible in-pane "Open in new tab" action for validating the top-level
  bootstrap path when embedded local HTTP cookies are blocked
- uses the hook-owned reload action as an authoritative Web view/site/transport
  refresh, not just a viewer-grant remint, so stale unavailable proxy transport
  can recover after Bud reconnect
- shows product-visible banners for disabled/expired sites, machine offline or
  unavailable HTTP proxy transport, and WebSocket/HMR unsupported/degraded
  transport while still allowing static HTTP previews when available
- stays presentation-only: proxied-site creation, thread attachment,
  viewer-grant minting, and iframe URL refresh live in
  `web/src/features/threads/use-web-view.ts`

### `thread-terminal-pane.tsx`

Terminal presentation component for the existing-thread workspace.

**Props**:
- terminal UI/runtime state from `useTerminalSession(...)` for the SELECTED terminal
- `terminals`, `selectedSessionId`, `onSelectTerminal`, `onOpenTerminal`,
  `onCloseTerminal`, `openingTerminal`, `closingSessionId`, `terminalNotice`,
  `onDismissTerminalNotice` from `useThreadTerminals(...)` (all optional; without
  them the pane has no strip)
- agent turn status/error state from the route
- `showInterrupt` — fact-gated by the route via `showTerminalInterrupt`
  (`features/threads/terminal-interrupt.ts`)
- callbacks for focus, agent cancel, and terminal interrupt actions

**Purpose**:
- renders the terminal pane wrapper, optional injected web-view pane,
  disconnect overlays ("Machine offline" for `terminalState` `machine_offline`,
  "No machine" for `no_machine` with a line saying the Bud has nowhere to open a
  terminal and, when `onAddMachine` is passed, an "Add a machine" button that
  starts the add-machine flow for this Bud; else "Reconnecting to terminal…"), the lost view (`terminalState === 'lost'`: the terminal body is hidden and a card says "This terminal ended when the machine restarted" or "…its shell is gone", that running programs are gone, with **Restart** (`onRestartTerminal`, a failure such as an offline machine shown in the card) and **Close**; no history of the old shell is shown and the reconnecting overlay is suppressed), truncated-history badge, terminal status bar (incl.
  the contextual Interrupt button next to the command chip, shown only while
  Ctrl+C is meaningful), and terminal options menu (incl. the always-there
  Interrupt escape hatch and the renderer toggle: bytes/xterm ↔ grid beta,
  persisted to localStorage + reload)
- when `terminalRenderer` is `grid`, renders the injected `gridPane` in place
  of the xterm container
- renders `ThreadTerminalTabs` at the left of the status bar (same 32px row, no
  extra chrome), and a dismissible `role="alert"` row under the bar for
  `terminalNotice` (the per-thread terminal limit, a failed open or close)

### `thread-terminal-tabs.tsx`

Switcher for a thread's terminals inside the terminal pane's status bar.

- one `role="tab"` per live terminal showing `terminalDisplayName` (handle and
  label); the default is marked "default" only when there are several, so a
  single-terminal thread shows just `t1`
- selecting a tab calls `onSelect(sessionId)`; the route then renders and
  streams that terminal
- `+` calls `onOpen` (disabled while an open is in flight)
- the selected tab has a close control that opens a confirm dialog (closing
  ends the shell); `onClose(sessionId)` runs only after the confirm
- presentation only: requests, request keys and the limit message live in
  `features/threads/use-thread-terminals.ts`

`thread-terminal-tabs.test.tsx` covers the one-terminal and several-terminal
markup and the select / open / confirm-then-close interactions.

### `thread-terminal-grid-pane.tsx`

`assertGeometry` prop (default true): when false the pane is a geometry
OBSERVER (small viewports) — it never sends resizes or re-asserts, renders
arrival-size frames in a pannable `overflow-auto` container, and keeps the
cursor in view on local activity (grid design doc 2026-08-20 amendment).
Grid-sync renderer (plan/terminal-grid-sync phase 2): draws
`TerminalGridState` as DOM rows of styled run spans — no VT parsing, native
selection/copy. Owns geometry: measures its cell box, calls `onResize`, and
re-asserts the measured size against mismatched frames **until the stream
converges on it once** (the mount-time resize races session creation and
404s; converge-once prevents two differently-sized viewers fighting over the
PTY — last resize wins, and a reconnect re-arms the assertion to cover daemon
respawns at the stale spawn hint). Keyboard/paste capture via
`lib/terminal-input` translation into `onInput`, bottom-pinned scrolling with
scrollback above the live grid, and a `ch`-positioned cursor overlay.
Run spans render as cell-height inline-blocks so app background colors
paint the full cell rect (inline font-boxes left dark gaps between lines
under vim themes); rows are memoized on run-array identity so delta frames
re-render only dirty rows (the reducer preserves row identity for
content-equal rewrites, so full-frame streams leave unchanged DOM — and any
native selection in it — untouched; scrollback rows key on
`scrollbackStart + index` absolute indexes so cap trims never remount
survivors). Click-to-focus is selection-aware: a click that completes a
drag-selection inside the pane focuses the container (which never owns a
text selection) instead of the IME textarea, so the highlight survives and
the platform copy shortcut works; collapsed-selection clicks focus the IME
as before.
Mouse support (§6.8.4): press/release/drag/motion/wheel encoded via
`terminal-mouse.ts` only while the app enabled reporting (Shift bypasses to
native selection; contextmenu suppressed while reporting); wheel falls back
to alternate-scroll arrows in the alt screen and native scrollback scrolling
on the primary screen; cursor-key bytes are rewritten to SS3 under DECCKM.
The cursor renders per DECSCUSR facts (block/underline/beam, blink) with a
blinking-block default for older daemons — but only while the pane owns
keyboard focus; unfocused it draws a hollow non-blinking cell outline
(xterm parity), so a filled/blinking cursor unambiguously means keystrokes
go to the terminal rather than the message composer. Focus is tracked via
focus/blur on the container (child↔child moves filtered by `relatedTarget`). Keyboard focus lives on a hidden
cursor-positioned textarea: IME composition (compositionend), dead keys, and
non-keyboard insertions (emoji picker → input events) commit as ordinary
text; mid-composition keydowns (keyCode 229) are never translated; the
textarea is pointer-transparent and focused programmatically.
Renders the predictive-echo ghost tail (dotted underline, dimmed) after the
authoritative cursor, with the cursor block sitting after the ghost.
Known v1 limitation: wide-glyph cursor positioning assumes CJK glyphs render
at exactly 2ch. Validated by the automated browser E2E
(plan/terminal-grid-sync/browser-validation.md).
- renders typed `terminal.event` status chips in the header: the mode chip
  (`shell`/`tui`/`repl`), a command lifecycle chip (pulsing "running" dot from
  `command_started`, then green `exit 0` / red `exit N` from
  `command_finished`, persisting until the next command), and an "input
  queued" chip while typed input is buffered during a disconnect — no
  heuristic activity inference
- the truncated-history badge only appears on the byte-tail history fallback
  path; the emulator-scrollback snapshot path never sets it
- renders the terminal status/menu bar as a compact 2rem top header above the xterm host for visual testing
- bottom-anchors the injected xterm element inside its measured host so whole-row fit remainder pixels collect above the terminal screen instead of below it
- remains mounted underneath file-viewer and web-view overlays in the
  existing-thread route so the xterm host DOM is not removed during previews
- keeps the injected web-view pane mounted while hidden on the Terminal tab so
  the iframe is not recreated with a consumed one-time bootstrap grant
- keeps terminal menu/open state and terminal-specific JSX out of `/$budId/$threadId`
- stays presentation-only: terminal reconnect policy, xterm lifecycle, and transport remain in `web/src/features/threads/use-terminal-session.ts`

### `workspace-top-bar.tsx`

Header bar with workspace title and view toggle.

**View Modes**:
- `terminal` - Terminal emulator view
- `web` - Proxied web view for an owned loopback site
- `file` - Thread file viewer pane for user-clicked transcript paths

**Components**:
- Thread panel toggle (hamburger menu) — hidden while the thread panel is
  open (`threadsOpen` prop; the panel header hosts the hamburger then)
- Title display (`New Thread` for compose mode, otherwise the current thread title or `Untitled thread`)
- Title aligns with the transcript column's text edge (composer geometry via
  `useComposerColumnAlignment` + the exported row-text padding constant); the
  title's natural left edge is *measured* from the DOM (it depends on the
  responsive padding/gap and whether the hamburger is rendered), never
  hardcoded, and the title only shifts right, never left of its natural spot
- Model-view toggle (rendered when `transcriptMode` /
  `onTranscriptModeChange` are provided): a square icon button styled like
  the view tabs, left of them, with `aria-pressed` — `UnfoldVertical`
  ("Show what the model sees") when in chat mode, `FoldVertical` ("Back to
  chat") when pressed; pressed = `transcriptMode: 'model'`, which shows
  `model-context-view.tsx` in the chat pane. It belongs to the chat column:
  while a viewer is open (the pane's right edge sits well left of the tab
  group, measured with a ResizeObserver on bar/pane/tabs) it is absolutely
  anchored 12px inside the pane's right edge — the same inset as the pinned
  send button — and when chat fills the workspace it renders inline with
  the tabs
- Optional chat-settings icon sits immediately beside the transcript toggle; both remain mounted as one group when switching between inline and split-pane positioning.
- Inactive chat toolbar buttons use the same transparent background and accent hover as thread-list header buttons; selected views retain their accent fill.
- View mode toggle buttons: square icon-only (`size="icon-sm"`, label kept
  as aria-label + title tooltip); the file toggle appears only when an
  active file is available
- Web view is shown only when `webAvailable` indicates an attached thread proxy;
  it stays available during proxy connection errors so users can recover.
- Terminal is always the rightmost view button; Web, Browser and File appear
  to its left so conditional buttons do not shift Terminal's position.
- Exports the shared `ViewMode` and `WorkbenchStatus` unions used by the workbench frame and child controls

## Dependencies

| Import | Purpose |
|--------|---------|
| `@/components/ui/button` | Button component |
| `@/components/theme-provider` | Theme context |
| `@/contexts/bud-status-context` | Real-time bud status |
| `@/components/message-renderers` | Tool/role renderers |
| `@/lib/utils` | `cn()` utility |
| `@/lib/theme-colors` | Color utilities |
| `lucide-react` | Icons |
| `@microlink/react-json-view` | JSON viewer (chat-timeline) |

---

*Referenced by: [../components.spec.md](../components.spec.md)*

## Web progress grace

`ThinkingIndicator` reserves its response row immediately when ordinary work becomes
eligible, revealing the spinner after 500 ms without changing row geometry.
Text/final transitions hide it immediately and cancel the timer; normalized output
activity determines eligibility independently of the visual grace. See [output activity](../../../../design/assistant-output-activity.md).

Spinner reveal now bypasses the startup grace once accepted normalized output
activity has started. Text/wait/final eligibility still wins; without a signal,
the 500 ms fallback reveals progress in the immediately reserved row. See
[working-signal debug note](/debug/web-spinner-working-signal.md).

Assistant draft and commentary rows omit the entire Bud/timestamp header, including
persisted intermediate commentary, without reserving empty header space. Completed
final responses retain their normal header. The spinner likewise has no invisible
header, matching the one-line streaming body reservation.

## Bud-owned Browser pane

`ViewMode` includes `browser`; `WorkspaceShell.browserAvailable` exposes a Globe
Browser tab alongside Web (proxied apps), Terminal and File. Existing split and
narrow peer-pane layout is reused. Browser selection is visit-local, not persisted.
The existing-thread route hosts `features/browser/BrowserViewer` in the right
pane; browser lifecycle/media belongs to that feature, not terminal or chat state.
Hiding Browser unmounts it to release private input/media while terminal and app
preview retain their existing mounted behavior. New-thread creation does not show
Browser until an owned session exists in the resulting conversation.


Pending original browser calls with `wait_kind=return_control` select the inline
handoff renderer and remain visible outside collapsed work. Canonical results
return to normal tool rendering using the same stable client identity.


Pending browser waits render directly as an action row without the tool label, timestamp, copy control or payload toggle. Completed tool receipts retain normal work-group rendering.
The row shows the agent's reason above it while the wait's handoff is the session's
open one (from the browser inventory, via `BrowserWaitActionsContext.handoffs`), with
Cancel on the left and the action on the right (bud-mobile
`plan/chat-card-simplification.md`, Phase 5W).

## Authoritative work duration

`ChatTimeline.turnTimings` passes the thread-owned service timing map into the
memoized projector. Timing updates change the completed label only; grouping,
streaming, disclosure and viewport policy are unchanged. Mounted parity tests
cover merging and retention without requiring transcript rows to change.

Compact canonical tool rows use `tool_payload` directly in the shared resolver,
supplemented by timing metadata. No JSON display-content parse is needed.
`ChatMessage` retains payload/presentation fields through timeline/work groups.

`thread-panel.tsx` exposes loading, error, older and latest controls for bounded
list windows; empty-state copy is withheld until the first snapshot settles.

## Web view listener availability

`web-view-pane.tsx` sorts running sites first, labels unknown sites and collapses stopped sites while retaining the selection. A stopped app offers Retry. The share dialog render tests also cover the selector, selection and explicit retry.

## Web view app identity

`web-view-pane.tsx` hides content while the app is unavailable or needs review. Owners compare the previous address and the exact proposed certificate before enrollment or reopen. Retired addresses list links and approvals to replace. `share-web-view-dialog.tsx` distinguishes certificate checks from plain port risk. `share-web-view-dialog.test.tsx` checks replacement review and iframe suppression.
