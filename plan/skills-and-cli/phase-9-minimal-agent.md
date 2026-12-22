# Phase 9 · A small initial context and useful recovery

[Parent plan](implementation-spec.md) · Requires all family migrations

## Final catalog

Target the six existing terminal tools, `skill_load` and
`ask_user_questions` when available. Keep discovery concise and relevant
to installed commands and current permissions. The catalog is guidance,
never an access check. Preserve machine selection, skill discovery, port
checks before starting servers and private browser rules in the base prompt.
Keep specialized examples in skills and command help.

Compare the eligible tool set at each model call with context inspection,
budgeting, checkpointing, retries and provider replay. Remove stale schema
descriptions, retired tool routing and temporary migration code. Historical
conversations and forks must still render. Evaluate cache behavior with
long threads across supported providers.

[Phase 8c.3](../../debug/phase-8c3-cli.md) measured eight tools with an
online grant and two offline with Google disabled. Check the conditional
Google tools separately. Include authoring a skill, publishing before a
fork, loading it on another machine and helping an offline owner. Compare
actual cache use for changed and unchanged instructions.

## Missing machines and models

| State | Expected behavior |
| --- | --- |
| No grant | Keep the conversation available and guide the owner through adding a machine in Bud settings. |
| Granted machines offline | Show authorized last-known status and platform-specific reconnection guidance. Do not claim to have checked the offline computer. |
| Another granted machine online | Allow work there when authorized. For personal data check the [saved machine selection](phase-6a-authorization.md) first. Explain unavailable local resources and never redirect a local URL. |
| Shell lost on a live machine | Preserve terminal history and explain the restart. The first send restarts without typing its input. |
| Selected model on the disconnected machine | The client supplies recovery guidance even when no model can respond. Do not silently change model or transfer the conversation. |
| Automation without an eligible machine | Show waiting status and recovery options. Respect expiry and cancellation. |

Use the existing [environment](../../service/src/agent/environment.ts)
and [offline behavior](../bud-offline-mode/bud-offline-mode.spec.md).
Refresh availability after reconnect. Defer a separate machine-less
operation interface.

## Exit evidence

Compare task completion, context and latency with phase 1's baseline.
Check natural prompts across providers and sizes, multi-skill tasks, a
custom skill override, a long thread, compaction, fork, machine loss and
recovery. Resolve regressions before declaring migration complete. Update
agent, environment, client, root and operating specs to match the final
catalog. Record the actual remaining tools and exceptions.
