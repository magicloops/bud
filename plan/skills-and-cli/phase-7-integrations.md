# Phase 7 · Connected accounts and public web research

[Parent plan](implementation-spec.md) · Requires phase 6

## Connected Google services

Map the currently supported [Google operations](../../service/src/google/google.spec.md)
to command groups and short skill descriptions. Start with read-only
calendar, Gmail and Drive tasks. Preserve command discovery, existing
account choices, grants, scopes and review cards. Avoid duplicating API
schemas in Markdown or requiring a model to discover the same action twice.

- Provide concise `--help`, bounded pagination and unambiguous account
  selection. A script can use the same commands as the agent. Reuse [6a's machine selection](phase-6a-authorization.md)
  for each approved account. Require the provider's own account permissions
  and scopes. Never return OAuth credentials.
- Keep Google's human-origin restriction. Reject delegated or automated
  turns when today's tool would be unavailable. Human origin alone does
  not prove approval for an individual effect.
- Preserve existing preparation and review for mutations. Bind decisions
  to exact account, destination, normalized inputs and immutable content
  including attachments. A changed file needs a new decision. Use provider
  reconciliation for an interrupted mutation.
- Retire `google_search_tools` and `google_call` after parity. Adding new
  provider operations is outside this migration.

## Public web

Replace `web_search` and `web_read` with a research skill and ordinary CLI
commands backed by the [retrieval service](../../service/src/web-retrieval/web-retrieval.spec.md).
Preserve source URLs, thread-scoped references, pagination, response sizes
and configuration gates. Keep users' authenticated browser sessions and
localhost outside the public research path.

## Exit evidence

Verify natural requests discover the right skill, including multiple
accounts, account removal, denied scopes, missing configuration, an
expired reference and another thread's reference. Check stable citations.
Confirm approvals cannot be replayed and a lost reply never causes a
duplicate external action. Update provider, retrieval, skill and UI specs.
