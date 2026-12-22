# Phase 7 · Connected accounts and public web research

[Parent plan](implementation-spec.md) · [Phase 6](phase-6-personal-data.md) · [Validation](validation-checklist.md#integrations--phase-7)

**7a reviewed.** [Decisions](phase-7a-review.md) · [Inventory](phase-7a-operations.md) · [Evidence](../../debug/phase-7a-google.md).
**CLI v10.** Public research uses the built-in research skill. Google
commands, separate agent OAuth, owner review and MCP are staged in an
isolated test host. The [pilot skill](google/SKILL.md) stays outside the
live catalog. Ten reads and two Gmail changes have synthetic coverage.
Drive folder creation remains disabled. The available metadata cannot
prove effective privacy. Existing Google tools remain available in normal
human chats. [Validation evidence](../../debug/phase-7-cli.md). The service keeps provider credentials,
account policy, durable decisions and retrieval artifacts. There is no new provider access for production accounts.

## Rollout

Apply [0101](../../service/drizzle/migrations/0101_cli_integrations.sql)
before starting the new service, gateways and workers. Install CLI v10
and restart the daemon. Refresh the web app. Older CLI versions cannot
bind. Use a new terminal if the holder predates the CLI socket. No mobile
upgrade is required for the public research change. Keep both Google
tools for now. The Google pilot requires an injected host and separate
client, and has no production switch. See [evidence and rollback](../../debug/phase-7-cli.md#final-evidence).

## Delivery order

| Step | Deliverable | Depends on |
| --- | --- | --- |
| [7a · Google authorization review](phase-7a-google-authorization.md) | Document current behavior, choose the account and machine policy, and decide which writes require owner review. | Phase 6 |
| [7b · Google reads](phase-7b-google-reads.md) | Ship account selection, consent and the reads selected in 7a. | 7a |
| [7c · Google writes](phase-7c-google-writes.md) | Support approved mutations, resolve interrupted actions and retire both Google tools after validation. | 7a and 7b |
| [7d · Public web research](phase-7d-web-research.md) | Replace search and read while preserving citations, references and budgets. | Phase 6, independent of Google |

Use the Bud service as the MCP client for Google's hosted servers.
The inventory of 13 reads and 21 writes is a baseline. Start with ten
read workflows and three reviewed writes, subject to retention, policy
and provider validation. Public web research can proceed independently.
[Future user views](../../design/google-user-views.md) are outside this work.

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
  Preserve historical rendering and recovery while honoring scoped deletion.
- Record [evidence](validation-checklist.md#integrations--phase-7) before
  removing live provider tools. Check prompt size, skill discovery, historical
  replay and compaction across model providers.
