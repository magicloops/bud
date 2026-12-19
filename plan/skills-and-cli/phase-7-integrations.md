# Phase 7 · Connected accounts and public web research

[Parent plan](implementation-spec.md) · [Phase 6](phase-6-personal-data.md) · [Validation](validation-checklist.md#integrations--phase-7)

**Planned.** Move the existing Google and public research operations into
skills and ordinary CLI commands. The service keeps provider credentials,
account policy, durable decisions and retrieval artifacts. The names below
are proposals. This plan adds no provider operations.

## Delivery order

| Step | Deliverable | Depends on |
| --- | --- | --- |
| [7a · Google authorization review](phase-7a-google-authorization.md) | Document current behavior, choose the account and machine policy, and decide which writes require owner review. | Phase 6 |
| [7b · Google reads](phase-7b-google-reads.md) | Ship account selection, consent and the reads selected in 7a. | 7a |
| [7c · Google writes](phase-7c-google-writes.md) | Support approved mutations, resolve interrupted actions and retire both Google tools after validation. | 7a and 7b |
| [7d · Public web research](phase-7d-web-research.md) | Replace search and read while preserving citations, references and budgets. | Phase 6, independent of Google |

Start with 7a. The 13 reads and 21 writes describe today's inventory.
Decide which operations Bud should expose separately from how the service
connects to Google. Compare direct API access with a backend MCP connection
before committing to either approach.

A Google access card today connects an account or changes
scopes. Approving one specific send or edit would be a new interaction.
Settle that distinction before building the account controls. Research
can proceed separately if a Google decision takes longer.

## Shared delivery rules

- Follow the [CLI contract](implementation-spec.md#shared-command-contract)
  and [terminal trust model](../../design/cli-execution-and-authorization.md).
  Require a live invocation for service requests. Local help works offline.
  Use typed operations and domain skills. Avoid a generic provider dispatcher
  or a second schema discovery step.
- Verify the terminal, machine grant, owner, thread, invocation, generation,
  lease, fence and cancellation at admission, dispatch and result delivery.
  Give each child request its own identity even inside one shell pipeline.
  A quiet command still produces service evidence. Keep sensitive arguments,
  content and credentials out of receipts, diagnostics and mirrored skills.
- Follow the [rollout order](implementation-spec.md#contracts-and-rollout)
  for each family. Verify WebSocket and gRPC, reconnect and old holders.
  Record migrations, minimum versions, client changes and rollback steps.
  Explain how to reconnect or upgrade when a machine is unavailable.
  Preserve old transcripts, citations, pending decisions and unresolved writes.
- Record [evidence](validation-checklist.md#integrations--phase-7) before
  removing live provider tools. Check prompt size, skill discovery, historical
  replay and compaction across model providers.
