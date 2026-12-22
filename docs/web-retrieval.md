# Public research through the Bud CLI

Load the [research skill](../service/src/agent/skills/research/SKILL.md) and
use a running Bud terminal with [CLI v13](proto.md#terminal-cli-v13).
Historical `web_search` and `web_read` tool messages retain their original
links. New results reach the user through normal terminal output. A quiet
pipeline still creates an owner-stamped CLI receipt and audit record.
The backend accepts no credential, cookie or header arguments.

`bud web search "train schedules" --domain example.org --limit 3 --json`
uses `web.search` with required `query`, optional `domains`, `recency_days`
and `limit`. Repeat --domain up to ten times. Recency is 1–365 days.
Limit defaults to five and accepts 1–10.
Returns `results[{url,title,snippet,reference_id}]`, `retrieved_at`, backend,
`expires_at` and `truncated`. Search refs are `wr_<ULID>:<index>`.

`bud web read URL_OR_REFERENCE --json` uses `web.read` with required `url_or_reference`, optional `start` and `length`.
Returns `reference_id` (`wr_<ULID>`), final `url`, `requested_url`, title,
`fetched_at`, freshness, text, start/end/next_start, truncated/snapshot_truncated,
backend and expires_at. Offsets count Unicode code points in an immutable saved
snapshot. Use its reference for pagination; reading a URL again is a new fetch.
`origin_requested` means maxAge zero was requested; it is not publication time
or proof the origin itself has no caches.

Errors include invalid_input, invalid_url, reference_unavailable,
request_budget_exhausted, storage_quota, outcome_unknown, execution_changed,
web_unavailable, rate_limited, timeout, provider_unavailable and extraction_failed.
Raw upstream messages and credentials are never serialized. Aborted calls
propagate cancellation, not a late successful result. Unknown references expose
no foreign owner URL or metadata. Retrieval receipts survive cache expiration.

The owner and thread come from the authenticated agent execution, never model
arguments. Existing authorized transcript/SSE routes serve tool rows; no artifact
lookup API is exposed. Normal Markdown source links need a user gesture to open.
Pages are untrusted text, never HTML rendered into the app or tool instructions.

External requests share ten calls per invocation. Page snapshots last seven
days and share 10 MiB per thread. The service caps upstream bodies at 2 MiB,
snapshot text at 256 KiB and projected results at 24,000 bytes. Pagination
of a saved page makes no provider request. Use the final URL in citations.

Apply migrations through 0104, set FIRECRAWL_API_KEY and deploy CLI v13
with the matching service and workers. WEB_RETRIEVAL_ENABLED defaults on.
Set it to 0 and restart to disable retrieval. A missing key or disabled
configuration yields web_unavailable. No local fallback or automatic retry.
