# Plan: Restrained initiative through iMessage

## Context
- Builds on [two-way iMessage](two-way-imessage.md), PR #191, and [Google importance](google-importance-threshold.md), PR #187.
- Existing [personal-data automations](../service/src/personal-data/personal-data.spec.md) already own standing-work approval, immutable revisions, schedules, pause/delete, durable deliveries and invocation leases. Extend that system.
- Related specs: [messaging](../service/src/messaging/messaging.spec.md), [Google](../service/src/google/google.spec.md), [database](../service/src/db/db.spec.md), [agent](../service/src/agent/agent.spec.md), [initiative](../service/src/initiative/initiative.spec.md).

## Objective
Approved Gmail/Calendar updates and opportunities supported by the user's Bud chats can lead to a useful message in their verified Text Bud conversation. Only actionable or time-sensitive Google updates pass the importance gate. A second judgment considers novelty, urgency, recent conversation and actual previous messages. No fixed notification cooldown governs that choice.

Users can request periodic reminders using existing schedule authoring and review. The default is restrained: avoid passive FYIs, resolved work, repeated reminders and unsolicited speculation. Explicit user settings win over adaptation. Pausing or disabling must stop pending notification sends as well as new work.

## Approach
- Reuse automation definitions/revisions, activation review, pause/delete, schedule rules, automation deliveries, admission and the invocation worker. Introduce only missing source cursor and evidence persistence; do not build another queue, memory database or scheduler.
- Add an explicit notification-only initiative variant with selected Google sources/accounts, optional owner-visible conversation context, a verified messaging destination and user guidance. Cloud-only execution uses a tool-free evaluator; ordinary automation tool authority stays unchanged.
- Google collectors use reviewed fixed endpoints and current account authorization. Initial activation/resume/reconnect silently establishes baselines. Persist observations before advancing cursors; recover stale Gmail history/Calendar sync tokens without a backlog flood. Previous Calendar snapshots support changes/cancellations and timezone-aware all-day events.
- Conversation evidence is owner-filtered, visible, undeleted human chat content. Exclude internal/subagent/initiative output from new opportunity triggers, and consider existing approved reminders before proposing another message. Context retrieval is replaceable by future shared memory.
- Keep background execution separate from the canonical phone chat so a waiting human approval does not block unrelated urgent judgments. Only selected messages enter Text Bud, and they remain model-visible for replies.
- Reuse the verified messaging outbox with explicit initiative authority. Recheck owner, live rule revision, source grant, verified connection and destination at enqueue and dispatch. Revoked/paused/deleted work cannot move to a replacement chat or phone.
- Agent judgment may defer until an evidence-backed useful moment or skip entirely. Polling/lease/backoff clocks are operational; they are not a forced gap between notifications.

## Ownership
Every browser request resolves Better Auth and checks cookie Origin for writes. Rule/source/evidence reads filter by owner in SQL; foreign IDs return 404. New rows include owner and tenant. Provider data and quoted conversation content cannot authorize new sources, change destinations or activate standing work. User activation uses the existing reviewed revision contract.

## Specs and contracts
- Update initiative, personal-data, agent, messaging, database/migrations, service and affected web specs.
- Generate and locally apply required schema migration on an isolated database; preserve historical migrations.
- Update the auth validation checklist for every new browser route and cross-user read.
- No daemon/WSS change. Broader autonomous data discovery and arbitrary location/contact trigger creation remain follow-up notes, not this implementation.

## Tests
Unit and real isolated PostgreSQL integration: two owners/multiple Google accounts; cold start/resume/reset; pagination/replay/restart; cancellation/tombstones/timezones; revoked grants and changed policy during fetch/model/enqueue/send; cross-chat isolation; user pause; repeated/resolved opportunities; two distinct urgent updates without a cooldown; canonical phone reply context; existing schedule reminders and human-only tool boundaries. Use synthetic provider/model fixtures and live synthetic model evaluations before any designated-phone smoke test. Record exact commands, failures and fixes.

## Rollout
Deploy prerequisite threshold and iMessage code, then the initiative migration and matching service/web. No production deployment or PR merge is part of this task. All three PR descriptions stay blank; provide proposed descriptions in chat. Add the user's requested notes as PR comments.
