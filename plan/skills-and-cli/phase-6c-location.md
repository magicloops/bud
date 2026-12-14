# Phase 6c · Location, visits and places

[Phase 6](phase-6-personal-data.md) · Requires [6b](phase-6b-contacts.md) · [Validation](validation-checklist.md#personal-data--phase-6)

Apply the [per-page checks](phase-6b-contacts.md#authorize-each-page) to
location. Ship reads independently of the saved-place write decision.

## Read from Bud

| Proposed command group | Existing operations | Required behavior |
| --- | --- | --- |
| `bud location` | `timeline_query`, `location_recent`, `location_visits` | Preserve time range, kind, ordering, freshness, accuracy, collection gaps, visit provenance and pagination. |
| `bud location context` | `location_context` | Require both Contacts and Location on this Bud and machine. Enforce both history limits and contact visibility. Record both sources under one request ID. |
| `bud places list` | `places_list` | Return only the owner's saved places under the location policy. Bound the response. |

Preserve [agent precision](../../service/src/personal-data/agent-queries.ts).
Check the history cutoff on derived results, linked visits and prior readings
as well as on explicit time windows. Describe how recent the evidence is.
A nearby venue is a candidate. A contact address alone establishes no visit.

Keep [app projections](../../service/src/personal-data/app-queries.ts)
independent. For a rounded key, test nested objects for precise coordinates,
street addresses, named places, earlier visits and raw recent readings.
Keep app operations within the approved API surface.

## Look up a place externally

Move `places_nearby` and `place_details` behind the places skill. Explain
what can be sent to Geoapify when configured. Preserve valid combinations of
latest fix, visit or coordinates, radius, configuration gates, quotas and
attribution. Check authority immediately before sending. Record the outbound
request even if the lookup fails or the result is withheld after revocation.
Keep coordinates, search text and provider credentials out of activity.

Apply the location switch to queued [visit naming](../../service/src/personal-data/visit-naming.ts)
and retries before new external requests. Test disabling the source while
work is queued and while an external request is in flight. Cancel pending
work and suppress late results. Already sent data cannot be recalled.

## Save a place

Today `places_create` writes under `location.read`. **Proposed default**
is a separate owner choice allowing this Bud to save places. Resolve this
policy before shipping the write command. Keep it off for existing read
grants and exclude automations unless the approved rule supports the write.
Apply the decision to every active agent path together.

Validate the owner, coordinates or authorized visit, history, name, note
and radius again at commit. Preserve agent attribution. Use one request ID
for the insert and outcome so a lost reply cannot create a second place.
An unknown outcome needs reconciliation. Keep the saved place visible and
editable by the owner.

## Exit evidence and retirement

Compare current and CLI results on synthetic tracks with gaps, stale fixes
and overlapping visits. Test cross-owner IDs, revoking either source on a
combined read, unavailable providers, quota exhaustion and duplicate writes.
Retire the listed read tools after parity. Retire `places_create` only after
its write checks pass. Follow the [family cutover](phase-6-personal-data.md#cutover-and-rollback).
