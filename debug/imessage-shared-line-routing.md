# Debug: Account routing on a shared iMessage number

## Environment
- Current main-based iMessage branch, local PostgreSQL with migrated schema.
- Dedicated synthetic test database; fake Sendblue sends only, no live texts.
- Related spec: [messaging](../service/src/messaging/messaging.spec.md).

## Repro Steps
1. Text the configured provider number before connecting a Bud account.
2. Sign in as separate owners and simultaneously connect different phone numbers to their own Buds.
3. Send each account's exact verification challenge, then exchange distinct texts on the same provider line.
4. Attempt to verify a phone already connected to another owner and replay an accepted provider message ID under another sender.

## Observed
The service already resolves the owner and canonical chat from the verified
sender/provider-line connection; there is no test-phone allowlist. Existing
coverage verifies separate inventory/admission/disconnect and competing phone
verification. More explicit coverage is needed for simultaneous setup through
outbound replies and for pre-connection messages and cross-owner replays.

## Expected and approach
- Unknown or not-yet-verified senders cannot run an agent or receive account data.
- A fresh challenge binds the sender to the signed-in owner and selected owned Bud.
- Each accepted text, invocation, transcript and reply remains in that owner's chat.
- Existing active phone ownership cannot be replaced by another account's challenge.
- Known provider message IDs cannot create another owner's input or redirect replies.
- Add real PostgreSQL regressions and document that local and production databases
  do not share verification. A Sendblue line reaches the backend configured by its
  webhook; this change does not broadcast one phone conversation to both environments.

## Validation

From `service/`, the isolated command passed **37/37**, with no failures or skips:

```sh
DOTENV_CONFIG_PATH=/dev/null BUD_DATA_DB_TEST=1 DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_shared_line_test_20261209_01 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/messaging/service.test.ts src/agent/ask-user-questions-continuation.integration.test.ts
```

This includes both real invocation starts, normal canonical context loading,
concurrent outbox workers with fake transport, and the pre-link/takeover/replay
cases. No production API or routing change was necessary. The unchanged question
continuation fixture also passes with its expected `DEFAULT_MODEL=gpt-5.6-luna`;
the earlier full-suite `gpt-6-luna` override caused its expected-model mismatch.

The final full messaging command with the same environment and
`src/messaging/*.test.ts` passes **103/103**, with no failures or skips.
Service TypeScript and the changed-file whitespace check also pass.

The initial new fixture loaded model context while its manually completed
invocations were still pending, so the expected incoming text was absent. Main
correctly exposes invocation input only after `InvocationRepository.start`
stamps `model_context_at`. The fixture now runs both invocations through the real
`InvocationWorker` lifecycle with deterministic test replies, then checks their
separate contexts and concurrent provider deliveries.
