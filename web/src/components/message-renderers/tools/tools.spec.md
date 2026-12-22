# tools

Tool-specific content renderers for displaying tool call results in chat.

## Purpose

Provides components for rendering tool-specific UI within chat messages. When the agent calls tools like `terminal.send` and `terminal.observe`, these renderers display the results in a user-friendly format.

## Files

### `browser-handoff.tsx`

Inline `browser_request_handoff` reason and Take control link. Only a strict
first-party `/browser/browser_<ULID>` path is accepted; no arbitrary external
viewer URL or secret input is rendered. Pending handoffs stay visible outside
collapsed work. Normal clicks use the workbench Browser pane context; modifier
clicks or missing context retain the standalone link. Rendering history never
opens a viewer. Completed results use the existing summary/payload behavior.

### `web-retrieval.tsx`

Historical `web_search`/`web_read` result summaries and source links inside the
existing agent work group. Does not fetch pages or render retrieved HTML;
HTTP(S) links open only on user action. Full tool evidence remains in the normal
expandable payload. Results inherit the authenticated thread transcript boundary.

### `index.ts`

Registry mapping tool names to their renderers:

```typescript
export const toolContentRenderers: Record<string, ToolContentRenderer> = {
  'terminal.send': TerminalSendContent,
  'terminal.observe': TerminalObserveContent,
  'terminal.wait': TerminalWaitContent,
  'terminal.open': TerminalManageContent,
  'terminal.close': TerminalManageContent,
  'terminal.list': TerminalManageContent,
  'ask_user_questions': AskUserQuestionsContent,
}
```

**Extension**: Add new tool renderers by creating a component file and registering it here.

### `terminal-run.tsx`

Renders the revised terminal tool contract:

**Props**:
- `payload.text` / `payload.key` (historical rows: `raw_text`, `command`) - Input summary for `terminal.send`, the single terminal input tool
- `payload.kind` - `command` (the text ran as a shell command: rendered by `TerminalRunContent` with exit code / duration / output, `status:"interactive"` for launched programs) or `interaction_ack` (input into a program: delta card)
- `payload.input_dispatched` / `payload.enter_requested` - Explicit send-result gesture metadata for `terminal.send`
- `payload.delta` / `payload.readiness` / `payload.context_after` - Delta-first send-result state for `terminal.send`
- `payload.view` / `payload.lines` - Observation metadata for `terminal.observe`
- `payload.outcome` / `payload.waited_ms` / `payload.exit_code` - Wait result metadata for `terminal.wait`

**Rendering**:
- `terminal.send` (`kind:"command"`): the command card — exit chip / still-running badge / interactive badge, duration, output excerpt, and the launch-proof `delta` screen block for `status:"interactive"` / `input_absorbed` results (historical `terminal.run` rows render the same way)
- `terminal.send` (`kind:"interaction_ack"`): compact delta-first card showing the typed text or key, input dispatch state, and any visible delta excerpt
- `terminal.observe`: dashed observation badge
- `terminal.wait`: dashed badge "Waited <duration>: <outcome label>" (settled / output stopped changing / no activity — program looks idle / command finished (exit N) / back at the prompt / nothing to wait for / still busy / interrupted / ended by a new message) with the mode chip

**Example Outputs**:
```text
Command
ls -la
```
```text
Enter requested
Key: ctrl+c
```

Each of these cards starts with a `TerminalHandleTag`: the terminal the call
ran in (`terminal_handle`), or the handle a pending call asked for.

### `terminal-tag.tsx`

`TerminalHandleTag`: a small `t2` chip for terminal send/observe/wait/run
payloads. Renders nothing unless `TerminalTagContext` is true (the thread has
shown more than one terminal) and the payload names a handle, so
single-terminal transcripts are unchanged. Also used by the compact work-group
rows. Not shown on open/close/list rows, whose summary already names the terminal.

### `terminal-manage.tsx`

`TerminalManageContent` for `terminal.open`, `terminal.close` and
`terminal.list` (`kind: "terminals"`): the service's `summary` (in the
destructive color when `ok` is false, falling back to `error`), then the
`terminals` list after the call — handle, label, "default", "new" for the one
just opened, state and cwd. A call still in flight shows what it asked for
("Opening a terminal (dev server) in /srv/app", "Closing t2").

`terminal-tools.test.tsx` covers the tag (shown only with several terminals,
result handle over requested handle) and the three management renderings.

### `bud-content.tsx`

