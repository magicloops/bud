# Debug: Phone reminder execution behind a human approval

## Environment
Local service branch `prashanth/budinitiative`; isolated loopback PostgreSQL and
synthetic model/messaging transports for automated validation. No provider writes.

## Reproduction and observed behavior
1. A human turn in Text Bud reaches `waiting_for_user` and reserves that thread.
2. A saved schedule with an explicit iMessage destination also names Text Bud as
   its existing-thread target.
3. Admission puts the reminder invocation into the same thread queue, so its
   independent notification cannot run until the human approval is resolved.

Initiative rules already use one unlisted execution thread per rule. The current
admission condition applies this isolation only to the initiative trigger;
schedule notifications still follow the ordinary target queue. Dispatch policy
also equates an existing target with the invocation thread.

## Intended fix
All explicitly approved notification-only definitions use the existing owned
`automation.execution_thread_id` pointer. Reuse an unlisted live thread on the
same Bud or create one under the existing owner lock. The approved phone chat
remains the canonical transcript/delivery destination; the origin chat supplies
only approved context. Ordinary tool-bearing rules keep their original targets.
Reauthorization requires the internal thread pointer, owner, Bud and visibility.
Stored schedule definitions remain valid without schema changes. Already-admitted
old phone-thread jobs fail closed; they are not moved or replayed automatically.

## Validation plan
Use real admission and invocation claiming to prove a waiting human approval
remains untouched while the reminder starts in its internal queue. Verify internal
thread reuse, ordinary schedule blocking, and pointer/visibility/ownership loss
before execution and provider dispatch. Update personal-data/initiative specs.

## Results
`DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_schema_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/initiative/repository.test.ts src/initiative/executor.test.ts` passed **21/21**. The regression uses real human admission, `parkQuestion`, automation activation/admission and `InvocationWorker`, with only model/provider transport injected. Two reminder occurrences succeed in one internal thread and deliver to Text Bud while the human question and ordinary schedule remain waiting. Separate checks reject changed execution pointers and listed execution chats before model or provider work.

`DOTENV_CONFIG_PATH=/dev/null pnpm exec tsc --noEmit --pretty false` passed. No schema change, provider write or live approval mutation was required.

The same isolated database/environment with
`pnpm exec node --import tsx --test --test-concurrency=1 src/personal-data/automations.test.ts src/personal-data/automation-grouping.test.ts src/personal-data/automation-model.test.ts src/personal-data/automation-scheduler.test.ts src/personal-data/automation-worker.test.ts`
passed **9/9**, retaining ordinary target queues, grouped location behavior, model
inheritance, scheduled deduplication and existing human activation boundaries.
`git diff --check` passed.

## Delivery history follow-up
The automation history projection links the execution invocation, which is now an
internal chat for all phone rules. Project the notification destination from each
delivery's exact immutable revision. Authenticate through the existing route and
owner-filter rule, revision, thread and Bud in SQL; deleted/foreign destinations
must not produce a link. A separate notification channel discriminator prevents
clients from falling back to an internal execution link when the original phone
chat is unavailable. Current rule edits or phone relinking must not redirect old
history. No new rows or owner stamps are introduced by this read projection.

History regression: the isolated repository/automation suite passed **8/8**,
including exact-revision navigation after relinking, unchanged actual invocation
identity, deleted destination suppression and foreign-owner rejection.

## Interrupted notification recovery

A real local service restart while the tool-free Calendar evaluator was running
left its invocation at `needs_review / execution_interrupted` with
`reserves_thread=true`. `InvocationWorker.stop()` aborts its executor, then the
generic finish path conservatively retains the thread and Bud automation slot.
That is correct for potentially dispatched tools but unnecessarily blocks later
notification work. The live test's old reservation was explicitly stopped through
the normal owned chat UI; no database record was edited to release it.

Add a narrow transactional recovery path only for an exact admitted notification
revision, its owned unlisted execution pointer and zero recorded tool actions.
A committed send/skip/defer receipt settles the invocation without model replay
or another outbox entry. Without a decision or outbox, release the reservation
and retry with a new fence, at most three execution attempts. Current policy is
checked again at normal start and dispatch. A potentially sending/unknown outbox
must never cause a resend. Ordinary tool-bearing and human work retain existing
review behavior. Test graceful stop and expired leases with real repositories
and injected model/transport, including receipt and stale-worker races.

The implementation changes only `InvocationRepository.finish` interruption and
expired-running-lease recovery, with exact relational binding and zero-action
checks. It does not sweep prior review rows or change provider delivery status.
The runtime test's old review row was explicitly stopped through its owned chat.

`DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_initiative_schema_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/initiative/executor.test.ts`
passed **19/19**. New cases cover actual worker stop/new-worker completion,
fresh-context reload, stale-fence rejection, both stop and lease expiry after each
durable decision, exact preservation of pending/sending/unknown outbox rows,
single provider dispatch only for pending text, bounded exhaustion with released
capacity, cancellation, and preserved review for ordinary or tool-bearing work.

The same isolated environment running
`pnpm exec node --import tsx --test --test-concurrency=1 src/agent/invocation-repository.test.ts src/agent/invocation-worker.test.ts`
passed **22/22**, preserving existing admission, generic uncertainty, continuation,
capacity, cancellation and owner-review behavior.

The first final `pnpm exec tsc --noEmit` caught two test-only errors:
`executor.test.ts(516,34): TS2353 leaseOwner does not exist` on the messaging
delivery update, and `(560,15): TS2339 notification does not exist` on the broad
automation definition union. The delivery fixture now uses its actual
`startedAt/attempts` dispatch fields, and the ordinary-rule fixture asserts the
schedule discriminant before removing its notification field.

After those fixture corrections, the executor suite again passed **19/19**;
`pnpm exec tsc --noEmit` and the scoped `git diff --check` both passed. No live
database mutation, schema migration, threshold change or provider message was
required for this correction.
