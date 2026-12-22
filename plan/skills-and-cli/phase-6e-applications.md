# Phase 6e · Application access and activity

[Phase 6](phase-6-personal-data.md) · Build on [6a](phase-6a-authorization.md) · [Validation](validation-checklist.md#personal-data--phase-6)

**Implemented** · [CLI v13](../../docs/proto.md#permission-commands) ·
[App setup](../../service/src/agent/skills/app-data/SKILL.md) ·
[Validation notes](../../debug/phase-6e-validation.md)

Deploy migration `0100_app_installations.sql` first. Drain active tool calls
and coordinate service and workers. Pending reviews retain their existing
continuation rows. Deploy web and rebuilt iOS controls before upgrading
daemon machines and the CLI together. App commands require Node 20+.
No new site, key or mobile data migration is needed. Keep the database
migration and owner controls on rollback. Older services cannot serve
standalone installations.

Let an owner approve a particular installation to read data between turns,
inspect its requests and stop access. Keep ordinary externally managed
servers working. Complete the API and CLI checks for each migrated domain
before retiring the two permission tools.

## 6e.1 · One installation policy for API and CLI

Extend [AppKeys](../../service/src/personal-data/app-keys.ts) and the
[app API](../../service/src/personal-data/app-key-routes.ts). A standing
grant has an owner, installation identity, approved destination, policy
version, sources, fields, precision, health types and history. Check the
credential, current bindings, source switches and policy on each request
and before release. Enforce the same limits across API and CLI calls.
Keep the grant independent of the Bud's turn and personal data permission.

| Installation | Required binding |
| --- | --- |
| Web backend | Keep the owner's enabled, unexpired private web view, requesting Bud and granted machine. Preserve existing IDs, keys and links. No certificate enrollment or daemon-managed launch is required. |
| Script or job without a web view | Identify a named installation with its own public key, Bud and granted machine. Show that it has no site binding or automatic share protection. Require its own review and revocation. Never convert a blocked site grant into this kind. |

Use an explicit command such as `bud app contacts search --installation NAME`.
The CLI uses the installed credential against the same app API, even in
a Bud terminal. It can run outside a terminal and has only the app API's
operations. Ordinary `bud contacts search` always uses the live Bud path.
A failure in either mode ends the call. Never select another identity
automatically.

Reuse the [backend helper's setup](../../service/src/personal-data/app-key-backend.mjs)
with encrypted delivery, origin binding, owner-only local storage and
recoverable acknowledgement. Keep private material out of arguments,
environment variables, browser code, skill source, receipts, logs and
terminal streams. A bearer credential identifies the installation whose
key was used. It cannot prove the caller's physical machine or process.
Any local program able to read that credential can exercise its permissions.

Distinguish a blocked binding or disabled source from permanent revocation.
Preserve [existing key behavior](../../service/src/personal-data/app-keys.test.ts)
when a machine grant is restored. Show what becomes usable again. Revoked
credentials stay invalid after regrant, reconnect or source reactivation.

## 6e.2 · Owner decisions and shared sites

Move `data_source_request` and `data_request_api_key` to typed commands
using the [durable continuation](phase-4-browser.md). Only an eligible
live interactive turn may request access. A script, agent or app credential
cannot approve it. Preserve the [source request](../../service/src/personal-data/source-requests.ts)
flow for phone permission and the separate Bud decision from 6a.

1. Persist the exact requester, destination, installation public key where
   relevant, requested policy, versions and expiry. Show new or expanded
   permissions to the owner. Changing inputs requires a new decision.
2. Resolve the signed-in owner, Bud, machine and installation again at
   decision time. For a web backend, show affected links on the same
   machine and port across aliases. Preserve [share suspension](../../service/src/proxy/proxied-site-share.ts)
   in the approval transaction. If the reviewed link set changed, refresh
   the review. Keep any later sharing decision explicit.
3. Return a safe receipt on stderr with exit 5 while pending. Resume the
   original invocation once after a decision. A lost reply with uncertain
   outcome uses exit 6 and reconciliation. Test denial, expiry, stop,
   duplicate decisions, changed bindings, restart and interrupted install.
   A receipt never contains a credential or personal records.

Keep the general shared-server warning from 6a. Neither a guest link nor
an app name gives direct access to personal data. A server can still
return records it holds or requests. A script credential cannot be reliably
associated with a specific listening port.

## 6e.3 · Show permission requests and data activity

Extend the existing [Data screen](../../web/src/components/data-screen.tsx),
[app permissions](../../web/src/components/app-data-permissions.tsx) and
[activity list](../../web/src/components/data-sources.tsx). Keep the typed
[client mapping](../../web/src/lib/data-sources.ts) and mobile views aligned.

- Separate requests for permission, owner decisions and actual data
  requests. Show pending, denied, active, blocked and revoked access with
  effective limits, last use and a revoke action. Link each app to its
  filtered history. Allow source, caller, time and outcome filters.
- Show when, actor, operation, request ID, applicable policy version,
  window, result count and outcome. Group multi-source rows by request ID.
  Show Bud, machine, thread, invocation and automation rules when known.
  Distinguish an approved installation destination from a verified terminal.
  A client-reported app CLI or API label is informational.
- Preserve `while_shared` as “A share link was active”. This cannot
  establish who saw a result. Show unknown historical fields honestly.
  Log attributable denials and validation failures without recording
  query values or secrets. Never attribute an invalid key by its claimed ID.
- Scope lists, filters, details, revocation and any event replay to the
  authenticated owner in SQL. Stamp owner, tenant and decision actor.
  For browser routes return 401 when signed out and 404 for another
  owner's resources. Keep app API authentication separate.

## Exit evidence and retirement

Exercise both installation types against all three domains with the agent
idle, running with broader permissions and canceled. Verify independent
Bud and app revocation, shared-site races, blocked and restored bindings,
permanent revocation, cross-owner isolation and dashboard counts for quiet
pipelines and rejected calls. Include pre-migration installations.

Follow the [family cutover](phase-6-personal-data.md#cutover-and-rollback).
Build 6e.1 and 6e.2 alongside 6e.3. Ship owner visibility and revocation
before enabling new installation types.
Drain or resume existing reviews before retiring the permission tools.
Update the app helper, API, proxy, approval, activity and client contracts.