`BudContentToolContent`, registered for `bud_read`, `bud_apply_patch` and `skill_load` (which shows "Loaded the <name> skill", "(built in)" when it is, and the skill's description),
(payload `kind: "bud_content"`). A settled patch shows "Changed its own
instructions: <the Bud's one-line reason>", the changed paths, and "View this
change", a plain anchor to `/<bud_id>/content?commit=<id>` that navigates in
the app through `ThreadLinksContext.openBudContent` on a plain click. The Bud
id comes from `ThreadLinksContext.budId`; with none there is no link. A
refused patch shows the service's reason; a read says what was read. The patch
text itself stays behind the generic "Show payload".

### `thread-tool-link.tsx`

`ThreadToolLink({ payload })`: "Open thread" for a settled `thread_start`,
`thread_send`, `thread_stop` or single-thread `thread_wait` result; for a wait
on several threads, one link per thread labelled with its title (or
"Thread N") (`threadToolTargets` in `features/threads/started-threads.ts`);
nothing for any other payload. It is not a registered renderer: the two
generic tool renderings (`ChatTimeline` rows and `AgentWorkGroup` item
details) place it under whatever they already show, so these tools keep the
generic rendering. The link is a `ThreadLink`; a target without a `bud_id`
uses a Bud the page knows or asks the page to find the thread. Rendered in
`components/workbench/started-threads.test.tsx`.

### `ask-user-questions.tsx`

Renders completed `ask_user_questions_tool_result_v1` payloads.

**Props**:
- `payload.result` or the payload itself may contain the tool result object

**Rendering**:
- shows the request title/body when present
- displays each question label before its answered or skipped response
- formats boolean, choice, multi-choice, text, and number answers
- falls back to JSON for malformed or non-v1 payloads
- delegates payload parsing and display formatting to `ask-user-questions-format.ts`

### `ask-user-questions-format.ts`

Pure parser/formatter helpers for completed `ask_user_questions` tool rows.

**Responsibilities**:
- accept direct or nested `{ result }` `ask_user_questions_tool_result_v1` payloads
- format answered and skipped rows for every v1 answer kind; place answers show the service's `display_answer` ("Saved Home at … with a 50 m radius"), with a pin-and-radius fallback
- return `null` for malformed or non-v1 payloads so the renderer can fall back to JSON

### `ask-user-questions-format.test.ts`

Node-runner coverage for completed question-result formatting.

**Coverage**:
- direct and nested result payload parsing
- answered and skipped row formatting
- malformed payload fallback behavior

### `automation-proposal.tsx`

Renders pending `automations_request_activation` as the shared immutable review
inside the timeline, keyed by authenticated owner and validated proposal ID.
Completed canonical rows show their result summary and exact-review link without
automatically fetching historical proposals. Invalid identities never fetch.

The registry also maps `automations_request_existing_contacts` to this component.
Validated `bp_` IDs open the separate existing-contact review; terminal decisions
link to that exact review in Automations. No-work/error results without a proposal
display their summary without fetching or offering approval.

### `app-permission.tsx`

Registered for `data_request_api_key`. Validates the public request identity,
uses the owner-keyed shared inline Allow/Deny card for pending reviews and renders
a compact canonical receipt with an exact-request link after resolution.
Missing/invalid identities never trigger a fetch. No credential fields are read.

## Types

From `../types.ts`:

```typescript
export type ToolContentRendererProps = {
  payload: Record<string, unknown>
}

export type ToolContentRenderer = ComponentType<ToolContentRendererProps>
```

## Dependencies

| Import | Purpose |
|--------|---------|
| `../types` | Prop type definitions |

## Future Tools

<!-- SPEC:TODO -->
Potential tool renderers to add:
- File operations (read, write, edit)

---

*Referenced by: [../message-renderers.spec.md](../message-renderers.spec.md)*

## Pending browser actions

Help requests offer Take control (opens the viewer for explicit takeover) and
Cancel; they never own the browser by themselves. Return appears only for an
actual return_control wait with a matching mounted controller. Historical results
remain inert. Normal chat can redirect the task without a human completion receipt.
`browser-handoff.test.tsx` covers action eligibility, targeted stop and inert history.

## Personal data review

`source-request.tsx` displays the server's Bud, limits, active shares and machine
choices. Allow submits the reviewed selection. A separate phone report or answer
cannot authorize a machine. `source-request.test.tsx` checks that clearing the
selection disables approval.

`source-request.tsx` explains that a Location approval grants read access
and resets any separate place-saving permission.

The source card selects the requesting machine and preserves existing
approved selections. Both permission cards retain their historical event
names for terminal CLI waits.
