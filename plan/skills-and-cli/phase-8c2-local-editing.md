# Phase 8c.2 · Edit ordinary files on the machine

[Phase 8](phase-8-agent-operations.md#8c--bud-content) · Requires [8c.1](phase-8c1-content-publication.md) and [Phase 5](phase-5-scripts.md) · [Validation](validation-checklist.md#agent-operations--phase-8)

**Implemented** · [Local validation](../../debug/phase-8c2-cli.md) covers
macOS. Linux remains a separate check. Each edit has its own writable directory. The agent can
use its normal editor, shell, test runner or another coding agent.
Only a completed publication changes the Bud for other conversations.

## Commands

For a multi-step change, return the absolute draft path on stdout.
Use the current checkout for review and publication. The CLI cannot
change the calling shell's working directory or environment.

```sh
draft=$(bud content checkout) && cd "$draft"
# After a successful checkout, edit and test BUD.md or skills/<name>/ here.
bud content status
bud content diff
bud content publish -m "Add weekly review skill"
```

For a single operation, run a local program in a new checkout and
automatically publish its changes on success.

```sh
bud content edit -m "Refresh weekly review" -- python3 /tmp/update-review.py
```

| Command | Contract |
| --- | --- |
| `read [PATH] [--commit SHA]` | List or read published content from the service. Return complete text for a file and include revision metadata in JSON. |
| `checkout` | Resolve the service head once. Create a distinct working directory at that revision, even for two editors in the same terminal. |
| `status` / `diff` | Compare local files with the recorded base offline. Show additions, deletions, text and executable changes. Report invalid files and unresolved requests. |
| `publish -m SUMMARY` | Freeze one batch, submit it against the base and wait for service confirmation. Report the commit and request ID. |
| `edit -m SUMMARY -- PROGRAM [ARG…]` | The local CLI executes argv directly in the draft. Publish once after exit zero and an actual change. Report an unchanged tree without creating a commit. |

Keep the [shared output contract](implementation-spec.md#shared-command-contract).
Route child output away from the publication result on stdout, including
in JSON mode. A child can run tests or call other commands. Their effects
are independent of the content commit.

## Checkout and snapshot

- Select the verified terminal's machine. Copy the exact verified
  `commits/<sha>` tree into a private directory outside the
  [daemon mirror](../../bud/src/mirror.rs). Handle an empty head explicitly.
  Leave `BUD_CONTENT_DIR`, `current`, held trees and cached objects intact.
  Use independent files, never hard links. Verify paths, digests and modes
  against the service manifest. Abort incomplete copies or filename collisions.
- Keep the base and enough original text for offline diffs outside the
  publishable tree. Record the originating Bud, machine, thread and terminal
  to catch mistaken reuse. The service independently resolves the caller.
  No credentials in the checkout. Separate directories prevent accidental
  overlap. Programs under the same OS account can still read or modify them.
- Serialize publication per checkout. Scan only allowed content, reject
  unsupported entries and refuse symlinks, hard links, special files and
  traversal. Bound traversal and reads. Fail closed on unreadable paths,
  incomplete scans or detected concurrent changes. Never infer deletions
  from a failed scan. Submit the captured bytes, including mode changes.
  Keep build products, secrets and test data outside the draft.
- After confirmation, advance the local base to the submitted snapshot.
  Preserve changes made during the request as a new diff. Keep explicit
  checkouts available until removed. Clean up a temporary `edit` checkout
  only if successful and still clean. Print the recovery path otherwise.
  Mirror pruning must never delete a draft.

The [workspace](../../bud/src/content_workspace.rs) lives under
`term/.cli/content-*/`. The printed path ends in `work/`. The sibling
`base.json` includes the published text and modes. Keep it for offline
review. To discard an explicit checkout after review, remove that one
private directory including its metadata. The CLI checks up to 4,096
entries and limits unified diffs to 8 MiB. Readiness polling stops after
15 seconds. Use `read` while the mirror is unavailable.

## Turn changes and failure

Bind automatic publication to the attachment and execution generation
that began `edit`. Check eligibility before starting the child. Carry
that binding through the final submission and reject a changed generation
even if the next turn can publish. Use the daemon's verified context
without holding a service request open while the editor runs.

This prevents an old automatic submission from inheriting a later turn.
Under the [shared shell policy](../../design/cli-execution-and-authorization.md#permission-lifetime-for-bud-commands),
a surviving process can still make a fresh request with the current
turn's permissions. Test both cases. A diff shows what will be shared,
but cannot establish which process wrote each file.

A nonzero exit, signal, lost connection before dispatch or expired turn
leaves an unpublished draft. A stale parent requires a fresh checkout,
a review of the diff and deliberate reconciliation. After dispatch, keep
the original request ID and handle uncertain outcomes through
[8c.1 recovery](phase-8c1-content-publication.md#bounds-and-recovery).
A later authorized turn can review and explicitly publish retained work.
Reconnect, restart and ordinary file saves never trigger uploads.
An unresolved request leaves a sibling `pending` file. Use `bud receipt ID`,
compare published content with the retained draft, then reconcile any
remaining edits in a fresh checkout. The CLI blocks another publish in
the unresolved checkout.

## Exit and rollout

Exercise a real holder, shell pipelines, Python, two simultaneous checkouts,
a changing file during publish and a surviving child across turns. Test
offline review after mirror pruning, failed cleanup, invalid paths, mode
changes and empty trees. Run on macOS and record Linux checks separately.
Update the [daemon](../../bud/src/src.spec.md), [terminal](../../bud/src/terminal/terminal.spec.md)
and [protocol](../../docs/proto.md) specs. Upgrade the daemon and installed
CLI together in the [8c.3 cutover](phase-8c3-agent-integration.md).
