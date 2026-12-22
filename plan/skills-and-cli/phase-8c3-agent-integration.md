# Phase 8c.3 · Share published changes across conversations

[Phase 8](phase-8-agent-operations.md#8c--bud-content) · Requires [8c.2](phase-8c2-local-editing.md) · [Validation](validation-checklist.md#agent-operations--phase-8)

**Implemented** · [macOS results and remaining checks](../../debug/phase-8c3-cli.md)

A Bud creates and tests a skill on one machine. After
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

[Thread creation](../../service/src/routes/threads/creation-repository.ts)
reads the published commit under the existing Bud lock. Owner and CLI
forks keep the [fork point](../../service/src/agent/fork-context.ts),
source checkpoint, inherited messages, tool results, model and terminal
rules. Retries keep the original snapshot. Existing forks stay unchanged.

The [conversation loader](../../service/src/agent/conversation-loader.ts)
uses the source checkpoint for inherited history. Only a checkpoint of
the fork itself supersedes the revision selected at creation in the
[prompt loader](../../service/src/bud-content/prompt.ts). Changed
instructions can shorten the common request prefix. Unchanged prompts
and runtime retain the shared history before the fork note.

## Agent workflow

The [content skill](../../service/src/agent/skills/content/SKILL.md)
covers reading the published revision, testing changes in a checkout,
reviewing the diff, using `edit` for a single command and reconciling
conflicts or lost replies. Keep generated files, user data and credentials
out of shared Git history. Confirm publication before delegating work
that needs the change. The model can replay historical `bud_read` and
`bud_apply_patch` calls. Neither tool can execute.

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

## Coordinated rollout

1. Pause new invocations and finish or reconcile in-flight commands.
   Apply [0104_cli_content.sql](../../service/drizzle/migrations/0104_cli_content.sql)
   from 8c.1 if outstanding. No new migration is needed for 8c.3.
2. Deploy matching gateways and workers with the packaged prompt and
   skills. Install the matching CLI v13 and restart daemons with 8c.2
   support. Existing holders can survive. Older capabilities leave the
   commands unavailable. Open a fresh terminal if a shell lacks CLI access.
3. Confirm `bud context`, a published read and `skill_load` on a test
   turn before resuming admissions. No backfill of threads or history.
4. To roll back, pause admissions, check pending receipts and published
   revisions and restore matching builds. Preserve published history,
   receipts and local drafts. Never automatically replay pending writes.

See the [checklist](validation-checklist.md#agent-operations--phase-8)
for publication, revision, replay and restart checks. Carry live provider
costs, natural requests and offline checks into [Phase 9](phase-9-minimal-agent.md).
