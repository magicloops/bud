# Browser observations, context reduction, and truncation

## Scope

This note describes how browser observations become model-visible context, and where information is reduced along the way. It covers the installed Browser plugin version `26.820.60940` and the Codex output-handling implementation inspected in September 2026.

The plugin is installed outside this repository. Its implementation was inspected in `~/.codex/plugins/cache/openai-bundled/browser/26.820.60940/`. Findings about that bundle are version-specific, rather than guarantees for every browser integration. No `puppeteer` reference was found in its service bundle; this note does not establish the behavior of a separately distributed Puppeteer plugin.

## Summary

The Browser plugin reduces new observations before returning them. Codex can then truncate the returned output and, later, compact the conversation. These are separate mechanisms:

| Mechanism | What it changes | What it does not establish |
|---|---|---|
| Accessibility diffing | Can emit changed elements instead of repeating a full tree | Does not remove earlier observations from conversation history |
| DOM snapshot cleaning | Removes some annotations and structural noise | Does not semantically summarize the article |
| Visible-DOM filtering and limits | Restricts collection by visibility, interaction criteria, characters, and elements | Its limits do not apply to every browser API |
| Tool-output truncation | Removes text exceeding the output budget | Does not choose the most relevant passages |
| Conversation compaction | Replaces detailed history with a compacted representation | Does not guarantee exact old snapshots remain available |

```mermaid
flowchart TD
    A[Live browser page] --> B{Observation API}
    B --> C[Accessibility state: full or diff]
    B --> D[DOM snapshot: full cleaned representation]
    B --> E[Visible DOM: filtered and bounded]
    B --> F[Screenshot: image]
    C --> G[Node REPL result]
    D --> G
    E --> G
    F --> G
    G --> H[Outer code-mode output, if used]
    H --> I[Output budget and truncation]
    G --> J[Direct MCP output policy, if used]
    J --> I
    I --> K[Conversation history and further history limits]
    K --> L[Next model request]
    K --> M[Later conversation compaction]
```

## 1. Browser-side reduction

### Accessibility observations: full state or changes

```js
await tab.ax.write();
```

The plugin's accessibility documentation says that, when appropriate, this returns a diff from the previous accessibility tree: removed, added, or changed elements. The service passes the previous accessibility revision to `buildRevision` with mode `"auto"`.

To request a full tree:

```js
await tab.ax.write("state", { disableDiffing: true });
```

This selects mode `"full"`. The exact heuristic for choosing a diff in automatic mode is not established by this inspection. A navigation should not be assumed to produce either a small diff or a full tree in every case.

`tab.ax.write()` automatically emits the observation into the tool result. `tab.ax.get()` retrieves state for JavaScript manipulation without automatically emitting it. The accessibility text includes the tab title and URL. Element indices should be taken from the latest observation.

Diffing reduces repeated output. It does not rewrite the previous tool result or remove it from the model's conversation.

### Playwright DOM snapshots: full, but cleaned

```js
nodeRepl.write(await tab.playwright.domSnapshot());
```

The service calls `incrementalAriaSnapshot(..., { mode: "ai" })`, but explicitly selects the result's `full` field. The name of that underlying function does **not** mean this public API returns only a diff.

Before returning the snapshot, the service:

- Strips `[ref=...]` and `[cursor=...]` annotations.
- Flattens unnamed `generic`, `listitem`, and `group` wrappers, preserving their children.
- Removes unnamed image nodes matched by its cleanup rule.
- Expands eligible iframe content when available, subject to traversal constraints.

The result is a full cleaned accessibility-oriented DOM representation. “Full” here does not mean raw HTML, every DOM node, every offscreen resource, or all text on the underlying website.

### Visible DOM: a separate bounded observation

```js
nodeRepl.write(await tab.dom_cua.get_visible_dom());
```

This path uses viewport and interaction-oriented filtering. The inspected service defines collection budgets of **20,000 characters** and **200 elements**, shared across collection work. It also has frame traversal and timing constraints.

These are collection limits for this API, not a universal snapshot token limit. They must not be applied to `tab.playwright.domSnapshot()` or assumed to count model tokens.

### Screenshots

```js
await nodeRepl.emitImage(await tab.screenshot({ fullPage: false }));
```

A screenshot returns an image observation. It does not provide a continuous visual feed. The agent must request another observation after an action to see its effect. The accessibility API also supports screenshot-only or combined state/image observations where available.

## 2. Codex output truncation

Browser-side reduction happens before Codex's generic output handling.

For code-mode calls, nested MCP results remain available to the outer script. The outer script must forward the desired text or images to make them model-visible. Code-mode output defaults to **10,000 approximate tokens**, adjustable through `max_output_tokens`.

For direct MCP calls, the handler selects a tool-specific output token limit when provided, otherwise the model's truncation policy. The response layer applies a 1.2× allowance. History recording also enforces a budget, so a generous outer budget alone does not guarantee that all emitted text reaches the model.

Text truncation estimates one token per four UTF-8 bytes. It preserves approximately equal amounts from the beginning and end, cutting the middle on UTF-8 boundaries. It does not preserve DOM node or paragraph boundaries.

```text
[retained beginning]
…10000 tokens truncated…
[retained end]
```

