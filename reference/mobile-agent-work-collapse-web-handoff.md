# Mobile Agent-Work Collapse: Web Handoff

Date: 2026-08-29  
Audience: web chat UI, mobile chat UI, and backend/runtime teams  
Mobile implementation reviewed at: `cd8dd7f`

## Purpose

This document describes how the iOS client turns streamed reasoning, tool activity, and intermediate assistant messages into the live transcript and the completed `Worked for …` disclosure.

The goal is not to require identical native and web components. It is to keep both clients aligned on:

- which messages belong to agent work;
- when live work may collapse;
- how row identity survives streaming and canonical reconciliation;
- what `Worked for …` measures;
- which behaviors remain outside the work disclosure; and
- which rules should become shared fixtures or a shared presentation contract instead of being rediscovered independently.

## Executive Summary

Mobile uses a three-stage pipeline:

```text
SSE and canonical messages
  -> stable raw ChatTurn records
  -> presentation-only agent-work projection
  -> live inline rows or completed disclosures
```

The central decisions are:

1. Raw messages remain canonical. Mobile never deletes or rewrites reasoning/tool messages merely because they are visually grouped.
2. `Worked for …` is client-owned presentation, not a synthetic backend message.
3. While work or the final answer is streaming, reasoning and tool rows stay inline in chronological order. There is no top-level `Working…` disclosure.
4. The work collapses only after the final assistant answer completes, or the run conclusively ends without one.
5. Stable row identity comes from source message IDs and overlap matching, never array indexes.
6. Expansion state is ephemeral UI state keyed by those stable IDs; it is not persisted to the thread.
7. Duration is calculated from the messages inside the work disclosure and excludes the final answer.

Web should reproduce these semantics even if its component structure differs.

## Terminology

### Raw turn

A canonical client model for one persisted or in-progress message. Relevant fields include:

- stable client/canonical identity;
- `role`;
- text and structured blocks;
- `state` (`draft`, `sent`, `streaming`, `completed`, or `failed`);
- `createdAt`;
- assistant `segmentKind`; and
- optional duration metadata.

On iOS this is `ChatTurn` in `BudApp/Chat/Models/ChatModels.swift`.

### Agent work

The non-final activity produced in response to a user turn:

- `role == reasoning`;
- `role == tool`; and
- `role == assistant` with `segment_kind == intermediate`.

### Final assistant message

An assistant message whose `segment_kind` is not `intermediate`. It remains a normal top-level transcript row and is never moved inside `Worked for …`.

### Work section

A chronological section inside one agent-work group. Intermediate assistant text acts as a visible boundary between reasoning/tool activity groups.

## Canonical Input Contract

### Stream events reduced by mobile

The current reducer handles these relevant event families:

- `agent.reasoning_start`
- `agent.reasoning_delta`
- `agent.reasoning_done`
- `agent.tool_call`
- `agent.tool_result`
- `agent.message_start`
- `agent.message_delta`
- `agent.message_done`
- `agent.message`
- terminal/final lifecycle events used to reconcile whether the agent run is still active

See `BudApp/Chat/Backend/AgentStreamReducer.swift`.

Each stream event updates or completes a raw turn. The projector does not consume SSE frames directly.

### Identity during streaming

Reasoning, tool, and assistant deltas must update the same logical raw turn rather than append a new transcript item per delta.

Mobile prefers stable client/call identifiers while a message is live, then reconciles with the canonical persisted message. Examples:

- reasoning uses `client_id`, or a derived `turn_id + index` identity when needed;
- tools use `client_id`, a remembered `turn_id + call_id`, `call_id`, event ID, or message ID;
- assistant deltas require the assistant `client_id` and append to that draft turn.

When a canonical completion has a different database ID, mobile replaces the temporary row but preserves its accumulated text when the canonical payload is incomplete. Web needs an equivalent reconciliation layer. Rendering directly from event IDs will produce duplicates and broken disclosure state.

### Assistant classification

Mobile currently defines:

```text
final assistant        = role assistant AND segment_kind != intermediate
intermediate assistant = role assistant AND segment_kind == intermediate
```

The absence of `segment_kind` therefore means final assistant for compatibility. Changing this default is a wire-contract change and must be coordinated across clients.

### Duration metadata

The shared message metadata understood by mobile is:

```json
{
  "turn_id": "01TURN...",
  "started_at": "2026-06-09T20:00:10.000Z",
  "finished_at": "2026-06-09T20:00:14.250Z",
  "duration_ms": 4250,
  "duration_source": "service_wall_clock"
}
```

