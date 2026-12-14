# Phase 6d · Workouts and sleep

[Phase 6](phase-6-personal-data.md) · Requires [6b](phase-6b-contacts.md) and [6c](phase-6c-location.md) · [Validation](validation-checklist.md#personal-data--phase-6)

Demonstrate a local comparison across dates that prints only an aggregate.
Keep the owner's choice to store or display the underlying records.

## Read and aggregate

- Apply [per-page authorization](phase-6b-contacts.md#authorize-each-page)
  to Health. Check the selected type independently for each operation.
  Preserve the [health queries](../../service/src/personal-data/health.ts)
  and grant history limits, including windows spanning a cutoff.
- Map `health_workouts` to `bud health workouts`. Preserve date interval,
  activity filter, order and cursor. Handle corrections and deletions.
- Map `health_sleep` to `bud health sleep`. Preserve time zone, overnight
  sessions, calendar-day boundaries and coverage. Bound large intervals
  without splitting a session into duplicate contributions.
- Ship a health skill that pipes approved pages to a local script, checks
  every exit status and handles missing days explicitly. Compare two
  complete periods. Show coverage alongside the result. A gap in collection
  gives no evidence of inactivity. Abort or label a partial comparison on
  interruption or denial.

## Automation evidence

Retest [workout evidence](../../service/src/personal-data/automation-workout-context.ts)
from 6a with the CLI. Require the correct workout permission before trigger
delivery and a live authorized turn before further reads. Optional location
evidence needs its own current authorization and history checks. Omit
derived place details when location access is unavailable. Verify both
thread modes and a resumed run. A workout trigger alone grants no sleep
or location access.

## Exit evidence and retirement

Use workouts-only, sleep-only and combined grants. Compare results to the
current tools across daylight saving changes, missing samples, corrections,
empty windows and exact history boundaries. Disable Health after matching
and revoke one type mid-read. Check for withheld results and attributable
outcomes. Verify that only the aggregate enters terminal and model history
in the pipeline example and that raw records stay out of receipts and logs.

Retire both tools after parity under the [family cutover](phase-6-personal-data.md#cutover-and-rollback).
Keep application access independent and rerun the matrix with the
[app API and CLI](phase-6e-applications.md).
