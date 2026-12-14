# Phase 6a · Authorization and consent

[Phase 6](phase-6-personal-data.md) · [Findings](phase-6-authorization-review.md) · [Reproduction notes](../../debug/personal-data-authorization-review.md)

Deliver the corrections first so current users benefit independently of
the CLI migration. This phase establishes the policy that 6b–6e consume.

## 6a.1 · Repair existing reads

Turn the three synthetic reproductions into permanent PostgreSQL tests.
Run them against the current behavior first.

| Observed behavior | Required change |
| --- | --- |
| A queued workout supplied workout and location evidence with both sources off. | Check the source switch before matching or selecting work, writing trigger messages, starting or resuming work and releasing new evidence. A grant version alone cannot detect a switch change. |
| A name excluded by the field grant could match an existing-contact proposal. | Reuse the [permitted contact fields](../../service/src/personal-data/contact-queries.ts) in agent selection, counts and the empty-result path. Preserve the owner's full browsing controls. |
| A batch of approved existing contacts supplied evidence without an access event. | Resolve both [bootstrap groups](../../service/src/personal-data/bootstrap-admission.ts) and regular deliveries when [recording evidence](../../service/src/personal-data/automation-contact-context.ts). Record actual counts and all contributing rules in the transaction that supplies evidence. Roll back on log failure. |

For a disabled trigger source, stop new work with an attributable outcome.
When only optional enrichment is disabled, omit it and its derived details.
A schedule without personal data can still run. Recheck already queued
messages before first model delivery. Previously delivered history remains.
Cover ordinary, grouped and existing-contact runs and both thread modes.

## 6a.2 · Scope consent to a Bud

Keep [source switches](../../service/src/personal-data/sources.ts) at account
level and phone collection controls independent. Retain the current
[agent policy](../../service/src/personal-data/grants.ts) as the maximum
for fields, health types and history. Introduce a versioned owner decision
per Bud and source, with a selection of current machine grants.

- **One machine.** Name the machine and include it in the Bud's Allow action.
  There is no second export decision.
- **Several machines.** Preselect the current default on a new request.
  Let the owner include others and edit the selection later. Reopening
  settings shows the saved choices.
- **No machine.** Explain how to connect one. Never interpret an empty
  selection as permission for a future machine.

Tie selections to the actual `bud_machine` grant. Delete the selection when
the grant goes away. A fresh grant with the same IDs starts unselected.
Reject stale approvals if a named grant was replaced while the card was
open. Verify the selected terminal's machine even if it differs from the
default. Changing the default, a clone, fork or delegated task gives no
additional access. Resolve the destination Bud's own policy on each call.

Update [settings](../../web/src/components/data-screen.tsx), chat context,
[source requests](../../service/src/personal-data/source-requests.ts) and
the corresponding mobile controls together. Show the Bud, source, limits,
machines, retention and shared-server implications. When enabling a source,
explain which existing permissions will become usable again. Treat a phone
permission response separately from confirmation of the Bud and machines.

Derive the owner from the signed-in viewer. Scope SQL to that owner and
resolve the Bud and each grant again on save. Stamp owner and tenant on
new records and the acting user on decisions. Record changes and reject
conflicting versions. Machine selection changes should invalidate affected
pending reads without bumping the account policy version for unrelated rules.

## 6a.3 · Migrate and enforce

1. Inventory existing grants, active automations and open reviews. Offer
   owners a single review of the affected Buds and machines. Preserve
   service behavior for domains awaiting cutover. No legacy grant alone
   authorizes a CLI read. An explicit restriction takes effect immediately
   across all live paths.
2. Apply the Bud decision to service tools and automation evidence as
   each family migrates. At cutover, an unreviewed grant no longer permits
   that family's agent reads or trigger evidence. Show affected owners
   which rules need review. Require machine selection for CLI delivery. Use
   [terminal authorization](../../service/src/agent/terminal-cli-store.ts)
   and [automation policy](../../service/src/personal-data/automation-policy.ts).
   Defer work that needs an unavailable machine within its deadline.
   Missing consent requires owner action. Preserve existing app policies.
3. Extend [access events](../../service/src/personal-data/access-log.ts)
   with a service-resolved request ID, channel, Bud, machine, invocation
   and terminal where applicable. Keep one row per source. Retain historical
   rows with unknown attribution. Provide enough context in the existing
   log to identify CLI reads from the first domain rollout.
4. Update the permission and [sharing dialogs](../../web/src/components/workbench/share-web-view-dialog.tsx)
   before enabling reads. Explain possible server access even without an
   app key. Surface existing shares when granting access. A machine and
   port alone cannot establish which process issued a terminal request.

## Exit evidence

Run the [6a checks](validation-checklist.md#personal-data--phase-6) on new
and populated databases. Include an older phone response, stale review,
revocation during a read and a pre-existing automation. Update data, agent,
machine, database, migration and client specs and the multi-user checklist.

## Implementation and handoff

Implemented in the service, web and sibling `bud-mobile` checkout. The three
[regressions](../../debug/phase-6a-validation.md) were reproduced before
the fixes. See [service policy](../../service/src/personal-data/personal-data.spec.md#bud-and-machine-consent)
for the API and transaction boundaries.

1. Stop older workers before accepting new decisions. Apply
   [0096_bud_data_access.sql](../../service/drizzle/migrations/0096_bud_data_access.sql)
   with the service migrations. A local `pnpm db:push` also seeds existing
   Buds once. Existing app credentials and share URLs are untouched.
2. Deploy the Phase 6a service and workers together, then web and the matching
   iOS build. Older bodyless Allow requests fail closed. A phone response
   can still answer an existing request without creating permissions.
   Roll back only to a service that enforces the saved decisions.
3. Review version-zero entries in Data sources. They preserve service
   access only for the original Bud and source. Any explicit restriction
   takes effect immediately. No new daemon capability, CLI command, WSS
   or SSE event ships here.
4. At each family cutover remove it from `serviceOnly` in
   [bud-access.ts](../../service/src/personal-data/bud-access.ts). Recheck
   `TerminalCliStore.dataAuthority` for every page before release. Until then
   the existing automation preflight still waits for a machine when all
   granted machines are offline. For CLI-dependent rules check specifically
   for an online selected machine within the start deadline. Keep missing
   consent distinct from temporary unavailability.
