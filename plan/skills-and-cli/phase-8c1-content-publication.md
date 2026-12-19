# Phase 8c.1 · Publish Bud content

[Phase 8](phase-8-agent-operations.md#8c--bud-content) · [CLI authorization](../../design/cli-execution-and-authorization.md) · [Validation](validation-checklist.md#agent-operations--phase-8)

**Planned** · Build the service operations that [local editing](phase-8c2-local-editing.md)
will use. A successful publication makes one complete revision visible to
all service readers immediately. Machine readiness is a separate result.

## Read a known revision

Use the [service repository](../../service/src/bud-content/bud-content.spec.md).
Resolve the current head on the first read, including an empty Bud with
a null head. Allow a specific commit only in this Bud's history. Return
the revision with each listing or file. Keep all pages of one read on
that revision even when a concurrent edit lands.

Make the file manifest available to the checkout with path, size, executable
bit and digest. Reuse the [mirror snapshot](../../service/src/bud-content/mirror.ts)
and Phase 5 holds to materialize that exact tree on the calling machine.
A held revision can outlive a change of head. Bound waits and report a
missing or unavailable mirror. Keep service reads usable from a connected
terminal while its mirror is catching up.

## Publish a batch

Use typed `content.read` and `content.publish` operations. Publication carries
a required `expected_parent` (null only for the initial commit), a short
summary and a unique set of relative paths. Send complete replacement text
and executable mode for each addition or update, and explicit deletions.
An omitted path is unchanged. A rename is a delete and an add together.

1. Route through the [terminal action store](../../service/src/agent/terminal-cli-store.ts)
   and owning worker. Resolve the live attachment, terminal, thread, owner,
   Bud, tenant and machine grant from service state. Accept reads during
   active turns including automations. Restrict publication to live human
   and agent turns. No idle, app-key or guest authorization. A terminal
   caller cannot supply an owner approval.
2. Pass the batch through [BudContentChanges](../../service/src/bud-content/accept.ts).
   Preserve owner edits and restores through the same acceptance path.
   Enforce [content limits](../../service/src/bud-content/limits.ts), valid
   skills, catalog size and approval policy on the resulting tree. Reject
   duplicate or conflicting paths, invalid modes and empty changes.
   Attribute the commit to the thread, invocation and CLI action.
3. Prepare the immutable Git pack outside SQL locks. In a short transaction,
   recheck ownership, grant, terminal binding, execution generation, active
   invocation, worker lease, fence, cancellation and request deadline.
   Conditionally advance `bud.content_commit` from the exact parent.
   Commit the action outcome and audit metadata in the same transaction.
   A failed transaction leaves any prepared pack unreachable.
4. Return the commit, parent and change count. Recheck protected delivery.
   A competing owner, restore or thread write produces `stale_parent` with
   the current revision for an authorized caller. Never reapply automatically.
   Reuse the Phase 5 reconciliation loop for distribution.

## Bounds and recovery

The [v12 socket](../../docs/proto.md#terminal-cli-v12) has a 400 KiB request
and 256 KiB reply limit. Even one 256 KiB source file can exceed the reply
after encoding. Page manifests and chunk file reads on byte boundaries,
verify the assembled digest and keep partial reads out of successful output.
For publication, start with a proposed 1 MiB of changed file bytes in one
batch. Measure encoded sizes with worst-case escaping and use a bounded
content-specific envelope on both carriers and local IPC. Preserve other
operations' limits. Reject oversize changes as a whole before sending.
Compare real edits and former patch limits before finalizing the cap.

Deduplicate on the original request and input fingerprint. Retain the
request ID before dispatch. Keep file text out of logs and receipts.
After an ambiguous reply, use the existing scoped `bud receipt` for state
and re-read the published revision to reconcile. The head can already have
advanced again. If the specific commit cannot be identified, preserve the
draft and report uncertainty. Never replay an uncertain write.

## Exit and rollout

Race two machines, owner edits and revocation during pack I/O. Verify
rollback, duplicate delivery and lost replies with separate gateway and
worker processes on WebSocket and both gRPC modes. Test owner isolation,
first publication, history reads, invalid batches and maximum sizes.

Extend CLI capabilities and action constraints together. Apply the reviewed
Drizzle migration before deploying gateways and workers. Coordinate daemon
and catalog changes in [8c.3](phase-8c3-agent-integration.md). Keep existing
repositories, owner routes and transcript support. No content backfill.
Update the [content](../../service/src/bud-content/bud-content.spec.md),
[agent](../../service/src/agent/agent.spec.md), [database](../../service/src/db/db.spec.md),
[migrations](../../service/drizzle/migrations/migrations.spec.md),
[protocol](../../docs/proto.md) and [auth checklist](../init-auth/validation-checklist.md).
