# What the LLM sees during a browser session

## Scenario and assumptions

The user asks: “Open Hacker News, read three stories, and summarize what you find.”

This is an illustrative session, not a live Hacker News capture. Story titles, snapshot sizes, and excerpt text below are synthetic. The implementation references describe this checkout of Codex.

Assume:

- The browser runtime has already been initialized and its API documentation read. That earlier documentation is also model-visible context; it is excluded from the accounting below.
- Each observation is returned through a separate code-mode `exec` call, with `max_output_tokens: 10000`.
- The outer call forwards the browser tool's text content to the model as text, rather than serializing the entire MCP envelope into JSON.
- No upstream browser/runtime limit or tighter history limit applies, and no conversation compaction occurs during this example.
- The snapshots contain accessible article text. Actual sites can expose less text, require sign-in, or render content that needs another observation method.

There is no universal browser snapshot limit of 10,000 tokens. That is the default outer code-mode output budget used in this example. Direct MCP calls use a separately selected policy.

## The boundary that matters

```text
Live browser page
  -> browser API produces a DOM snapshot string
  -> Node REPL explicitly emits the string
  -> outer exec forwards it
  -> tool-output truncation
  -> history recording (can impose a further limit)
  -> model's next inference request
```

The LLM sees the returned text, not the live DOM or JavaScript heap. `domSnapshot()` produces a structured text representation, not a screenshot or a raw HTML download. The excerpts below illustrate its meaning, not a guaranteed exact serialization.

The inner JavaScript for an observation looks like:

```js
const tab = await browser.tabs.new();
await tab.goto("https://news.ycombinator.com/");
let snapshot = await tab.playwright.domSnapshot();
nodeRepl.write(snapshot);
```

The model reads that output before choosing a link. A later call uses a title actually observed on the page:

```js
await tab.playwright.getByRole("link", {
  name: "Story A: A smaller search index",
  exact: true,
}).click();
snapshot = await tab.playwright.domSnapshot();
nodeRepl.write(snapshot);
```

The click itself does not provide an automatic visual feed. The explicit snapshot supplies the model's observation of the destination.

## A complete browsing sequence

Sizes use decimal KB and exclude tool headers and markers. The implementation estimates one token per four UTF-8 bytes; it does not tokenize with the model's tokenizer.

| Observation | Agent action | Snapshot before outer truncation | What reaches the LLM | Omitted |
|---|---|---:|---|---:|
| 1 | Open Hacker News; inspect it | 6 KB (~1,500 tokens) | Entire snapshot, including the three story titles | Nothing |
| 2 | Click Story A; inspect it | 24 KB (~6,000 tokens) | Entire snapshot | Nothing |
| 3 | Go back; inspect Hacker News again | 6 KB (~1,500 tokens) | Entire new snapshot | Nothing |
| 4 | Click Story B; inspect it | 80 KB (~20,000 tokens) | Roughly first 20 KB + marker + last 20 KB | Middle 40 KB (~10,000 tokens) |
| 5 | Go back; inspect Hacker News again | 6 KB (~1,500 tokens) | Entire new snapshot | Nothing |
| 6 | Click Story C; inspect it | 120 KB (~30,000 tokens) | Roughly first 20 KB + marker + last 20 KB | Middle 80 KB (~20,000 tokens) |
| 7 | Summarize the stories | No new browser observation | Model uses the retained outputs above | Missing passages remain unavailable |

This sequence observes Hacker News again after each `tab.back()`. Each return is a new tool output; it does not overwrite the prior Hacker News snapshot. A refreshed listing can change, so the agent uses the newly observed names when choosing the next link.

## Concrete examples of model-visible output

### Hacker News: fits in the budget

```text
- link "Hacker News"
- link "Story A: A smaller search index"
- link "Story B: Measuring database latency"
- link "Story C: Lessons from a service outage"
... remaining snapshot content ...
```

Here the ellipsis is an editorial abbreviation in this document. The actual output in this example is untruncated.