For text-only code-mode output, text blocks are combined before middle truncation; the formatted result includes a warning, estimated original token count, and line count. For mixed-content output, text blocks consume the budget in order, and later blocks can be omitted after the budget is exhausted.

Image items are preserved by this text-budget function without consuming its text allowance. They still incur model context costs and remain subject to other image and context handling.

## 3. Example: Hacker News and three stories

The following is synthetic, not a live capture. Assume each observation uses a separate outer call with a 10,000-token budget, no tighter upstream/history limit, and no intervening compaction. Browser setup and documentation have already been read.

Snapshot sizes below are **after browser-side snapshot construction and cleaning**, but before outer-output truncation. KB means 1,000 bytes; headers and truncation markers are excluded.

| Step | Observation | Returned snapshot | Retained source text | Missing source text |
|---|---|---:|---|---:|
| 1 | Open Hacker News | 6 KB | All 6 KB | None |
| 2 | Click Story A | 24 KB | All 24 KB | None |
| 3 | Go back and inspect the listing | 6 KB | All 6 KB | None |
| 4 | Click Story B | 80 KB | First ~20 KB and last ~20 KB | Middle ~40 KB |
| 5 | Go back and inspect the listing | 6 KB | All 6 KB | None |
| 6 | Click Story C | 120 KB | First ~20 KB and last ~20 KB | Middle ~80 KB |
| 7 | Summarize | No new observation | Uses the retained outputs | Omitted passages are still unavailable |

With `domSnapshot()`, each listing observation is a full cleaned snapshot; it is not automatically a diff against the previous listing. With `tab.ax.write()`, an observation may instead be an accessibility diff, so the table's assumed sizes would change.

At summarization time, the six observations contribute roughly 30,500 estimated tokens of source text, plus tool arguments, headers, setup documentation, and other conversation content. The per-output budget is not a total browsing-session budget.

The model has the entire *returned snapshot* for Story A and partial snapshots for B and C. It cannot assume it read the omitted methodology, results, or qualifications in those articles. It should retrieve relevant missing passages or limit its claims to the observed material.

Batching all three article snapshots into one text-only outer result makes them share one budget. The retained beginning can come from Story A and the retained end from Story C, potentially omitting Story B entirely.

## 4. Persistence and recovery

Browser state, the JavaScript heap, and model context are separate:

- Navigating to another page changes the browser, but does not erase previous tool outputs from conversation history.
- Saving a snapshot in a JavaScript variable does not automatically expose it to the model.
- Truncating an emitted result does not modify the saved variable. If the runtime retained the full snapshot, a later call can emit a smaller relevant section.
- Increasing an outer budget cannot recover content already omitted during browser-side collection or by an upstream runtime.
- A follow-up observation adds another history item; it does not retroactively fill the earlier truncation gap.
- Later compaction can replace detailed observations with a summary. Diff-only observations may then lack a model-visible baseline; a fresh full observation can supply one when needed.

Neither the inspected snapshot cleanup nor accessibility diffing demonstrates automatic deletion of old browser results from the LLM context. Codex's history and compaction mechanisms are responsible for that separate lifecycle.

## Sources and verification boundaries

### Installed plugin sources

These files live outside the repository and may not exist on another machine:

- `~/.codex/plugins/cache/openai-bundled/browser/26.820.60940/docs/accessibility.md`: documented diff behavior, `disableDiffing`, and automatic emission by `ax.write()`.
- `~/.codex/plugins/cache/openai-bundled/browser/26.820.60940/scripts/browser-service.mjs`: bundled service implementation. Search for `playwright_dom_snapshot`, `incrementalAriaSnapshot`, `buildRevision`, `disableDiffing`, and `dom_cua_get_visible_dom`. In this version, the visible-DOM budget constants are `Xa=2e4` and `Ja=200`.
- `~/.codex/plugins/cache/openai-bundled/browser/26.820.60940/scripts/browser-client.mjs`: client API and trusted Node REPL browser-service bridge.

The service is bundled/minified. Symbol names and implementation details can change between versions. The exact automatic accessibility diff selection algorithm and all upstream runtime limits were not established here.

### Repository sources

- [MCP handler](codex-rs/core/src/tools/handlers/mcp.rs): output policy selection.
- [Tool output types](codex-rs/core/src/tools/context.rs): direct MCP response truncation and raw nested code-mode results.
- [Code-mode output handling](codex-rs/core/src/tools/code_mode/mod.rs): text-only versus mixed-content truncation.
- [Default output budget](codex-rs/core/src/unified_exec/mod.rs): `DEFAULT_MAX_OUTPUT_TOKENS` and `resolve_max_tokens`.
- [Output truncation](codex-rs/utils/output-truncation/src/lib.rs): warnings, text budgets, and media handling.
- [String truncation](codex-rs/utils/string/src/truncate.rs): prefix/suffix preservation and token estimation.
- [Conversation history](codex-rs/core/src/context_manager/history.rs): output recording, additional truncation, and prompt preparation.
- [Compaction](codex-rs/core/src/compact.rs): replacement history construction.

This note is based on source inspection. No live browsing session or browser behavior test was performed to produce the illustrative transcript.