Fields may be absent. Unknown duration sources are preserved but are not treated as authoritative for the group label.

## Projection Rules

Mobile projects raw turns through `ChatTranscriptRowProjector` in `BudApp/Chat/State/ChatTranscriptRowProjector.swift`.

### Group membership

Contiguous agent-work turns accumulate into one `agentWorkGroup` presentation row.

These remain top-level and terminate or flush the current group:

- user messages;
- final assistant messages;
- system messages;
- pending/completed user-question rows; and
- context-compaction notices.

An intermediate assistant message does not end the work group. It flushes the current reasoning/tool segment into a nested activity group, is recorded as an intermediate-text section, and allows later activity to continue in the same top-level work group.

### Presentation model

The iOS model is conceptually:

```text
AgentWorkGroup
  id
  sourceTurnIDs[]
  sections[]
    intermediateAssistant(text item)
    activityGroup(items[])
  liveActivityItems[]
  mode
  metrics
```

Reasoning and tool items share one ordered activity-item union. This prevents tool-only assumptions from leaking into general agent-work behavior.

### Stable projected identity

The default IDs are derived from the first source turn:

- top level: `agent-work:<first-source-turn-id>`
- nested activity: `agent-activity:<first-activity-source-turn-id>`

On every reprojection, mobile compares the new source-turn sets with the previous projected rows and reuses the previous ID with the greatest non-zero overlap.

This matters when:

- older history is prepended before an existing group;
- a streaming draft is reconciled with a canonical message;
- an activity segment grows as new events arrive; or
- the final assistant changes the group from live to summary mode.

Web should use the same principle. DOM position, array index, the current last item, or a generated ID on every render are not stable enough for disclosure state or scroll anchoring.

## Lifecycle State Machine

Mobile exposes three work-group modes:

| Mode | Meaning | Visible treatment |
| --- | --- | --- |
| `active` | Reasoning, tools, or intermediate output are still being produced | Inline intermediate text and direct collapsed reasoning/tool headers; no top-level disclosure |
| `finalAssistantStreaming` | The final assistant row exists but is still streaming | Same inline work treatment, with the streaming final assistant row after it |
| `summary` | The final answer completed, or the run conclusively ended without one | One collapsed `Worked for …`/`Worked` disclosure before the final answer |

### Why `finalAssistantStreaming` is separate

Collapsing as soon as the first final-answer token arrives caused visible transcript reflow while another large row was still growing. Mobile intentionally keeps prior work inline until the final answer is complete.

This is a product and viewport-stability rule, not a SwiftUI implementation detail.

### Avoiding between-tool flicker

The active state is not derived only from whether the latest individual tool currently says `running`.

Mobile keeps client-side active-work display state for the logical run. A tool result can complete before the next tool call arrives; that brief gap must not switch the group to `summary` and then reopen it. The group remains active until a true boundary is observed:

- a completed final assistant message;
- a user/system/new incompatible boundary;
- a terminal/final event proving the run ended without final output; or
- canonical/agent-state recovery proving there is no active work.

Web should not collapse merely because all currently known tool items are momentarily complete.

## Live Rendering Behavior

While mode is `active` or `finalAssistantStreaming`:

- do not render a top-level `Working…` or `Worked…` disclosure;
- render every reasoning/tool activity item directly in chronological order;
- render intermediate assistant Markdown inline between activity segments;
- render each reasoning/tool item as a compact collapsed header;
- do not show per-item chevrons or allow expansion while that work group is live;
- keep completed siblings visible when a newer activity item begins; and
- keep the same group/row identity throughout the transition.

The live item headers still update their status and summary:

- reasoning title: first non-empty line with simple Markdown decoration stripped;
- reasoning visual style: secondary/gray and italic;
- tool title/summary: tool-specific presentation mapping;
- status: queued, running, waiting, elapsed duration, success duration, failed, canceled, or interrupted as applicable.

This approach trades access to full live detail for a substantially steadier transcript. Users can inspect full reasoning/tool detail after the run reaches summary mode.

## Completed `Worked for …` Behavior

When mode becomes `summary`:

1. The top-level agent-work row defaults to collapsed.
2. Its primary label is `Worked for <duration>` when a trustworthy duration exists, otherwise `Worked`.
3. Failure and cancellation remain visible as badges on the collapsed row.
4. Expanding it reveals sections in chronological order.
5. Reasoning/tool activity is initially represented by nested count summaries such as `2 tool calls and 1 reasoning step`.
6. Expanding a nested activity group reveals compact reasoning and tool rows.
7. Individual completed reasoning/tool rows can then be expanded for full detail.

