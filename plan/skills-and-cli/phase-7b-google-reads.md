# Phase 7b · Google account selection and reads

[Phase 7](phase-7-integrations.md) · Requires [7a](phase-7a-google-authorization.md) · [Next · Writes](phase-7c-google-writes.md)

Implement the 7a account policy and selected read-only commands. A user should be
able to ask about a meeting, email or document without naming a tool.
A script should be able to pipe the same result into another program.

## Account access

1. Preserve [Google connection management](../../service/src/google/google.spec.md).
   Keep existing IDs, encrypted tokens, service access and revocations.
   Apply the agreed Bud and machine policy before exposing account metadata
   or records. Authenticate owner controls before SQL access. Stamp owner,
   tenant and decision actor, and add [multi-user tests](../init-auth/validation-checklist.md).
2. Offer concise account discovery and explicit selection by connection ID.
   Resolve an unambiguous account and report its identity. Ask when multiple
   accounts fit. Read each requested account separately for an explicit
   all-accounts task. Never retry with another identity.
3. Preserve targeted consent, Add account and reconnect. Request read-only
   scope for reads. Publish the service's access card even if stdout is
   redirected. Keep the signed-in chat link for mobile. After OAuth, wait
   for a new user message as today. A temporary refresh failure needs no
   new consent.
4. Require a running human invocation. Recheck effective scopes, service
   access, grant epoch and machine selection before each provider request
   and release. Reject idle, delegated, automated, stale and canceled calls.
   Keep token exchange, refresh and provider HTTP on the service.

## Command coverage

Proposed groups use `bud google` with account selection and `--json`.
Derive short help from the reviewed operations where practical. Reuse their
preparation, validation, transforms and error handling on the service.

| Catalog | Reads | Preserve |
| --- | --- | --- |
| [Calendar](../../service/src/google/calendar.ts) | List calendars, list events, get event, free/busy | Time zones, recurring instances, etags and partial availability errors |
| [Gmail](../../service/src/google/gmail.ts) | Search messages, get message or thread, list or get drafts, list labels | Omitted messages, truncation, thread IDs and attachment metadata |
| [Drive](../../service/src/google/drive.ts) | Search files, get metadata, read or export text | Shared drives, incomplete results, versions, MIME restrictions and first-sheet CSV |

Keep bounded pages and explicit continuation tokens. A partial preview
must be recognizable as incomplete and valid JSON. Test the encoded CLI
envelope against existing size limits. Treat returned content as untrusted.
Record attributable activity without copying queries or message bodies.

## Cutover and validation

Both Google model tools span reads and writes. Exercise the CLI and skills
against the current tools before switching the catalog. Preserve reads
needed to prepare writes. Apply the same account restrictions to every
still-exposed path. If that cannot be guaranteed, coordinate the public
switch with 7c. Remove the pair together after write parity.

Compare selected reads against the 13 existing reads using fixtures and
two accounts. Verify excluded operations stay unavailable. Test revoked scopes
during refresh and delivery, a changed default machine, quiet pipelines,
missing configuration, reconnect and an unsupported daemon. Verify
[7b evidence](validation-checklist.md#integrations--phase-7). Update the
Google, skills, settings, agent, CLI and applicable persistence and wire
specs in the [shared rollout](implementation-spec.md#contracts-and-rollout).