### Story B: exceeds the budget

For a text-only code-mode output, the model gets a warning and a middle-truncation marker. Schematically:

```text
Script completed
Wall time ... seconds
Output:
Warning: truncated output (original token count: 20000)
Total output lines: <actual line count>

[first ~20 KB: page navigation, title, introduction, early article text]
…10000 tokens truncated…
[last ~20 KB: late article text, references, comments, footer]
```

The omitted middle might contain the benchmark methodology, the central result, or an important qualification. The truncator does not know which text matters. It cuts on UTF-8 boundaries, not article sections or DOM element boundaries. The preserved suffix might be mostly comments or navigation.

The warning, markers, and headers add overhead; the numbers in the table are approximate retained source text, not an exact final request-token count. A later history limit can trim the output further.

## What remains in context when the model summarizes?

Conceptually, the model has:

```text
User request
Earlier browser setup/documentation
Call 1 + full Hacker News snapshot
Call 2 + full Story A snapshot
Call 3 + full Hacker News snapshot
Call 4 + truncated Story B snapshot
Call 5 + full Hacker News snapshot
Call 6 + truncated Story C snapshot
```

The six page observations contribute roughly 30,500 estimated tokens of retained source text, plus call arguments, headers, warnings, and other conversation content. The 10,000-token budget is per returned outer output, not a budget for the whole session.

The model can summarize Story A from the complete returned snapshot. For B and C, it has only the retained beginning and end. It must not treat the omitted middle as read. A sound session retrieves the missing relevant passages before making claims that depend on them, or clearly limits its summary to the material observed.

## Recovering missing text

In the example, `snapshot` holds the latest snapshot string in the persistent JavaScript runtime. Outer-output truncation does not modify that variable. If the runtime retained the full string, the agent can emit a smaller section in a later call, using string offsets appropriate to that saved snapshot. It should not equate JavaScript character indices with UTF-8 byte offsets.

Other options include requesting a narrower supported page observation or increasing the outer output budget. A higher outer budget cannot recover text already removed upstream. Merely navigating to another page does not recover the missing text either.

Each follow-up excerpt adds another tool output to history. It does not retroactively fill the gap in the earlier output. After context compaction, the model may have a summary instead of these detailed observations.

## Screenshots and batching

This example requests no screenshots, so the LLM receives no page images. If the agent calls `nodeRepl.emitImage(await tab.screenshot())`, an image becomes model-visible output when forwarded by the outer call. The text truncation function preserves image items without charging them against its text budget; image context costs and other limits still apply.

If all three article snapshots are emitted within one outer `exec` result, they share that output's budget. For text-only code-mode results, text blocks are combined and then middle-truncated. The beginning can come from Story A and the end from Story C, potentially omitting Story B entirely. For mixed text/image results, text is budgeted in order, and later text items can be omitted after the budget is exhausted.

## Implementation references

- [Code-mode output handling and truncation](/Users/adam/code/codex/codex-rs/core/src/tools/code_mode/mod.rs:249)
- [Default outer output budget](/Users/adam/code/codex/codex-rs/core/src/unified_exec/mod.rs:79)
- [Direct MCP output policy selection](/Users/adam/code/codex/codex-rs/core/src/tools/handlers/mcp.rs:221)
- [Direct MCP response truncation; code mode keeps the raw result](/Users/adam/code/codex/codex-rs/core/src/tools/context.rs:150)
- [Text warnings and mixed-content truncation](/Users/adam/code/codex/codex-rs/utils/output-truncation/src/lib.rs:14)
- [Middle truncation and approximate token accounting](/Users/adam/code/codex/codex-rs/utils/string/src/truncate.rs:1)
- [History recording and its additional truncation pass](/Users/adam/code/codex/codex-rs/core/src/context_manager/history.rs:348)
- [Compaction replacement history](/Users/adam/code/codex/codex-rs/core/src/compact.rs:358)

These references establish the repository's output handling. They do not establish all limits inside the external browser service or Node REPL runtime.
