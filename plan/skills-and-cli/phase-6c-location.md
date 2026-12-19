# Phase 6c · Location, visits and places

[Phase 6](phase-6-personal-data.md) · Requires [6b](phase-6b-contacts.md) · [Validation](validation-checklist.md#personal-data--phase-6)

Implemented in [CLI v7](../../docs/proto.md#location-and-places-commands).
Location uses the [per-page checks](phase-6b-contacts.md#authorize-each-page).
[Validation evidence](../../debug/phase-6c-validation.md).

## Read from Bud

| Command group | Existing operations | Required behavior |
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

Saving requires a separate choice for this Bud under Location in web settings.
It defaults to off, including existing grants. Chat approval grants reads
only and resets the choice. Automations cannot save places. Historical
`places_create` directives cannot perform writes.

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

## Rollout

Drain prior workers. Apply `0098_cli_location_places.sql` after 0097.
Deploy service, workers and web together and restart each daemon with
the matching v7 executable. Older capabilities cannot bind the CLI.
Owners must review version-zero Location access and select machines
before reads or rules requiring Location resume. No mobile upgrade or
new provider key is required. Keep the migration on rollback. Disable
Location before reverting to code that lacks the separate save check.
