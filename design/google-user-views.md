# Google calendar and inbox views for the owner

**Future product idea.** No implementation or dependency in the Bud CLI
refactor. A user might open a calendar directly, or a Bud might suggest
opening next Tuesday's schedule. In both cases the signed-in app resolves
the viewer, authorizes the selected account and loads the view. A request
to present a date conveys no access to the appointments. Do not send
the rendered calendar or its contents back to the agent.

Consider a small presentation request with a date range and time zone.
Reuse the user's existing calendar selection or let them choose. Do not let
the request name an owner, supply a credential, choose an arbitrary URL,
or start OAuth automatically. A missing account or expired grant leaves
the choice to connect with the user. Independently opening the calendar
should work without any agent or connected machine.

## Account boundaries

| | Owner inbox and calendar | Bud task |
| --- | --- | --- |
| Initiator | Signed-in owner opens a view or opts into sync | Live human-origin invocation on an approved machine |
| Provider | Evaluate ordinary REST sync for independent, user-facing features | Google-hosted MCP via an isolated service client |
| Access | Explicit account, service, sync range and offline settings | Named Bud, approved grant, service, operation and active task |
| Storage | Encrypted, bounded view cache with freshness and removal controls | Task-scoped results and short-lived review state, minimal receipts |
| Offline | Show eligible cached items with last sync time while the cache is valid | Explain unavailability. Never answer from the owner's replica automatically |

A person can open yesterday's messages while their machine is offline.
If they choose **Ask Bud** on a thread, disclose the account and task,
resolve the selected item afresh via approved agent access and handle any
Google review. If authorization fails, leave the owner's view usable
subject to its own grant. Do not copy the thread from the cache into the
prompt or expose a sync or search endpoint to the CLI. Keep owner sessions,
approval UIs and caches out of agent-controlled browsers and terminals.

### A useful cache with its own lifecycle

1. Offer recent messages and a bounded calendar view first. Let users see
   the sync window, last successful refresh and offline availability. Make
   sync usable without a Bud or agent OAuth grant. Request only the scopes
   essential to that feature. Defer Drive caching until a concrete file UI
   and permitted use are established.
2. Follow [Gmail sync](https://developers.google.com/workspace/gmail/api/guides/sync)
   for recent items, lazy bodies, label changes and deletions. Save the
   history cursor after applying a batch. A history 404 requires resync.
   Follow [Calendar sync](https://developers.google.com/workspace/calendar/api/guides/sync)
   with consistent parameters, deleted events and the final page's sync
   token. On 410 invalidate the affected store before rebuilding. A cursor
   says what changed. It cannot extend a cache lifetime.
3. Scope content, encrypted indexes, cursors and pending jobs by owner,
   purpose, account, service and collection. Enforce origin cache directives,
   documented permissions, the user's range and a local expiry, whichever
   is stricter. When storage authority is unclear, fetch on demand. Do not
   infer an unlimited mirror from the sync guides. Honor access loss, user
   deletion and provider tombstones across search, notifications and devices.
4. Show independent controls for removing a Bud's permission, disconnecting
   the agent integration, clearing downloaded items, disabling sync and
   removing the entire account. Stop work and invalidate affected access
   immediately. Purge affected copies, including derived indexes, outstanding
   jobs and restored backups. Bound offline key validity and process deletion
   before displaying data on reconnect. Offline devices cannot acknowledge
   instant deletion. Disable offline storage where that guarantee is required.
5. Preserve an independent owner cache on agent disconnect **only** where
   its separate authorization, provenance and applicable terms establish
   that right. If a shared upstream grant is lost, invalidate both affected
   paths. Never relabel agent-derived copies as user sync records.

**Clarify with Google before relying on the distinction.** Does an
independently useful non-agent client within Bud qualify for direct sync?
What cache durations and offline behavior apply where headers are missing
or restrictive? Does removing the agent affect independently acquired copies
in the same product? Can explicitly selected cached content ever be used
in an agent task? What treatment applies to user-directed exports, derived
summaries, model processing, offline devices and backups? Record answers
per use case. A second OAuth client by itself answers none of these questions.

## Before building

With agent access disabled, open eligible cached mail and calendar items
offline. Test sync invalidation, expiry, cross-owner isolation, local
deletion and shared grant loss. Verify that a request to open a calendar
cannot read or refresh the owner's cache on behalf of the agent.

Revisit the [Workspace developer policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy),
[API terms](https://developers.google.com/terms) and
[agent addendum](https://workspace.google.com/terms/ai-tools/).
Separate OAuth client IDs in a project can still share
[revocation effects](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke).
These are open design questions, independent of any CLI delivery date.
