# Phase 5 · Reusable skill scripts

[Parent plan](implementation-spec.md) · Requires phase 3 and the machine mirror

## Scope

Build on [machine mirror phase 5](../bud-agent-architecture/phase-5-machine-mirror.md)
and its [design](../../design/bud-repository-mirror.md). Track sync,
retention, manifest verification, grant cleanup and readiness there. Avoid
a second distribution mechanism. The earlier CLI phases use built-in
instructions and the installed executable and can ship without the mirror.

- Resolve the machine that will actually run the script. Check the loaded
  revision, required CLI commands and prerequisites on that machine.
  `skill_load` provides a commit-specific root. A thread's catalog can stay
  fixed until compaction while a freshly loaded skill uses the new commit.
- Run normal scripts through the shell. Support pipes, standard input,
  command substitution, multiple CLI calls and independent parallel reads.
  No hidden runner, extra permissions in skill metadata or service-side
  execution. Keep generated files outside the read-only tree.
- Demonstrate a reusable preview helper. Read candidate ports, fail on
  incomplete checks, report saved endpoints, verify an existing service and
  present a chosen page. Preserve the global port warning. Teach scripts
  to distinguish partial success, pending and unknown outcomes.
- Keep the original request identity for retries. A restarted script needs
  to check prior effects before making fresh requests. Do not promise a
  general transaction across commands.

## Exit evidence

Load a skill at A, edit it to B from another thread and run A. Load again
and run B on another granted machine. Check offline catch-up, missing
prerequisites, removed revisions, grant removal and an overridden built-in.
Demonstrate a real nested agent running the helper. Confirm it gets only
the active Bud's scope. Update mirror, content, skill and terminal specs
with the final machine-selection and readiness behavior.

## Implemented behavior

The [wire contract](../../docs/proto.md#bud-repository-mirror-v1) covers the
one-way mirror. The service checks for repository, grant and hold changes
every three seconds per capable machine, including writes on another replica.
Reconciliation always includes the complete grant set, even when empty.
The Machines tab polls existing owner-scoped data. There is no new SSE event.

A Bud skill can specify space-separated command names in `metadata.requires`
and CLI operations in `metadata.bud-cli`. See the installable
[preview example](preview/SKILL.md). These declarations describe prerequisites
and confer no permissions. Command checks use the daemon's login shell at
sync time. A persistent shell's environment can differ.

`skill_load` pins the latest commit and waits up to 15 seconds for its
selected machine. Pass a terminal handle to select an open terminal. Omit
it for the thread default or the machine that would get its first shell.
An unavailable handle never silently switches machines. Check `ready`
before using the returned absolute `root`. Instructions remain available
offline. A new load sees new content immediately, independently of prompt
compaction. Reads and edits report paths without waiting for sync.

Retain head, its parent and revisions held by nondeleted threads. Loads
record holds for 24 hours. Beginning work refreshes unexpired holds and a
live invocation lease protects running work during reconciliation. Reload
before resuming old work. Long-lived background jobs should copy their
inputs elsewhere. The trees are read-only to prevent accidental edits.
Processes with the same OS account share access to the machine, including
other granted Buds' local copies. Revocation blocks downloads immediately.
Local cleanup needs a connected daemon and cannot retract copies made by
other software.

## Rollout

Apply `0095_bud_repository_mirror.sql` after 0094. Deploy service and web,
then upgrade and restart the daemon with CLI v5. The service's configured
public URL must be reachable over HTTPS from each machine. No content
backfill is required. Older daemons report unavailable script support.
Existing shells retain their environment. Use the absolute root there or
open a new terminal for `BUD_CONTENT_DIR`. Keep the additive migration on
rollback. See [validation](validation-checklist.md#phase-5-evidence).
