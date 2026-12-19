# Personal data authorization before Phase 6

Review of `0c4c542` · [Phase 6](phase-6-personal-data.md) ·
[Local evidence](../../debug/personal-data-authorization-review.md)

## Recommendation

Give a Bud permission to read a source during its active turns. When it has
one machine, include that machine in the same owner decision. Let the user
approve a particular application separately for ongoing use through the API
or CLI. Keep normal terminal history and files useful. Revocation stops new
reads and leaves previously delivered copies in place.

The main design choice is **who receives the grant**. Today one setting covers
every Bud belonging to an owner. Applying it to every terminal would include
future Buds and machines, including machines assigned by another agent.
I recommend retaining the account's limits and recording which Buds and
machine grants the owner included. This replaces the earlier proposal for a
separate local export prompt on every single-machine setup. It is a design
recommendation. This review changes no deployed permissions.

## What already works

| Path | Effective authority today |
| --- | --- |
| Owner and phone | [Owner routes](../../service/src/personal-data/routes.ts) use the signed-in viewer. [Source switches](../../service/src/personal-data/sources.ts) control ingestion and direct agent and app reads. Turning a switch off retains stored records, permissions and the owner's ability to browse. Phone collection permission is separate. |
| Agent | [DataGrants](../../service/src/personal-data/grants.ts) stores one versioned policy per owner. [Agent queries](../../service/src/personal-data/agent-queries.ts) check the source and grant before and after reads. They enforce scopes, permitted contact fields, health types and history. Agent location uses collected precision. A contact's location context needs both scopes. |
| Automation | [Automation policy](../../service/src/personal-data/automation-policy.ts) checks the immutable rule revision, target, grant version, scopes, history and evidence. [Terminal authorization](../../service/src/agent/terminal-cli-store.ts) already checks the current transport, live shell, machine grant, thread, generation and invocation lease. Existing-thread runs use the thread's persistent shells. |
| App | [AppKeys](../../service/src/personal-data/app-keys.ts) uses an owner-approved request, encrypted setup and a separate backend credential. [App reads](../../service/src/personal-data/app-queries.ts) check the current site, grant, key, source, fields, precision, health types and history. An installed key works independently of agent turns and agent data grants. |
| Activity | [AccessLog](../../service/src/personal-data/access-log.ts) records metadata per source. Direct reads require a successful log write before release. [Data sources](../../web/src/components/data-sources.tsx) shows recent readers, individual reads and permission changes. [App permissions](../../web/src/components/app-data-permissions.tsx) lists requests, status, last use and revocation. |

## Findings to address first

