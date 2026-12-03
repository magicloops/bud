# Token Limits and Context Compaction

Codex uses separate limits for model output, active context, compaction, and tool
output. The values below describe the current GPT-5.6 Sol configuration.

## Model output

Codex does not set `max_output_tokens` on its Responses API requests. GPT-5.6
Sol therefore uses its model ceiling of 128,000 output tokens. This budget
includes both reasoning tokens and visible response tokens.

## Context and compaction

Codex currently uses a 272,000-token active context window for GPT-5.6 Sol. When
no explicit auto-compaction limit is configured, Codex derives the threshold as
90 percent of that window:

```text
272,000 * 0.90 = 244,800 tokens
```

Compaction is triggered when tracked context usage is greater than or equal to
244,800 tokens. The tracked usage includes request input and generated output,
including reasoning and tool-call context; it is not just user-visible text.

### Maximum theoretical overshoot

The compaction threshold is checked at request boundaries, not continuously
during generation. If the complete input happens to be exactly 244,799 tokens,
it remains below the threshold and the model could theoretically generate its
full 128,000-token output budget:

```text
244,799 input + 128,000 output = 372,799 total tokens
```

That response would leave usage above the compaction threshold. Codex would
compact before or while continuing with another model request, depending on the
phase of the turn. The 372,799 figure is therefore a theoretical post-response
overshoot, not the normal compaction threshold.

## Tool output

Terminal and function output stored in model context has a separate default
limit of 10,000 tokens. `tool_output_token_limit` can override this value; it
does not limit the assistant's generated response.

## Relevant configuration

- `model_context_window` changes the selected context-window size, subject to
  the model's allowed maximum.
- `model_auto_compact_token_limit` can lower the automatic compaction threshold;
  Codex clamps it to at most 90 percent of the selected context window.
- `tool_output_token_limit` controls retained tool output independently.

Model limits: [GPT-5.6 Sol documentation](https://developers.openai.com/api/docs/models/gpt-5.6-sol).
