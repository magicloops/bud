# Phase 7c · Google mutations and recovery

[Phase 7](phase-7-integrations.md) · Requires [7a](phase-7a-google-authorization.md) and [7b](phase-7b-google-reads.md)

Apply the 7a policy to the 21 existing mutations. Expose only the selected
operations and verify the service refuses the rest.
Keep provider preparation and dispatch in the service. The proposed
per-action review below adds a decision distinct from OAuth consent.

## What must be preserved

| Catalog | Mutations | Inputs and provider safeguards |
| --- | --- | --- |
| [Calendar](../../service/src/google/calendar.ts) | Create, update, delete events | Calendar, series or instance, time zone, attendees and notifications. Keep deterministic create IDs and conditional etags for edits and deletes. |
| [Gmail](../../service/src/google/gmail.ts) | Send or reply, create, replace, send or delete drafts, create, update or delete labels, modify, trash or restore messages | Account, recipients, threading headers, body, draft contents and label changes. Preserve server-built MIME and validation. |
| [Drive](../../service/src/google/drive.ts) | Create folder, upload, update, copy, move, trash or restore | Parent IDs, file ID, metadata, exact bytes and conversion options. Keep the 24,000-byte decoded upload limit, version preflight and shared file lease. |

Do not add attachment sending or downloading, new Drive sharing operations
or new provider scopes. Inspect mutable references such as existing drafts.
Identify what can change between preflight and dispatch. Drive's version
check cannot exclude all concurrent edits from other clients.

## Prepare, decide and dispatch

1. Parse typed arguments and bounded stdin. Allocate one durable child action
   per request. Normalize and validate with the existing service catalog.
   Capture immutable upload bytes before review. Never reread a local path
   after approval. Protect staged content and define its cleanup lifetime.
2. For a reviewed action, show the owner the account, exact target, effect,
   content and relevant preconditions. Bind the decision to the normalized
   request, content digest, grant version, originating invocation and expiry.
   Changed inputs require another decision. If exact approved contents
   cannot be established, withhold dispatch and document the limitation.
3. Use the [durable wait](phase-6e-applications.md#6e2--owner-decisions-and-shared-sites).
   Exit 5 with a safe receipt on stderr. Only the signed-in owner can decide.
   Revalidate the proposal and current grants before consuming the decision
   once. Resume the original invocation, without rerunning the shell pipeline.
   Decline, cancellation, expiry or stale approval must have no effect.
4. Recheck the human invocation, scopes, grant epoch and preconditions at
   dispatch. Keep network calls outside transactions. Record whether the
   provider request actually started. Preserve definite rejection handling
   and the existing single refresh after an explicit provider 401.

## An uncertain write

Return exit 6 for an unknown outcome. Preserve the unresolved intent and
stop further dependent work. Query the receipt first. Reconcile against
the provider where possible, using the Calendar event ID, Gmail Message-ID
or Drive metadata. A Gmail Message-ID cannot guarantee deduplication.
When evidence is inconclusive, keep the action in review. Never resend
because a process exited, a worker restarted or a receipt was lost.

## Exit evidence and removal

Use synthetic responses for every supported mutation. Test changed recipients, draft
edits, stale etags and versions, altered upload content, duplicate decisions,
account removal, competing workers and failures on either side of dispatch.
Verify one effect or an explicit unresolved outcome across retries.

After [7c validation](validation-checklist.md#integrations--phase-7), retire
`google_search_tools` and `google_call` from live catalogs, prompting and
dispatch. Preserve old transcripts, access cards and recovery. Update the
[Google spec](../../service/src/google/google.spec.md), [user documentation](../../docs/google-services.md),
agent, skill, approval UI and [shared contracts](implementation-spec.md#contracts-and-rollout).