This is intentionally a two-level completed disclosure:

```text
Worked for 1m 28s
  Intermediate assistant update
  2 tool calls and 1 reasoning step
    reasoning item
    tool item
  Intermediate assistant update
  1 tool call
```

The final assistant answer remains outside and immediately after this group.

## Expansion-State Ownership

Mobile stores expansion state in the conversation view, not in canonical message models:

- top-level work overrides: map from work-row ID to Boolean;
- expanded nested activity groups: set of activity-group IDs;
- expanded tools: set of tool item IDs;
- expanded reasoning: set of reasoning item IDs.

Defaults:

- live modes have no top-level disclosure to expand;
- completed summary mode defaults collapsed;
- nested and individual detail rows default collapsed.

State is:

- preserved while the current view remains alive and IDs remain present;
- pruned when a projected item disappears; and
- cleared when switching conversations.

It is deliberately not persisted to the backend or thread history. Web may choose session persistence, but it should remain presentation state and must not alter canonical messages.

## Duration Semantics

`Worked for …` measures the content hidden inside the work disclosure:

- include reasoning messages;
- include tool messages;
- include intermediate assistant messages;
- exclude the final assistant answer.

Mobile's priority order is:

1. Backend `service_wall_clock` metadata from included work messages.
2. For those intervals, calculate their union so overlapping tool/reasoning intervals are counted once.
3. Add eligible standalone service durations only when no usable interval exists for that message.
4. For legacy pure-tool groups only, sum complete tool durations as a compatibility fallback.
5. During the current session, use locally observed elapsed time as a non-authoritative fallback.
6. Otherwise show `Worked`, not invented precision.

`hasAuthoritativeTotalDuration` affects styling but does not change grouping.

Web should share this calculation or consume a future backend-owned group duration. It should not calculate first-message-to-final-message wall time independently, because that includes different content and can count pauses or final-answer streaming.

## Side-Effect Boundaries

Agent-work grouping is visual. It must not broaden message semantics.

Mobile preserves these boundaries:

- Read receipts advance only from persisted final assistant messages.
- Thread preview and notification text do not use reasoning or intermediate assistant text as the final response.
- Final assistant Markdown retains file links, web-proxy actions, text selection, and final-answer semantics.
- Reasoning and intermediate assistant Markdown disable file-reference and web-proxy actions.
- Terminal behavior remains tool-specific.
- Successful web tools remain discoverable through tool items, not through arbitrary work text.
- Pending and completed user-question affordances remain standalone rows.
- Context compaction remains a standalone system notice.

Web should audit every side effect that currently scans raw transcript rows. Once items are visually nested, those policies must continue to operate on semantic raw turns or explicit projected tool items rather than on DOM ancestry.

## Streaming and Rendering Performance

Mobile made several choices specifically to avoid stream-time layout churn:

### Defer structural collapse

The live-to-summary rewrite happens once, after final completion. Do not repeatedly fold completed items into summaries while the same run is active.

### Separate canonical and presentation state

Streaming deltas update raw turns. Projection is deterministic from raw turns plus a small active-run display state. UI expansion never feeds back into the stream reducer.

### Track visible structure, not only row count

Mobile's render store publishes a structure token containing:

- top-level row IDs and lifecycles;
- direct visible activity item IDs while live; and
- nested activity-group IDs in summary mode.

Viewport bottom-follow reacts to visible structural changes. Hidden nested-detail mutations should not be treated like new visible rows.

### Avoid hidden-detail invalidation

Collapsed row equality ignores tool-detail payload changes that are not visible. Expanded rows include the relevant detail token. On web, memoize or select state at the same boundary so large tool results do not rerender the entire transcript while collapsed.

### Keep final assistant streaming independent

Mobile gives the final assistant Markdown row its own live store/render path so token deltas do not force every transcript row to rebuild. Web should likewise isolate the hot streaming text surface from work-disclosure state.

## Trade-offs

### Advantages

- A completed conversation is compact and final-answer focused.
- Live activity remains understandable without a constantly opening and closing disclosure.
- Raw data stays lossless and available for alternate presentations.
- Stable IDs preserve scroll and local expansion state.
- Deferring collapse reduces transcript reflow during the most active rendering period.
- Side-effect policies remain role-based rather than layout-based.

### Costs

- There are two models to maintain: canonical turns and projected transcript rows.
- The active-run lifecycle needs more information than individual tool statuses.
- The final transition can still be a substantial height reduction and needs deliberate scroll anchoring.
- Full live reasoning/tool detail is unavailable until completion in the current mobile treatment.
- Client-side overlap matching is more complex than using array indexes.
- Reliable historical duration depends on consistent backend metadata.

