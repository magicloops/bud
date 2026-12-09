# Debug: Anthropic requests do not use the prompt cache

Found during phase 0 of [the agent architecture plan](../plan/bud-agent-architecture/phase-0-groundwork.md)
(slice 0d). Not fixed here.

## Environment
- Local development database, checked 2026-11-30
- Evidence is the usage each provider reported at the time, stored in
  `llm_call.usage`. No new provider requests were made for this note.

## Repro Steps
1. `select provider, sum((usage->>'input_tokens')::bigint), sum((usage->>'cached_input_tokens')::bigint), sum((usage->>'cache_read_input_tokens')::bigint), sum((usage->>'cache_creation_input_tokens')::bigint) from llm_call where usage is not null group by 1;`
2. `grep -n cache_control service/src/llm/providers/anthropic.ts` (no matches)

## Observed

| Provider | Calls | Input tokens | Cached input tokens | Share cached | Dates |
|---|---|---|---|---|---|
| openai | 3,195 | 162,778,266 | 138,189,935 | 85% | 2026-04-30 to 2026-11-15 |
| ds4 (Bud-local) | 249 | 3,917,811 | 3,646,138 | 93% | 2026-06-02 to 2026-06-08 |
| anthropic | 8 | 617,324 | 0 read, 0 written | 0% | 2026-04-30 |

- The Anthropic calls were about 80,000 input tokens each, in one thread on
  one day, and every one reported `cache_read_input_tokens: 0` and
  `cache_creation_input_tokens: 0`. Zero written as well as zero read means
  nothing asked for caching, not that a cache entry kept being invalidated.
- `service/src/llm/providers/anthropic.ts` builds `messages.stream` params
  with `system`, `tools` and `messages` and sets no `cache_control` anywhere
  (no top-level field, no block-level breakpoint). It only reads the two cache
  usage fields back (lines 713-719).
- The Anthropic sample is small and old (eight calls, April). The code path
  has not gained `cache_control` since, so the result still holds, but it has
  not been re-measured with a current model.

## Expected
A multi-step turn re-sends the same system prompt, tools and history each
step. From the second request on, most input should be read from the cache,
as it is for OpenAI and ds4.

## Hypotheses
- Root cause: Anthropic caching is opt-in per request. With no
  `cache_control` on the request, nothing is written to or read from the
  cache. OpenAI caches long prompts automatically, which is why that path
  works with no code.

## Proposed Fix
- Set top-level `cache_control: { type: "ephemeral" }` on the Anthropic
  request (the simplest form), or place explicit breakpoints after the tool
  list, the system prompt and the last stable message. At most four
  breakpoints are allowed per request.
- Check that nothing volatile sits before the breakpoint: the request renders
  `tools`, then `system`, then `messages`, and any changed byte invalidates
  everything after it. The runtime context block and any timestamp are the
  things to check.
- Verify with `usage.cache_read_input_tokens` above zero on the second step of
  a turn.
- Spec files affected: `service/src/llm/llm.spec.md`.

## Why it matters for the agent architecture plan
- Phase 3 forks a thread by reading the source's history in place so the fork
  hits the cache. On OpenAI and ds4 that works today. On Anthropic there is
  no cache to hit until this is fixed, so the phase 3 acceptance item "a fork
  hits the provider cache on its first request" cannot pass for Anthropic.
- Phase 4 reloads Bud content only at compaction to protect the cache. The
  same applies.