1. **Disabled sources can still supply automation data.** Reproduced with
   Health and Location switched off after matching. The normal source checks
   denied both. [Admission](../../service/src/personal-data/automation-admission.ts#L177)
   still wrote workout details and [first-start evidence](../../service/src/personal-data/automation-workout-context.ts#L30)
   included the workout and a location reading. Source changes leave the grant
   version intact. Check required sources before selecting work, writing
   inputs, assembling evidence and resuming. Omit optional location enrichment
   when it is off. Recheck at delivery. Decide whether disabling Location
   should also stop pending [Geoapify lookups](../../service/src/personal-data/visit-naming.ts#L30).
   I recommend stopping new outbound requests. This last path was reviewed
   statically.
2. **An existing-contact proposal can match excluded fields.** With only
   organization allowed, a name search returned zero direct results and one
   proposed member. The [selection query](../../service/src/personal-data/automation-bootstrap.ts#L187)
   searches raw fields. The approved record itself was correctly filtered.
   Reuse the [contact search projection](../../service/src/personal-data/contact-queries.ts#L13)
   for agent-initiated selections, including the zero-match outcome. Preserve
   full first-party browsing for the owner.
3. **An approved batch of existing contacts can leave no read event.**
   Reproduced with a one-contact group. [Evidence](../../service/src/personal-data/automation-contact-context.ts#L26)
   can come from a bootstrap group, while attribution queries only regular
   deliveries. Resolve both paths and log actual counts in the transaction.
   For grouped runs retain all contributing rules. A single first rule
   cannot fully explain the work.
4. **The current share warning covers app keys.** [Sharing](../../service/src/proxy/proxied-site-share.ts#L176)
   checks keys across web views on the same machine and port. Approving a
   new key pauses existing links. A server running in a Bud terminal could
   also request data under the active turn once CLI reads ship. That path
   has no app key to enumerate. Tell the owner about this on the permission
   and sharing screens, including when an existing link predates consent.
   A guest receives no direct Bud permission. A server decides what it returns.

## Proposed access rules

**Consent.** Keep the source switch as an account control. Scope the agent
decision to the selected Bud and source, with the account's existing field,
health and history limits as ceilings. Update both [settings](../../web/src/components/data-screen.tsx#L204)
and [in-chat approval](../../service/src/personal-data/source-requests.ts#L166),
including the mobile client. Today the latter enables the account source
and adds an owner-wide scope.

- With one machine, show its name on the Allow button or card. With several,
  preselect the default and let the user include others in the same decision.
  Store stable machine selections tied to the actual grant. Adding a machine,
  promoting a replacement default, regranting a removed machine, cloning a
  Bud or delegating work must never silently expand that selection.
- Preserve existing agent behavior until each domain cuts over. For existing
  account-wide permissions, offer one review listing the affected Buds and
  machines before enabling direct CLI reads. Leave existing app approvals
  intact. A machine-only edit should not invalidate unrelated automation
  revisions through the owner-wide grant version.
- These controls govern new service reads. An agent that already has data
  can copy it to another reachable machine, thread or mirrored skill.
  A shared OS account also allows local programs to share files. Avoid
  claiming isolation between machines or apps on the strength of CLI checks.

**Lifetime.** For each page, derive the Bud and machine from the verified
terminal and require a live running invocation. Deny idle, parked, canceled
and stale requests. Restrict automations to the intersection of the current
grant and approved rule. A missing automation policy must deny access.
Recheck immediately before release, even when a worker and gateway are
separate. A surviving process can make a fresh call during a later turn in
that thread. The service can identify the turn and terminal, but cannot
infer which local program the user intended to authorize.

**Application access.** Use one app permission model for API clients and
an explicit app mode in the CLI. The CLI should use the configured app
credential and stay within that policy even during a more privileged Bud
turn. Never fall back between identities. Keep secrets out of command
arguments, stdout and receipts. Require an owner decision for new or
expanded access. Continue to support ordinary externally managed servers.

Today's [app contract](../../service/src/personal-data/app-key-contracts.ts#L40)
requires a web view. A scheduled script without a site needs a separately
identified installation and visible revocation. The existing bearer key
identifies the credential used. Its site and machine describe the approved
destination, without proving the calling process or physical host. A removed
machine grant currently blocks reads and [regranting restores them](../../service/src/personal-data/app-keys.test.ts#L162)
if the key and site remain valid. Distinguish blocked from revoked in the UI.

**Retention and activity.** Let scripts redirect records to files or pipes
and print aggregates. Printed output can remain in local and service
terminal history, transcripts and model input. Keep values, search strings,
keys and raw command lines out of receipts, diagnostic logs and access
events. Keep personal records out of reusable skill source since the
[mirror](../../service/src/bud-content/mirror.ts#L131) distributes it to all
granted machines.

Extend `/data` with a per-app activity link, source and time filters,
Bud, machine, thread or automation, request ID, API or CLI, operation,
count, outcome and a revoke action. Show the existing `while_shared`
indicator as “A share link was active”. It cannot establish who saw the
result. Group multi-source reads by request ID while retaining per-source
entries. Distinguish approval requests from actual reads. Report attempts
and denials when the caller can be attributed. Today some validation and
authentication failures occur before the [app log call](../../service/src/personal-data/app-queries.ts#L44).

## First implementation slice

Fix the three reproduced issues with permanent regression tests. Then
exercise read-only contacts on synthetic records through the existing CLI
authorization and shared query policy. Test two Buds sharing a machine,
an added machine, a changed default, consent during a pending request,
revocation mid-page, a persistent background process, independent app
credentials and a shared development server.

Budget serialized responses before delivery. [Contacts](../../service/src/personal-data/contact-queries.ts#L76)
allows 512 KiB per page and the [CLI](../../bud/src/cli.rs#L22) accepts
256 KiB for the whole response. Select complete records that fit, issue a
cursor for the remainder and handle a single oversized record explicitly.
Apply shared limits across parallel calls. Keep `places_create` out of a
read-only migration. It writes a saved place under the current location
read scope and needs a deliberate write policy.
