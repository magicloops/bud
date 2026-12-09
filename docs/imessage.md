# Two-way iMessage

Bud uses Sendblue for transport and its existing agent for conversation. The
provider does not own Bud's memory or run a second assistant. This release is
one-to-one, text-first messaging; attachments are not read, groups are ignored,
and background email/calendar monitoring is not included.

## The conversation contract

Each signed-in user can have one active messaging connection. Settings creates
an ordinary owned thread titled **Text Bud** under the Bud the user selects.
The connection stores its owner and that thread UUID. Every later incoming text
uses that same thread, including after hours of inactivity or a service restart.
There is no timeout-based new-chat rule and no guessing based on recent web use.
Reconnecting to the same owned Bud reuses its prior messaging thread if it still
exists. Deleting Text Bud on the website keeps the phone verified. The next new
text creates a fresh Text Bud chat under the same still-owned Bud; deleted history
is not restored. Settings retains the connection and explains that the next text
starts a new chat. Retried old messages never recreate it. Selecting a different
Bud requires an explicit new connection operation.

The website displays the existing canonical thread and can continue it. An
inbound text becomes a normal owner-stamped user message and durable human
invocation. The normal conversation loader, compaction, permissions and tools
apply. New Text Bud chats inherit the agent Bud's current model, reasoning and
content revision through the shared thread-creation path. Cloud turns can run
without a machine; machine tools require a live granted machine. When the Bud's
granted default machine is offline at admission, Bud immediately queues a notice
explaining that tools on that computer are unavailable while chat can continue.
A cloud-only Bud gets no false offline warning. This notice does not wait for the model, is deduplicated per
incoming text, and does not replace the normal chat reply. It requires the backend,
delivery worker and provider to be reachable. An account must currently have an
owned Bud to connect.

`imessage_send` accepts only `{text}` (1–4000 characters) and resolves the verified
recipient internally. It is available to configured durable human turns and can
send only from the linked thread. The model cannot select a phone number, owner,
connection or different destination thread. A tool call creates a visible
assistant message and delivery record, idempotently keyed by invocation/call.
The result reports queued/sent/delivered/read/failed/uncertain state accurately;
queue acceptance is not proof of delivery.

Final answers to incoming texts are automatically queued in the same transaction
that saves the canonical assistant message. If a turn explicitly called
`imessage_send`, its final answer is not also texted; the tool description requires
the complete intended reply. Finals to ordinary web messages stay in the website
unless the agent explicitly uses the tool. Long automatic answers include a
bounded excerpt and a link to the full conversation. Reasoning and tool internals
are not automatically sent. APNs completion is suppressed when the reply uses
the text channel, avoiding duplicate alerts.

Structured questions, approvals and browser handoffs still require authenticated
Bud UI. A deduplicated text links to the conversation when a turn is waiting or
needs review. Arbitrary text such as “yes” never grants a stored permission.
Further texts queue behind a reserved waiting turn. A run that fails without
saving a final answer gets a sanitized notice rather than silently disappearing.
When a human request delegates work and waits for other chats, one text links to
its conversation in Bud. Delegated results remain in Bud; those background turns
do not inherit permission to text independently.

## Verification and ownership

The configured Sendblue number is shared across Bud users. There is no test-phone
allowlist in Bud: each person signs in to their own account, chooses their own Bud,
and verifies their own phone. The verified sender/line pair selects that person's
account and Text Bud chat for every later message and reply. Several people can
link and converse at the same time without sharing history. A phone already linked
to another account cannot be taken over by a second account's linking challenge.

Texting the number before linking does not create an account, start a conversation,
or give access to a Bud. Entering the phone number in Settings is also insufficient;
the person must send the newly issued challenge. Earlier texts are not imported
into the conversation after verification.

1. In signed-in Settings, select a Bud and enter the phone number you will text
   from, including country code.
2. Bud creates a ten-minute random linking challenge and stores only its hash.
3. Open the supplied Messages link or copy the exact `BUD <code>` text and send
   it from that number to the configured Sendblue line.