### Known limitations

- Expansion state does not survive leaving the conversation.
- Legacy mixed work without service timing renders `Worked` without a duration.
- The projector still infers groups from chronological message boundaries; an explicit backend agent-run ID would be more robust.
- Intermediate assistant and reasoning Markdown use narrower action semantics than final assistant Markdown.
- Failure/cancellation semantics are aggregated from child items; a future explicit run status would be cleaner.

## Recommended Shared Contract

To prevent mobile and web from drifting, the long-term shared surface should be a small, platform-neutral projection contract rather than shared UI code.

Recommended inputs:

```text
ordered canonical messages
active run/group identifier or lifecycle state
optional authoritative timing metadata
previous projected IDs for identity reuse
```

Recommended output:

```text
TranscriptRow[]
  ordinary message
  agentWorkGroup
    stable id
    source message ids
    mode
    ordered sections/items
    metrics/status
```

Near-term options, in preference order:

1. Share language-neutral JSON fixtures covering input messages and expected projected shape.
2. Extract a written projector/state-machine contract with versioned conformance tests in both repositories.
3. If backend eventually exposes an explicit agent-run ID and lifecycle, use it as grouping input while retaining client-owned presentation.
4. Do not have the backend emit a synthetic `Worked for …` transcript message; that would couple copy, grouping, and UI state to one client treatment.

## Minimum Web Conformance Scenarios

Web should add fixtures/tests for at least these sequences:

1. `user -> reasoning streaming -> reasoning complete -> final assistant streaming -> final assistant complete`.
2. `user -> tool running -> tool success -> brief event gap -> next tool running` without a summary flicker.
3. Reasoning and tools separated by multiple intermediate assistant messages.
4. Final assistant streaming keeps all prior work inline.
5. Final assistant completion performs exactly one live-to-summary transition.
6. A run ending without final assistant text still reaches summary mode.
7. Failure and cancellation remain visible when collapsed.
8. Reloaded canonical history produces the same grouping as the completed live sequence.
9. Temporary-to-canonical ID reconciliation does not duplicate an item or lose disclosure identity.
10. Older-history prepend preserves the existing work-row ID and expansion state.
11. Overlapping `service_wall_clock` intervals are counted once and final-answer duration is excluded.
12. A collapsed row does not rerender on hidden large tool-result changes.
13. User scroll position is preserved when the live group performs its final collapse.
14. Reasoning/intermediate text does not gain final-assistant link, read-receipt, preview, or notification behavior.

## Files to Consult

Core domain and projection:

- `BudApp/Chat/Models/ChatModels.swift`
- `BudApp/Chat/Backend/AgentStreamReducer.swift`
- `BudApp/Chat/State/ChatStore.swift`
- `BudApp/Chat/State/ChatTranscriptRowProjector.swift`

Rendering and viewport integration:

- `BudApp/Chat/UI/ChatConversationView.swift`
- `BudApp/Chat/UI/ChatTranscriptRowView.swift`
- `BudApp/Chat/UI/AssistantMarkdownView.swift`
- `BudApp/Chat/ThreadRuntime/ThreadRenderStore.swift`

Focused tests:

- `BudTests/AgentStreamReducerTests.swift`
- `BudTests/ChatTranscriptRowProjectorTests.swift`
- `BudTests/ChatStoreTests.swift`
- `BudTests/ChatTranscriptRowViewTests.swift`
- `BudTests/ThreadRenderStoreTests.swift`

Design history and rationale:

- `design/ios-agent-work-collapse.md`
- `design/ios-reasoning-messages.md`
- `plan/agent-work-collapse-ui/implementation-spec.md`
- `plan/agent-work-collapse-ui/phase-8-agent-message-duration-metadata.md`
- `plan/agent-work-collapse-ui/phase-11-stream-expanded-agent-work.md`

## Questions for the Web Team

Before implementation, confirm:

1. Does web already maintain canonical per-message identity across SSE draft and persisted completion?
2. What explicit signal does web use to keep an agent run active during gaps between tool events?
3. Can web anchor scroll across the one-time live-to-summary height reduction?
4. Can hidden tool detail updates be isolated from the transcript root render?
5. Where should shared JSON conformance fixtures live so both clients can run them?
6. Is any current web side effect based on rendered row position rather than raw role/message semantics?

Answers to those questions are the main remaining inputs needed to turn this handoff into a web implementation plan.
