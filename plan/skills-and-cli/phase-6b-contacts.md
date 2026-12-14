# Phase 6b · Contacts and the first protected CLI reads

[Phase 6](phase-6-personal-data.md) · Requires [6a](phase-6a-authorization.md) · [Validation](validation-checklist.md#personal-data--phase-6)

Use synthetic contacts to prove that a local script can filter approved
records without printing them. Reuse the same delivery rules for 6c and 6d.

## Authorize each page

1. Extend the [terminal CLI store](../../service/src/agent/terminal-cli-store.ts).
   Resolve the owner, Bud, thread, machine grant, selected machine, live
   transport, terminal and shell generation. Require the original running
   invocation, execution generation, worker lease and fence. Deny idle,
   waiting, parked, canceled, expired and displaced runs.
2. Extract the policy and audit logic from the [agent executor](../../service/src/agent/personal-data-tool-executor.ts)
   and [queries](../../service/src/personal-data/agent-queries.ts). Check
   source, Bud decision, scope, fields and history. For automations require
   the approved revision, target, grant version, evidence and applicable
   limits on every terminal. Missing automation context denies the call.
3. Check at admission, worker dispatch and immediately before release by
   the gateway. Bind a reply to the original live caller. Discard stale
   results on disconnect, turn change or revocation. A new request can use
   a later turn. A delayed request can never acquire its permissions.
4. Commit an access event per source before releasing records. Fail closed
   on log failure. Persist safe outcomes and references in CLI actions.
   Keep raw filters and results out of durable CLI queues and receipts.
   Use a protected, short-lived handoff between worker and gateway for
   inputs and results. Purge it on completion, cancellation or expiry.
   A lost reply requires a newly authorized read.

## Commands and limits

Proposed commands use the [shared Unix contract](implementation-spec.md#shared-command-contract).

| Command | Preserve |
| --- | --- |
| `bud contacts search` | `contacts_search` with visibility, permitted-field matching, bounds and cursor |
| `bud contacts get` | `contacts_get` by contact ID with optional revision belonging to that contact |
| `bud contacts history` | `contacts_history` with revision order, field filtering, observation times and history cutoff |

Reuse [contact queries](../../service/src/personal-data/contact-queries.ts).
Retain collection gaps, provenance and the distinction between an observation
and the event it describes. Treat stored text, addresses and URLs as untrusted
data. Offer structured stdin for sensitive filters so values can stay out of
shell commands. A denied read can point to the existing owner review flow.
It cannot start approval implicitly.

The current contact page can reach 512 KiB. The [CLI](../../bud/src/cli.rs)
accepts 256 KiB for the entire reply. Measure serialized bytes including
metadata, escaping and cursor. Return complete rows, advancing only through
the last returned row. Give an actionable error if one record cannot fit.
Bind opaque cursors to the owner, Bud, machine grant, effective policy,
automation context and query. Validate current history on every page.
Enforce cumulative row and byte limits atomically across parallel requests
and terminals in the same invocation.

## Exit evidence and retirement

Run both carriers with separate gateway and worker processes. Compare
search, revision and history to the current tools, including a hidden
contact, a disallowed field, a stale cursor, an oversized row and a revoked
grant during delivery. Verify empty stdout on errors and no data in a
replayed receipt. Exercise an automation and a long-lived local server.

Ship the contacts skill with a pipeline and an owner-only temporary file
example using `umask 077`, `mktemp` and cleanup on exit. Check retained
history for the difference between printed and piped records. Follow the
[family cutover](phase-6-personal-data.md#cutover-and-rollback) for the three
tools above. Keep source approval available until [6e](phase-6e-applications.md).