4. Bud verifies the webhook secret, both phone identities, challenge and expiry,
   then activates the connection and queues a welcome message. A pending or
   already-used challenge never runs the agent.

Unknown senders cannot access account data or start runs. One sender/line pair
cannot be connected to two owners at once. Inbox admission, agent dispatch and
outbound delivery recheck current thread/Bud ownership. Cookie mutations require
a trusted Origin; anonymous browser requests return 401 and foreign Buds 404.
Inventory does not expose signing keys, challenge hashes or callback capabilities.

### Local and production routing

These account bindings belong to the database of the backend receiving Sendblue's
webhook. Configure one receiving environment per line. A line pointed at a local
test callback serves accounts verified in that local app; connecting a phone in
production does not automatically forward its texts there. Production use requires
the migrated service, its Sendblue configuration and a webhook pointing to that
production service, followed by verification in the production app. Local links do
not migrate automatically. Use separate lines for simultaneous independent local
and production testing; subscribing both backends to one line can produce two
independent conversations and duplicate replies.

Disconnect in Settings or send `STOP`. Sendblue's other standalone opt-out phrases
(`unsubscribe`, `cancel`, `opt out`, `revoke`, `end`, `quit`) also disconnect Bud.
Unsent deliveries are canceled; existing
inbound invocations lose channel authority at their next checkpoint. Messages
already submitted to the provider cannot be recalled. Reconnection requires a
fresh challenge. Existing canonical history remains in Bud.
After a provider opt-out, send `START` to the Sendblue line before linking again;
Sendblue controls its own opt-in state. See [Sendblue security and opt-out behavior](https://docs.sendblue.com/security/).

## Sendblue setup

No credentials or provider subscription are provisioned automatically.

1. Create a [Sendblue account](https://www.sendblue.com/pricing). Its sandbox
   requires each test contact to verify by texting the assigned number first.
2. Configure these secrets on the service, not in the web client:

   ```dotenv
   SENDBLUE_API_KEY=<API key ID>
   SENDBLUE_API_SECRET=<API secret>
   SENDBLUE_FROM_NUMBER=<assigned E.164 sender number>
   SENDBLUE_WEBHOOK_SECRET=<at least 32 random characters>
   SENDBLUE_PUBLIC_BASE_URL=https://your-public-service-origin
   ```

   Generate a webhook secret locally, for example with
   `openssl rand -hex 32`. Keep all secrets out of chats, commits and screenshots.
   Leave all four credential/line variables blank to disable messaging. Partial
   or malformed configuration fails startup instead of advertising a broken tool.
3. In Sendblue's developer webhook settings, configure the **receive** webhook
   as `https://your-public-service-origin/api/imessage/sendblue/webhook` with
   the same secret. Sendblue authenticates these deliveries using the static
   `sb-signing-secret` header, not a body HMAC. An outbound subscription to the
   same endpoint can supplement status callbacks. See [webhook documentation](https://docs.sendblue.com/getting-started/webhooks/).
4. Bud supplies an unguessable per-delivery status callback URL when sending.
   App logs record route templates only. Configure upstream proxy/provider log
   handling to redact `/api/imessage/sendblue/status/*` URLs; they contain a
   single-delivery callback capability. This capability cannot send a message.
5. For local live testing, point a public HTTPS tunnel at the local service and
   use its origin for `SENDBLUE_PUBLIC_BASE_URL`. Configure `APP_BASE_URL` and
   trusted browser origins for the web instance being tested. Do not expose a
   database or put API credentials in the tunnel URL.
6. Apply the migration, restart service/web, and use Settings → iMessage to link
   the designated test phone. A valid model provider is also needed for real
   agent answers.

Sendblue can fall back to RCS/SMS; this integration does not promise an iMessage-
only delivery mode. Bud directly integrates Sendblue and requires no Twilio
account. Provider limits and sandbox verification still apply.

## Live acceptance after setup

1. Link the test phone in Settings and confirm the welcome text arrives once.
2. Text “Dinner is at Olive Garden, 42 Main Street, at 7 pm.” Confirm the incoming
   text and Bud's reply appear in the linked Text Bud conversation on the website.
3. Restart the service, then text “What's the dinner location?” Confirm the answer
   uses the earlier details and continues in the same thread.
4. From that linked web conversation, ask Bud to text you a short message. Confirm
   one explicit tool delivery and accurate delivery state in Settings.
5. Send `STOP` and confirm Settings disconnects. Further texts must not start a
   run until you opt in and complete a fresh link challenge.
6. With the service running, stop the linked device daemon and text Bud. Confirm
   one offline notice arrives and cloud conversation can still answer; reconnect
   the daemon and confirm fresh texts no longer get that notice.
7. Delete a disposable Text Bud chat on the website and text again. Confirm a
   fresh chat receives the text, verification stays intact, and old history and
   pending replies do not appear in the new conversation.

These checks require the real Sendblue account, phone and model provider. The
automated conversation test uses fake transports and a simulated time gap.

## Persistence and delivery

Migration `0086_two_way_imessage.sql` adds two tables after main's existing migrations:

- `messaging_connection`: owner/tenant, stable thread UUID, provider line and
  recipient, verified state and hashed pending challenge.
- `messaging_delivery`: canonical message reference, source invocation/turn,
  inbound deduplication or outbound queue state, destination snapshot, provider
  handle and hashed status-callback capability. It does not duplicate the agent
  conversation or implement a memory store.

Inbound receipt and agent admission commit atomically. Provider retries create
one user message and one invocation. Deleted-chat recovery, admission and the
optional offline notice share that transaction. Recovery cancels pending sends
from the deleted chat; old invocations and deliveries retain their original
thread references and cannot send through the new chat. Outbound workers serialize pending sends
per connection and recheck owner, routing, disconnect and invocation cancellation
before dispatch. A crash after claiming a send becomes `unknown`, never an
automatic resend. Known rate-limit rejection can retry with bounded backoff;
uncertain network/provider outcomes require review. Sendblue documents an
`Idempotency-Key` request header, which Bud supplies, but this release does not
assume undocumented retention/replay guarantees. Late authenticated callbacks
can reconcile an uncertain send; stale statuses cannot rewind delivery/read.
Settings shows the latest delivery state and flags recent failed or uncertain
messages. Its refresh action only reads status; it never resends a text.

## Agent architecture and future shared memory

This implementation is based on main's Bud/Machine architecture from #190.
A messaging connection belongs to an owned conversation with an agent Bud;
machine identity and presence are resolved through that Bud's current grants.

- Keep existing connection IDs, canonical thread IDs, delivery IDs and provider
  handles across future reorganizations. Messaging has no direct machine foreign
  key, and the provider adapter and phone verification do not choose execution targets.
- The existing Text Bud thread can become a future main chat. Current channel
  authority is limited to human-originated turns in the linked thread; delegated
  agent and automation turns cannot call the send tool or auto-text their results.
  A future continuation policy must explicitly bind delegated results back to
  their initiating human request before enabling phone delivery for those turns.
- If another main thread is selected, drain pending deliveries and explicitly
  rebind the owned connection. Define history/context transfer and preserve old
  message provenance. Do not redirect already-admitted turns or copy transcripts
  into a second independently synchronized chat.
- Bud-owned instructions and skills use normal context construction. Forked
  conversation context retains the exclusion of display-only transport notices.
  This PR creates no competing memory subsystem or vector database.
- Main's existing migration history is preserved. The former unpublished local
  0073 messaging migration is superseded by 0086; never replace historical main
  snapshots with that old local snapshot.

Deploy migration before the service, then web. No daemon or native mobile upgrade
is required specifically for cloud text conversations; machine tools use the
matching main architecture stack. See [plan](../plan/two-way-imessage.md),
[original validation](../debug/two-way-imessage-validation.md) and
[main integration validation](../debug/imessages-main-integration.md). Live
dedicated-number checks before the main update are recorded separately from
the architecture integration tests.
