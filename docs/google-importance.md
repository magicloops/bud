# Google importance threshold

Bud can preview whether a Gmail message or Calendar change would deserve an
alert. This is a read-only evaluator on top of the multiple-account Google
integration, not an active inbox watcher. It does not send a push, SMS or iMessage.
The reusable evaluator is ready for a future change-ingestion worker.

## Policy

| Level | Meaning | Default decision |
|---|---|---|
| low | Routine receipt, marketing, newsletter or noise | Quiet |
| normal | Useful information without a substantial consequence or action | Quiet |
| high | A directly relevant consequential update or concrete action request | Would notify if actionable or time-sensitive |
| urgent | An immediate substantial consequence that cannot reasonably wait | Would notify if actionable or time-sensitive |

The default threshold is `high`. Preview requests can choose `normal`, `high` or
`urgent`; this changes that evaluation only and does not persist a user setting.
The model must also find the update directly relevant to this account owner and
classify its `attention` as `action_required` or `time_sensitive`. A useful or
consequential FYI with `attention:"none"` stays quiet at every threshold. An action
must still be required; optional purchases and already-resolved requests do not
qualify. Time sensitivity means noticing the update soon changes an outcome.
It returns a short factual summary and reason. An assertion of urgency in a
subject line is not sufficient. Provider text cannot select the threshold,
account, delivery destination or tools.

Spam, trash, drafts and outgoing-only mail are skipped before a model call.
Calendar updates require the previous provider snapshot to distinguish a move
or cancellation from a cosmetic or RSVP-only change. Confirmed ended and
declined events stay quiet. Missing context, unread attachment-only mail,
truncated bodies and missing all-day time zones yield `deferred` instead of
pretending the update is unimportant. A model timeout, unavailable provider or
invalid output also yields `deferred` with `notify:false` so an ingestion worker
can retry or request additional context.

An attachment pointer with a conventional signature is still incomplete. The
completeness check ignores that signature but preserves original body content
for assessment. Meaningful accompanying text can be assessed with an explicit
unread-attachment flag; the model cannot claim to have read the file.

## Preview API

`POST /api/google/importance/preview` resolves the signed-in viewer through
Better Auth. Cookie requests require a trusted Origin; normal bearer
authentication is also supported. Connection IDs are owner-checked in SQL
before Google is called. Requests read only the selected Google account's item.
The same grant and effective read permission are rechecked before the model
call and after it finishes, so a revoked or replaced grant withholds the result.
Responses are `Cache-Control: no-store`. One preview per user can run at a time
in each service process.

Example request body:

```json
{
  "connection_id": "<owned connection ID>",
  "service": "gmail",
  "message_id": "<Gmail message ID>",
  "threshold": "high"
}
```

A successful assessment returns `preview:true`, account and item attribution,
the threshold, `status:"classified"`, `importance`, `directly_relevant`, `attention`,
`notify`, `summary` and `reason`. `notify:true` means the item meets the threshold,
not that a notification has been sent. Skipped and deferred results include a
reason code and `notify:false`. Errors in ownership, permissions or Google reads
remain errors rather than low-importance decisions.

Calendar previews take `service:"calendar"`, `calendar_id`, `event_id` and
`change` (`created`, `updated` or `cancelled`; default `created`). A `created`
preview evaluates the current event as a new item. Browser callers cannot submit
a fabricated previous snapshot: `updated` and `cancelled` currently defer until
a trusted ingestion caller supplies that baseline. The internal evaluator
accepts a same-event previous provider snapshot. It does not store snapshots or
claim that an existing event was just created.

The service's configured default model is used, with no tools and bounded JSON
input/output. No new Google scope, package, database table or migration is needed.
Deploy the service on top of the matching Google multi-account version. There is
no web or daemon upgrade in this change.

## Evaluation

From `service/`:

```sh
pnpm exec node --import tsx --test src/google/importance*.test.ts
pnpm exec tsx scripts/evaluate-google-importance.ts --check-inputs
pnpm exec tsx scripts/evaluate-google-importance.ts
```

The last command requires the configured model provider. It classifies synthetic
examples of deadlines, security claims, travel disruptions, receipts, marketing,
prompt injection and calendar changes. It never reads Google or sends an alert.
The scenarios separately check necessary action with no deadline, time-sensitive
changes needing no response, resolved requests and unrelated shared events.
Assertions cover expected status and notification decisions plus the attention
category where unambiguous. An expected incomplete-attachment deferral passes;
an unexpected provider or assessment failure does not.
`GOOGLE_IMPORTANCE_MODEL` can select a registered model for this evaluation.
Fixture validation and mocked unit tests do not establish semantic accuracy;
review live scenario results before enabling delivery.

See the [implementation plan](../plan/google-importance-threshold.md). Provider
field contracts: [Gmail messages](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages)
and [Calendar events](https://developers.google.com/workspace/calendar/api/v3/reference/events).
