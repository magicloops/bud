# Phase 6 · Personal data in local workflows

[Parent plan](implementation-spec.md) · Requires phases 4 and 5

## Decide the export boundary first

A Bud terminal may include a development server reachable through a shared
link. Every program in that terminal can request the same permitted data.
Before sending real records, decide how owners authorize disclosure to a
specific machine, what they are told about retained output and how they can
revoke it. Proposed default is explicit owner permission for local export
within the current data grant and source limits. A prior service-only grant
should never silently widen access.

Document which records may enter shell output, the terminal ring, service
history, model inputs, diagnostics and user-created files. Keep payloads
out of audit and debug logs. Prefer scoped summaries, bounded pages and
pipes. Provide a secure temporary-file example with cleanup. Explain that
a script controls its own files and that revocation cannot erase exports.

## Migrate by domain

1. Start with synthetic contacts and read-only search, get and history.
   Prove account scoping, consent and useful machine-readable errors.
2. Add location, timeline, visits and places. Separate reads and writes.
   Preserve precision, time windows, source selection and applicable limits.
3. Add workouts and sleep. Demonstrate a local comparison across dates with
   only the resulting aggregate printed to the terminal.
4. Move data-source requests and app data access requests through phase 4
   continuation handling. Keep the app's identity, site binding, key
   delivery and revocation separate. Never print a key or allow a script to
   approve itself. Do not change existing app data grants during cutover.

Reuse [personal data operations](../../service/src/personal-data/personal-data.spec.md)
and current automation ceilings. Each read checks current scope, history,
grant version and automation evidence before release. Apply limits across
pages and parallel requests. When interactive permission is unavailable,
return a denial. Missing or stale context never grants unrestricted access.

## Exit evidence

Exercise two owners, two Buds on one host, a second machine, a revoked
source, a reduced history limit, cancellation mid-page and a pre-existing
automation. Confirm the approved local analysis works, access stops on
revocation, secrets stay out of CLI responses and a guest has no direct
data endpoint. Test and disclose the consequence of a server invoking the
CLI in the same authorized terminal. Migrate one family at a time after
export review. Update data, app access, automation and audit specs.
