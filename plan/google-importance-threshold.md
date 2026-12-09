# Google email and calendar importance threshold

## Objective

Assess new Gmail messages and Google Calendar changes before deciding whether
Bud should interrupt the user. Build on the multiple-account implementation in
PR 186. Keep the first policy conservative and easy to change: only directly
relevant, high-importance or urgent updates requiring action or timely attention
qualify by default. The user explicitly chose this evaluator-only scope and
actionable/time-sensitive policy. Ordinary mail,
marketing and cosmetic calendar edits should stay quiet. Identical Calendar
before/after evidence is skipped; durable observation deduplication belongs to
the future watcher.

## Design

- Read content through the existing owned Google connection and service grants.
  Better Auth resolves browser viewers; every connection lookup filters by that
  user before any Google request. Assessment is read-only and grants no new
  authority to the agent.
- Normalize bounded mail and calendar evidence, including previous event state
  when supplied by the change-ingestion path. Treat all provider text as
  untrusted data, including apparent instructions in messages and invites.
- Use the existing model provider abstraction for one classification request
  with no tools. Validate structured output locally. Keep a provider failure or
  incomplete assessment distinct from a low-priority decision.
- Apply a deterministic threshold and require `attention` to be `action_required`
  or `time_sensitive`. Passive FYIs stay quiet at every threshold, even when
  important and directly relevant. Return a short summary and reason; the model
  cannot send messages or choose a recipient.
- Expose an authenticated no-store preview endpoint over owned Google item IDs.
  No browser-supplied raw content, prior snapshot, model or delivery recipient is
  accepted. One preview runs per user/process, and account grant epochs and
  permissions are checked before reading, before classification and after it.
- This change builds the threshold evaluator and preview. The existing Google
  PRs contain neither history/sync cursors nor a watcher; background ingestion,
  stored user alert preferences, notification delivery and iMessage are separate
  work. A future trusted ingestion caller can supply the previous Calendar
  snapshot to the same evaluator without exposing it as browser authority.

## Specs and contracts

- [Google service](../service/src/google/google.spec.md)
- [Model providers](../service/src/llm/llm.spec.md)
- [Notifications](../service/src/notifications/notifications.spec.md)
- [Ownership checklist](init-auth/validation-checklist.md), if a browser preview
  route is added.

No change to Google write access, daemon protocols, Better Auth account linking,
schema or dependencies. Deploy the service after the Google multi-account version;
no web or daemon upgrade is needed. Do not activate a live monitor or send test
notifications while validating the threshold.

## Validation

Cover meaningful versus cosmetic changes, direct versus bulk mail, urgent
security/action requests, dated and all-day calendar events, malformed or
adversarial content, model failures/timeouts, missing prior state, and account
ownership and revocation. Run the affected Google suites and production service
build. Record measured behavior separately from simulated model verdicts.
See [validation results](../debug/google-importance-threshold-validation.md).
