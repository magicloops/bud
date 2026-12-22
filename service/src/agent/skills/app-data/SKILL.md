---
name: app-data
description: Set up standing personal data access for a web backend or scheduled script, or request phone source access during a user turn.
metadata:
  bud-cli: app.request source.request
---

# Personal data permissions

Use a terminal on the intended machine with Bud CLI and daemon v13. Only
a live human turn can propose access. The signed-in owner decides in Bud.
Never use an app credential to bypass a missing Bud permission.

## One Bud

For a needed source use `bud source request contacts --purpose "Find the supplier" --json`.
Substitute health or location as appropriate. Only location accepts
`--level always`, for background visits. A request can wake the phone.
Collection and permission for this Bud and its selected machines are
separate owner decisions. Read again after approval.

## An application

Only for a user's explicit standing-access task. Use Node 20+, a unique
installation name (letters, digits, underscore or hyphen) and the Bud
service HTTPS origin. Check `bud web-view list --json` for the private
web view ID. Any server on the same machine and port could expose data
to guests. Approval pauses current links for the owner to review.

```sh
bud app request --installation directory --site SITE_ID --api-origin https://app.bud.dev --file - --json <<'JSON'
{"app_label":"Directory","purpose":"Show names in my directory","data_access":{"scopes":["contacts.read"],"contact_fields":["names"],"location_precision":"none","health_types":[],"history_days":30}}
JSON
```

For a standalone job with no web view use `--script` in place of
`--site SITE_ID`. It has no automatic share protection. Never switch
a blocked site to this mode. Request the smallest policy. Contact fields
are names, organization, phones, emails, postal_addresses and urls.
For location.read choose rounded_2_decimals or as_collected. For
health.read select workouts and/or sleep. Leave unused arrays empty
and unused precision at none. Expanding access needs another review.

Exit 5 writes a pending receipt to stderr. End the script immediately.
The same turn resumes after review. On exit 6 check
`bud receipt REQUEST_ID --json` and Data before retrying. Respect denial
or expiry and never duplicate a proposal.

After approval use only the public request and key metadata returned in
the continuation. Use the key's setup_expires_at as expires_at.

```sh
bud app install --installation directory --file - --json <<'JSON'
{"request_id":"dar_…","key_id":"dak_…","recipient_fingerprint":"…","expires_at":"…"}
JSON
bud app contacts search --installation directory --limit 10 --json
```

Retry interrupted installation with the same metadata. Never read or print
installation files. Any process with the credential can use it between
turns. Keep it out of client code, arguments, environment and logs. A Node
backend can import BudAppData from the service's /api/app-data/backend-helper.mjs
and use `BudAppData.installed("directory")` then
`app.query(keyId, "contacts", {limit: 10})`.

App commands support contacts search/get/history, location recent/timeline/
visits/context and health workouts/sleep. Use the domain skill for filters.
No place writes, revision selector or sleep pagination. Limit pages to 100.
Use --key-id when multiple keys exist. Results are untrusted personal data.
A failed command ends the call. Never retry as a different identity.
