# Phase 6 · Personal data in local workflows

[Parent plan](implementation-spec.md) · [Authorization review](phase-6-authorization-review.md) · [Validation](validation-checklist.md#personal-data--phase-6)

**6a–6d implemented.** Contacts, Location, Places and Health use CLI v8. Independent application access and the activity dashboard remain in 6e.

Phases 4 and 5 provide durable consent handling and reusable
scripts. This phase lets a Bud use approved records during a task and lets
an owner grant an application continuing access. The owner can see which
one used their data and stop future reads.

## Implementation order

| Step | Deliverable | Start when |
| --- | --- | --- |
| [6a · Authorization and consent](phase-6a-authorization.md) | Repair three existing defects, then introduce Bud and machine selection, migration and audit attribution. | Start the fixes immediately. |
| [6b · Contacts](phase-6b-contacts.md) | Prove the shared CLI read path with search, detail, revision and history. | 6a checks pass. |
| [6c · Location and places](phase-6c-location.md) | Move location reads, combined contact context, external lookups and saved-place creation. | 6b establishes pagination and delivery checks. |
| [6d · Health](phase-6d-health.md) | Move workouts and sleep and demonstrate a local aggregate. | Reuse 6b and 6c history and location checks. |
| [6e · Applications and activity](phase-6e-applications.md) | Support standing access via API or CLI, including scripts without web views. Finish approval commands and the activity dashboard. | 6a establishes identity and logging. Verify all three domains before cutover. |

## Who can read

| Caller | Required authority | Lifetime |
| --- | --- | --- |
| Bud | Enabled source, owner-approved Bud, allowed fields and history, live terminal on a selected machine for CLI reads | Running invocation only |
| Automation | Same Bud policy intersected with the approved rule revision, scope, evidence and history | Running invocation for CLI reads. Check trigger data separately before admission and first use. |
| Application | Enabled source and a separately approved installation with its own policy and credential | Independent of turns, until revoked or a required binding becomes unavailable |
| Owner | Authenticated, owner-scoped product routes | The owner can browse stored records even when collection is off. |

A single owner decision covers a Bud and its only machine. With multiple
machines, preselect the default and show the others. Persist the selection
at approval. Changing the default later cannot move permission. Existing
account-wide grants get one review before they enable machine reads. At
cutover, rules that still need the owner's decision pause for review.

Keep the [thread terminal model](phase-2-cli-foundation.md). A background
program can make a fresh request under a later running turn in its thread.
A shared server can therefore act on guest input using that turn's access.
A link itself grants no data access. Explain this when selecting machines
and when sharing an app, including apps with no installed key.

## What persists

Owners can keep records in local files, databases and terminal history.
Printed output can also reach the terminal ring, retained service history,
viewers, transcripts and model inputs. Pipes can keep raw output off the
screen. Revocation stops new reads and cannot erase copies. Selection limits
where the service releases new records through the CLI. It cannot control
later copies between machines or processes sharing an OS account.

Keep records and credentials out of reusable skill source because the
[mirror](phase-5-scripts.md) syncs it to every granted machine. Keep payloads,
search terms, raw commands and secrets out of access events, receipts,
diagnostics and debug logs. A quiet pipeline still generates an access event.

## Cutover and rollback

Follow the [shared rollout](implementation-spec.md#contracts-and-rollout)
per family. Apply reviewed migrations, deploy service checks and owner UI,
coordinate the mobile controls, then upgrade the daemon and CLI together.
Verify the negotiated operations on both transports before switching skills
and retiring each family's live provider tools. Preserve transcripts,
compaction, pending decisions and replay. A missing machine or capability
should lead to recovery instructions.

On rollback stop new admissions, reconcile pending effects and keep grants,
revocations, request history and access events. Restore only components
that enforce the saved policy. Never fall back to broader account-wide
access. Existing app credentials and web views survive this migration.
