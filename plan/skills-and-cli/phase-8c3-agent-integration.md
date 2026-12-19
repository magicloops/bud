# Phase 8c.3 · Share published changes across conversations

[Phase 8](phase-8-agent-operations.md#8c--bud-content) · Requires [8c.2](phase-8c2-local-editing.md) · [Validation](validation-checklist.md#agent-operations--phase-8)

**Planned** · A Bud creates and tests a skill on one machine. After
publication, a fresh chat or fork discovers it immediately, even if the
original machine goes offline. A second machine can run the skill once
its mirror reports the exact revision ready.

## Revision selection

| Context | Revision to use |
| --- | --- |
| New chat or new automation thread | Capture the service head when creating the thread. |
| New fork of the same Bud | Capture the service head in the creation transaction, alongside the source conversation boundary. |
| Existing thread, including an existing-thread automation | Keep its saved instructions and catalog until its next completed compaction. |
| Explicit `skill_load` | Resolve the latest published version by name, even if the catalog is older. Pin that load for script execution. |
| Script already running | Keep its commit-specific root under Phase 5 hold rules. |
| Clone | Start with the published revision at cloning. Subsequent publications belong to each Bud independently. |

Today [thread creation](../../service/src/routes/threads/creation-repository.ts)
copies the source's saved content revision into a fork to preserve the
provider prompt prefix. Change this for newly created forks, including
owner and CLI starts. Preserve the [fork point](../../service/src/agent/fork-context.ts),
inherited messages, tool results, source checkpoint, model choice and terminal
rules. Keep source history and existing forks untouched. A creation retry
must return the same thread and revision.

Use the new thread's recorded revision for its own `BUD.md` and catalog
until its first completed checkpoint. Ensure an inherited checkpoint
cannot override it in the [conversation loader](../../service/src/agent/conversation-loader.ts)
or [prompt loader](../../service/src/bud-content/prompt.ts). Never rewrite
old messages or inject a second copy of the Bud's instructions. Measure
prefix reuse with unchanged content and the cost when instructions change.
Check context inspection, budgeting, compaction and replay against the
actual provider input.

## Agent workflow

Add a built-in content management skill. Keep discovery short. Teach
the agent to read the published revision, choose a checkout for iterative
work or `edit` for one command, test locally and inspect the diff. Keep
generated files, user data and credentials out of shared Git history.
Explain conflicts, receipts and recovery paths. Wait for publication
before reporting success or starting work that depends on the new content.

Retain `skill_load` for built-in and Bud skills, including instructions
without a machine. Reload an edited skill, select the intended terminal
and check `ready` before running scripts from the returned pinned root.
Never run from a moving `current` path or assume another machine already
has the files. Preserve built-in overrides and prerequisite reporting.

With no connected granted machine, keep service prompts, skill instructions
and the owner's content editor and history available. Explain that agent
file reads through the CLI and local editing require a connected terminal.
Offer [machine recovery](phase-9-minimal-agent.md#missing-machines-and-models).
Automations can read published content. They cannot publish changes,
including via `edit` in a reused terminal.

## Cutover and evidence

1. Run publication and checkout tests on both carriers with separate
   workers and gateways. Start on A, publish B, fork before mirror sync
   and publish C before the fork's first turn. Verify the fork starts
   on B, a fresh chat starts on C and the source stays on A. Repeat with
   an inherited checkpoint, a nested fork, a deleted skill and no machine.
2. Exercise a natural authoring request, a stale parent, owner restore,
   a second granted machine and a lost reply. Compare task completion,
   initial schema cost, prompt tokens and cached usage. Record gaps.
3. Retire `bud_read` and `bud_apply_patch` from live catalogs, dispatch,
   prompts, examples and repair hints after parity. Keep old transcript
   rendering and replay. Update `skill_load` failure advice, content paths
   and all context inspectors. Verify retired names cannot execute.
4. Record the actual CLI version and migration. Apply the migration,
   deploy matching gateways and workers, upgrade the installed CLI and
   restart daemons, then switch agent guidance and catalogs. Explain
   unsupported versions. On rollback stop admission, reconcile pending
   receipts and restore matching builds. Preserve published history and
   unpublished work.

Update the [agent](../../service/src/agent/agent.spec.md), [skills](../../service/src/agent/skills/skills.spec.md),
[threads](../../service/src/routes/threads/threads.spec.md), [content](../../service/src/bud-content/bud-content.spec.md),
[root](../../bud.spec.md) and [operating guidance](../../AGENTS.md).
Carry final catalog and offline checks into [Phase 9](phase-9-minimal-agent.md).
