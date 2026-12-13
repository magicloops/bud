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
