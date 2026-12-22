# Phase 7b · Google account selection and reads

[Phase 7](phase-7-integrations.md) · [7a decisions](phase-7a-review.md) · [Inventory](phase-7a-operations.md) · [Next · Writes](phase-7c-google-writes.md)

**MCP first.** Build against synthetic Google MCP responses before any
live pilot. Keep the existing service-only REST integration during
development. Do not add a REST path to the CLI.

**Pilot status.** The [isolated implementation](../../service/src/google/google.spec.md#staged-agent-accounts)
covers all ten read commands, scoped decisions and Google continuation.
The owner chooses in signed-in Settings. Resume explicitly in the original
running turn. Automatic wake-up and mobile approval remain unverified.
Inventory counts are available for legacy history. The staged worker erases
pending content. Historical removal, device copies, consent verification
and real provider checks are open.

## 7b.1 · Publication and retention

- [x] Fix the [release race](../../debug/phase-7a-google.md#fix-and-verification)
  in the current service. Reuse this publication rule for the MCP adapter.
- [ ] Inventory historical copies and implement source-aware retention and
  removal per the [review](phase-7a-review.md#retention-and-cutover).
  Validate deletion without removing unrelated records. Review legacy
  rows with incomplete attribution before migrating or purging them.

## 7b.2 · Account, task and Google consent

1. Add a separate agent OAuth client, agent credential storage
   and the [owner and Bud policy](phase-7a-review.md#oauth-and-ownership).
   Preserve account IDs and sign-in. Exercise clean and populated migrations,
   a wrong subject and the sign-in impact of shared-project revocation.
   Add [multi-user checks](../init-auth/validation-checklist.md) for every route.
2. List only permitted accounts. Use explicit connection IDs across pages.
   Match an unambiguous account, ask when unclear, and label each result
   of an explicit all-accounts task. Never substitute another connection.
   Keep Add, targeted reconnect, the signed-in web link from mobile and
   fresh user input after completing OAuth. Request only needed read scopes.
3. Bind a read to a running human task and reviewed parameters. Check the
   actual terminal, Bud and selected grants. An app key,
   automation, delegated turn or surviving process has no separate authority.
   Test a new request from a server during a later turn.
4. Use the service's MCP client with fixed destinations and typed commands.
   Validate Google form prompts on reads. Only signed-in owner input can
   resume them. Exit 5 with a receipt and withhold output while waiting.
   Test stale choices, duplicate submission, admin block, changed account,
   missing capability and cancellation. Never substitute a different endpoint.

## 7b.3 · Read workflows

Use `bud google` with concise help, bounded pages and `--json`. Reuse
Bud's validators where semantics match. Test encoded transport limits and
untrusted content. Mark partial results and omitted fields explicitly.
Quiet pipelines still need activity records with no content or arguments.

| Group | Candidates | Limits to demonstrate |
| --- | --- | --- |
| Calendar | List calendars and events, get an event | Time zones, recurring instances and paging. Hold exact free/busy. |
| Gmail | Search threads, get thread or message, list and get drafts, list labels | Thread matches differ from message matches. Keep newest messages, explicit omissions and attachment metadata only. |
| Drive | Read selected file metadata | Disable snippets. Verify file selection and scope. Hold broad search and content export. |

## Release gate

Compare all 13 current reads with the ten proposed workflows, including
changed semantics and intentional exclusions. Use two accounts and both
carriers. Resolve [agent retention and transfer questions](phase-7a-review.md#retention-and-cutover)
before shipping data to any persistent shell. Prove revocation,
deletion, client verification and safe failure. If blocked, keep that
delivery mode disabled.

The existing pair of model tools spans reads and writes. Stage privately
and switch the public catalog once with 7c, or disable affected operations
earlier if required. No broader path may remain for excluded commands.
Update agent, Google, skill, settings, persistence, mobile and wire specs
under the [shared rollout](implementation-spec.md#contracts-and-rollout).
