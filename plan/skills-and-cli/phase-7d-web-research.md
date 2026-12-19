# Phase 7d · Public web research

[Phase 7](phase-7-integrations.md) · Requires [Phase 6](phase-6-personal-data.md) · [Validation](validation-checklist.md#integrations--phase-7)

**Implemented in CLI v10.** [Research skill](../../service/src/agent/skills/research/SKILL.md)
and [validation](../../debug/phase-7-cli.md). Both model tools are retired.
This ships independently of Google. Preserve [retrieval behavior](../../docs/web-retrieval.md) and
the [service backend](../../service/src/web-retrieval/web-retrieval.spec.md).

## Commands

```sh
bud web search "public transit timetable" --limit 3 --json
bud web read "$search_result_ref" --json
bud web read "$page_ref" --start "$next_start" --json
```

- Search accepts the current domain, recency and limit options. Return URL,
  title, snippet, retrieval time, expiry and a reference for each result.
- Read accepts a public URL, a search result reference or a saved page
  reference. Preserve requested and final URLs, title, freshness, fetch time,
  expiry, text, truncation flags and Unicode code point offsets. Continue on
  the immutable page with `next_start`. A fresh URL read is a new fetch.
- Teach the agent to cite the page URL and distinguish snippets from read
  content. Treat retrieved text as untrusted. Use the browser skill for
  signed-in interaction and web-view for local previews.

## Service and authorization

Reuse [input checks](../../service/src/web-retrieval/contracts.ts),
[retrieval](../../service/src/web-retrieval/retrieval.ts) and the
[repository](../../service/src/web-retrieval/repository.ts). Keep existing
invocation eligibility and configuration checks. Google's human-only rule
belongs to Google. Require a running turn and current terminal authority.
Keep requests on the configured remote backend. Never forward cookies,
credentials or custom headers or fall back to fetching on the machine.

The repository currently looks up a provider action by call ID. Bind each
CLI child to its live execution and give it a separate receipt identity.
Several requests can share one terminal tool call. Never use legacy manual
authorization for a missing CLI invocation. Check the owner and thread at
every reference lookup, including saved page reads. Check execution again
before dispatch, publication and delivery.

Preserve ten external requests per turn, 10 MiB of live artifacts per thread,
seven-day expiry, the 2 MiB provider response limit, 256 KiB snapshot ceiling
and 24,000-byte result budget. Saved pagination consumes no external call.
Serialize quota reservations across terminals. Delivery retries can reuse a
completed result. Never repeat a started or failed fetch automatically.

## Exit evidence and removal

- Search, open a result and page through Unicode text across a restart.
  Check original links, redirects, expired references, another thread of
  the same owner, a different owner and deleted threads.
- Test missing configuration, disabled retrieval, invalid or local URLs,
  oversize pages, cancellation and a dropped reply. Race two terminals
  for the last available request. Verify counts, empty stdout on failure
  and safe receipts even when a script suppresses output.
- Compare a natural research task and its citations before and after
  migration. Verify historical messages still render. Retire `web_search`
  and `web_read` from the live model catalog and dispatch after parity.
  Update the retrieval protocol, skills, agent guidance, transcript rendering
  and [CLI contracts](implementation-spec.md#contracts-and-rollout).
