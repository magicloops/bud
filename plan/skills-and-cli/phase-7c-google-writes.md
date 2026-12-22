# Phase 7c · Google mutations and recovery

[Phase 7](phase-7-integrations.md) · [7a decisions](phase-7a-review.md) · Requires [7b](phase-7b-google-reads.md)

**Pilot status.** Draft creation and star changes use the staged client.
A duplicate resume cannot dispatch the same decision twice. Keep folder
creation disabled. The [metadata response](https://developers.google.com/workspace/drive/api/reference/mcp/tools_list/get_file_metadata)
does not establish effective privacy. Existing tools stay active until
the Google release gate passes.

Start with three narrow actions from the [21-write inventory](phase-7a-operations.md).
Require an explicit owner decision per write. Test all remaining actions
as denied, including any unsupported variation of an allowed command.

| Candidate | Review | Reconcile before further work |
| --- | --- | --- |
| Create a plain Gmail draft | Exact account, recipients, subject and body. No reply, signature, HTML, attachment or send. | Inspect the returned ID or recent drafts. Similar text cannot establish success. |
| Star or unstar one Gmail message | Message ID, current state and requested change. Allow only the starred label. | Reread labels. If already in the requested state avoid an unnecessary change. |
| Create a private Drive folder | Verified private destination, parent, MIME type and exact name. Defer if inherited access or target cannot be established. | Verify returned ID, location and permissions. Duplicate names are possible. |

Calendar changes, email sends and replies, edits to existing drafts,
mailbox administration, trash, uploads and changes to existing files stay
outside the first release. Expand only after resolving the documented
preconditions, immutable contents, scope and recovery gaps. Keep provider
requests server-owned. Reject raw MCP names and unexpected arguments.

## Owner review and Google confirmation

1. Allocate a durable action per CLI request. Normalize bounded inputs and
   verify the current human task and effective grants. Store any sensitive
   proposal encrypted with an expiry and removal policy.
2. Obtain owner approval in a trusted UI before calling Google. A first MCP
   request can execute immediately. Bind the decision to immutable arguments,
   account, operation, target, policy version, machine grant, task and
   expiry. A terminal script cannot approve. Return exit 5 and a safe
   receipt while waiting. Redirected output must not hide the review.
3. Recheck state before dispatch. A Google `input_required` response adds
   a separate owner decision via [form elicitation](https://developers.google.com/workspace/guides/mcp-elicitation).
   Preserve the server's actual choices, including the scope of any saved
   permission. Never infer a response from local approval. Keep opaque
   state and the exact arguments on the service. A changed target, denial,
   expiry, stop or policy block ends the pending work.
4. Revalidate authority and preconditions before submitting the exact
   approved continuation. Consume each decision once. Keep network calls
   outside SQL transactions. Withhold unauthorized content even after a
   confirmed write. Complete the original invocation without restarting
   the pipeline. Clean up proposal contents and opaque state.

## Outcomes and cutover

A lost reply after possible dispatch means exit 6 for a waiting caller and
an unresolved receipt. Preserve the intent, stop dependent work and inspect
provider state when separately authorized. Never automatically replay a
write or assume an HTTP error proves the MCP tool did not execute.

Use synthetic responses for all three candidates. Change recipients, label,
content, parent, account and grant after review. Test worker competition,
duplicate responses, Google approval on and off, reconnect, disconnect and
lost replies around each dispatch. Verify a single effect or an unresolved
outcome. Use only controlled test accounts for separately authorized live tests.

After [validation](validation-checklist.md#integrations--phase-7), retire
`google_search_tools` and `google_call` from live prompts, catalogs and
dispatch together. Explain deliberate exclusions. Keep recovery and
historical rendering with deletion-aware placeholders. Follow the
[release decision](phase-7a-review.md#retention-and-cutover) if a deadline
arrives before parity. Update the [Google spec](../../service/src/google/google.spec.md),
[user documentation](../../docs/google-services.md), CLI, agent, skill,
approval UI and [shared contracts](implementation-spec.md#contracts-and-rollout).
