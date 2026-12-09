# Debug: iMessage offline feedback and deleted chat recovery

## Environment
- Local `prashanth/imessages`, authenticated Sendblue receive callbacks, durable invocation/outbox workers.
- Phone links retain an owner and an ordinary Text Bud thread UUID.

## Repro Steps
1. Disconnect the linked device daemon and text the verified Sendblue line.
2. Delete the Text Bud chat in the website, then text the same line again.

## Observed
- Inbound admission has no deterministic device-offline acknowledgment; it relies on the model/run path to explain unavailable computer tools.
- `resolveMessagingThread` rejects soft-deleted threads, so a verified phone can silently stop admitting texts after deleting its linked web chat.

## Expected
- An offline device produces an immediate durable notice through the normal iMessage outbox, with cloud conversation still available.
- Deleting the web chat keeps the verified phone connection. The next new inbound text creates a fresh owned Text Bud chat without restoring deleted history or rerouting old work.

## Proposed Fix
- Add a deduplicated offline acknowledgment keyed to the admitted inbound message, independent of model execution.
- Recover only a soft-deleted linked thread whose owner and Bud ownership still match; serialize with the existing address/connection lock.
- Preserve the connection ID and verification, rebind it to the new thread, and cancel pending deliveries attached to the deleted thread. Existing invocation provenance must continue rejecting old work.
- Keep unknown/unverified senders, STOP, foreign ownership, and duplicate provider deliveries on their existing guarded paths.
- No new tables or schema changes. Update the messaging spec, setup contract, and integration tests.

## Limits
An offline reply requires the service, outbox worker, provider, and callback path to be reachable. A fully stopped local server or broken public tunnel cannot send its own outage notice.

## Validation investigation: hidden notices in model history

Command (from `service/`):

```sh
DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_followup_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/messaging/*.test.ts
```

The initial isolated PostgreSQL run passed 84 of 86 tests with no skips. All
offline outbox, ownership, cancellation, replay, and recovery safety cases passed.
The deleted-chat test expected the removed chat's `modelId` to be copied; the
implementation deliberately starts a new chat with default model selection.

The conversation integration test failed with invocation status `failed` rather
than `succeeded`. Capturing the fake provider's original assertion revealed:

```text
AssertionError [ERR_ASSERTION]: delivery notices never become model conversation history
    at Object.invoke (.../service/src/messaging/conversation.test.ts:72:14)
```

The same failure reproduces with the command above limited to
`src/messaging/conversation.test.ts`. `AgentConversationLoader` excluded display
rows by role (`reasoning`, `compaction`) but did not honor
`metadata.model_visible: false` on ordinary assistant rows. The proposed fix
filters explicitly hidden transcript rows before canonical reconstruction and
diagnostic accounting; normal assistant/tool reconstruction and provider-ledger
replay remain unchanged. The integration test exercises the actual loader and
both initial and restarted model turns.

Final rerun (from `service/`), after correcting the fresh-chat default-selection
expectation and filtering hidden transcript rows:

```sh
DOTENV_CONFIG_PATH=/dev/null DATABASE_URL=postgres://sp@127.0.0.1:5432/bud_imessage_followup_test_20261209_01 BUD_DATA_DB_TEST=1 DEFAULT_MODEL=gpt-5.6-luna pnpm exec node --import tsx --test --test-concurrency=1 src/messaging/*.test.ts src/agent/conversation-loader.test.ts
```

Result: **99 passed, 0 failed, 0 skipped** (86 messaging tests and 13 existing
conversation-loader tests). The real durable agent integration confirms that the
offline notice reaches the phone before any model execution, the canonical final
reply still sends, the next turn after a simulated three-hour gap retains its
history across fresh service/agent instances, and neither notice reaches model
context. Provider/model transports are fakes; no external text or model request
is sent by these tests.

## Builds and live acceptance

- `pnpm build` from `service/` initially caught a new test fixture with `service: "iMessage"` instead of the provider contract's lowercase `"imessage"` (`TS2322` at `service.test.ts:503`). Correcting that fixture made the build pass. The final service build also passes after the conversation-loader fix.
- `pnpm build` from `web/` passes. The package-local mounted iMessage Settings test command passes 12/12 cases, including preserved verification and hidden deleted-chat navigation.
- On December 8 at 7:36 PM PST, a real text to the dedicated Sendblue number `<dedicated Sendblue number>` reached Bud and returned `DEDICATED_BUD_OK.`; Sendblue recorded delivered and native Messages visibly showed the reply.
- The prior Text Bud chat had already been deleted by the user at 7:24 PM. That new inbound text created one fresh owned Text Bud chat while preserving the existing connection ID and original verification timestamp. The old chat remains deleted; its history was not copied.
- Stopped only the isolated test daemon and sent a second real text. With the database reporting the daemon offline, Sendblue delivered exactly one offline notice followed by `OFFLINE_CHAT_OK`; both appeared in native Messages at 7:36 PM. The notice was queued with the inbound receipt before the normal final answer.
- Restarted the isolated daemon: final state is `online`, connection `connected`, sender `<dedicated Sendblue number>`. Local service, web, callback gateway and tunnel remain running for user testing. No production deployment or new schema migration was performed for these fixes.
- The earlier agent-owned execution session was unavailable to root (`write_stdin: Unknown process id 98832`), so the controlled stop used SIGTERM on the verified daemon PID. The restarted daemon is PID 13959, root execution session 24359; no default/system daemon was stopped.
