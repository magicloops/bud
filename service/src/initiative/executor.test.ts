import assert from "node:assert/strict";
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import test, { after, type TestContext } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import * as s from "../db/schema.js";
import { insertThread } from "../routes/threads/creation-repository.js";
import { InvocationRepository, type Invocation } from "../agent/invocation-repository.js";
import { InvocationWorker } from "../agent/invocation-worker.js";
import { ServiceInvocationExecutor } from "../agent/invocation-executor.js";
import { AgentConversationLoader } from "../agent/conversation-loader.js";
import { TranscriptEvents } from "../agent/transcript-events.js";
import { ThreadChangeListener } from "../routes/threads/change-listener.js";
import { MessagingService } from "../messaging/service.js";
import { MessagingWorker } from "../messaging/worker.js";
import { InitiativeExecutor } from "./executor.js";
import { loadInitiativeContext, initiativeContextVersion, notificationContextOptions } from "./context.js";
import { loadNotificationExecution } from "./repository.js";
import { automationDefinitionSchema } from "../personal-data/automation-contracts.js";
import { Automations } from "../personal-data/automations.js";
import { AutomationAdmission } from "../personal-data/automation-admission.js";
import { normalizeAskUserQuestionsRequest } from "../agent/user-question-contracts.js";
import { GoogleConnections, googleConnections } from "../google/connections.js";
import { encryptGoogleCredentials } from "../google/credentials.js";
import { serviceScopes } from "../google/config.js";
import type { InitiativeJudgeInput, InitiativeJudgment } from "./judge.js";
import { NotificationPreferencesService } from "./preferences.js";

const enabled = process.env.BUD_DATA_DB_TEST === "1";
const cfg = { apiKey: "fixture", apiSecret: "fixture", fromNumber: "+15550000000", webhookSecret: "x".repeat(32), publicBaseUrl: "https://bud.example" };
const hooks = { checkpoint: async () => {}, beforeTool: async () => assert.fail("No tools"), afterTool: async () => {} };
after(async () => { await pool.end(); });

async function fixture(t: TestContext) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && /test/i.test(url.pathname), "Use an isolated local test DB");
  const owner = `initiative-${randomUUID()}`, budId = s.asBudId(`bud-${randomUUID()}`), phone = `+1555${String(randomInt(10_000_000)).padStart(7, "0")}`;
  const googleId = `google-${owner}`;
  await db.insert(s.authUserTable).values({ id: owner, email: `${owner}@example.test`, name: "Initiative fixture", emailVerified: true });
  await db.insert(s.dataOwnerStateTable).values({ createdByUserId: owner });
  await db.insert(s.budTable).values({ budId, name: "Test Bud", createdByUserId: owner });
  t.after(async () => {
    await db.delete(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.createdByUserId, owner));
    await db.delete(s.initiativeItemTable).where(eq(s.initiativeItemTable.createdByUserId, owner));
    await db.delete(s.initiativeSourceTable).where(eq(s.initiativeSourceTable.createdByUserId, owner));
    await db.delete(s.automationRevisionTable).where(eq(s.automationRevisionTable.createdByUserId, owner));
    await db.delete(s.automationTable).where(eq(s.automationTable.createdByUserId, owner));
    await db.delete(s.dataOwnerStateTable).where(eq(s.dataOwnerStateTable.createdByUserId, owner));
    await db.delete(s.googleConnectionTable).where(eq(s.googleConnectionTable.createdByUserId, owner));
    await db.delete(s.budTable).where(eq(s.budTable.budId, budId));
    await db.delete(s.authUserTable).where(eq(s.authUserTable.id, owner));
  });
  const service = new MessagingService(db, () => cfg, () => true);
  const pending = await service.begin(owner, budId, phone);
  assert.deepEqual(await service.receive({ kind: "message", messageId: randomUUID(), from: phone, to: cfg.fromNumber, text: pending.message,
    sentAt: new Date().toISOString(), service: "imessage", hasMedia: false }), { verified: true });
  await db.update(s.messagingDeliveryTable).set({ status: "delivered" }).where(eq(s.messagingDeliveryTable.createdByUserId, owner));
  const thread = await db.transaction(tx => insertThread(tx, { budId, owner, title: "Human chat", modelId: "gpt-5.6-luna", reasoningEffort: "low" }));
  const say = async (content: string, threadId = thread.threadId, metadata: Record<string, unknown> = {}, role: "user" | "assistant" = "user") =>
    (await db.insert(s.messageTable).values({ threadId, clientId: randomUUID(), role, content, createdByUserId: owner, metadata }).returning())[0];
  const destination = { channel: "imessage", connection_id: pending.connection.connection_id, thread_id: pending.connection.thread_id } as const;
  async function invocation(kind: "conversation" | "schedule" | "gmail" = "conversation") {
    const repo = new InvocationRepository(db);
    const request = "Confirm dinner by 5 PM.";
    const sourceInvocation = kind === "conversation" ? await repo.admit({ owner, threadId: thread.threadId, origin: "human",
      idempotencyKey: randomUUID(), text: request, model: "gpt-5.6-luna", reasoningEffort: "low" }) : null;
    if (sourceInvocation) await db.update(s.agentInvocationTable).set({ status: "succeeded", reservesThread: false })
      .where(eq(s.agentInvocationTable.id, sourceInvocation.invocation.id));
    const executionThread = await db.transaction(tx => insertThread(tx, { budId, owner, title: "Internal evaluation", modelId: "gpt-5.6-luna", reasoningEffort: "low" }));
    await db.update(s.threadTable).set({ listed: false }).where(eq(s.threadTable.threadId, executionThread.threadId));
    const definition = automationDefinitionSchema.parse({ event_type: kind === "schedule" ? "schedule" : "initiative", name: "Useful reminders",
      instruction: "Help with concrete open commitments.", bud_id: budId, model: "gpt-5.6-luna", reasoning_effort: "low",
      target: { mode: "new_thread" }, origin_thread_id: thread.threadId, latest_start_seconds: 3600,
      max_invocations_per_day: 20, data_access: { scopes: [], history_days: 7 }, notification: destination,
      ...(kind === "schedule" ? { schedule: { local_time: "17:00", weekdays: [1, 2, 3, 4, 5, 6, 7], timezone: "UTC" } }
        : { initiative: { google: kind === "gmail" ? [{ service: "gmail", connection_id: googleId }] : [], conversation_history: true } }) });
    const ruleId = randomUUID();
    await db.insert(s.automationTable).values({ id: ruleId, draft: definition, state: "enabled", activeRevision: 1,
      version: 1, executionThreadId: executionThread.threadId, createdByUserId: owner, updatedByUserId: owner });
    await db.insert(s.automationRevisionTable).values({ automationId: ruleId, revision: 1, definition, publicationBoundary: 0,
      grantVersion: 0, activatedByUserId: owner, createdByUserId: owner });
    let itemId: string | null = null;
    if (kind !== "schedule") {
      const sourceId = randomUUID(); itemId = randomUUID();
      await db.insert(s.initiativeSourceTable).values({ id: sourceId, automationId: ruleId, revision: 1, kind,
        sourceKey: kind, ready: true, createdByUserId: owner,
        ...(kind === "gmail" ? { connectionId: googleId, grantEpoch: 1, accountEmail: "owner@example.test" } : {}) });
      const body = "Please confirm the dinner reservation by 5 PM today.";
      await db.insert(s.initiativeItemTable).values({ id: itemId, sourceId, generation: 0, itemId: sourceInvocation?.invocation.id ?? randomUUID(),
        itemRevision: "1", evidence: kind === "gmail" ? { id: "gmail-message", labelIds: ["INBOX"], internalDate: String(Date.now()),
          payload: { mimeType: "text/plain", headers: [{ name: "From", value: "restaurant@example.test" }],
            body: { data: Buffer.from(body).toString("base64url"), size: Buffer.byteLength(body) } } }
          : { thread_id: thread.threadId, request }, change: kind === "gmail" ? "received" : "created", observedAt: new Date(),
        grantEpoch: kind === "gmail" ? 1 : null,
        baseline: false, createdByUserId: owner });
    }
    const admitted = await repo.admit({ owner, threadId: executionThread.threadId, origin: "automation",
      idempotencyKey: `initiative-fixture:${ruleId}`, text: "Evaluate this approved notification.",
      model: "gpt-5.6-luna", reasoningEffort: "low", metadata: { automation_id: ruleId, automation_revision: 1 } });
    const [running] = await db.update(s.agentInvocationTable).set({ status: "running", workerId: "fixture-worker", fence: 1,
      leaseExpiresAt: new Date(Date.now() + 120_000) }).where(eq(s.agentInvocationTable.id, admitted.invocation.id)).returning();
    await db.insert(s.automationDeliveryTable).values({ id: randomUUID(), automationId: ruleId, revision: 1,
      initiativeItemId: itemId, scheduledFor: kind === "schedule" ? new Date() : null, status: "admitted", invocationId: running.id,
      latestStartAt: new Date(Date.now() + 3600_000), createdByUserId: owner });
    return { running, ruleId, itemId, definition };
  }
  const outbound = () => db.select().from(s.messagingDeliveryTable).where(and(eq(s.messagingDeliveryTable.createdByUserId, owner),
    sql`${s.messagingDeliveryTable.sourceKey} like 'initiative:%'`));
  const execute = (run: Invocation, judge: (input: InitiativeJudgeInput) => Promise<InitiativeJudgment>) =>
    new InitiativeExecutor(db, service, judge).execute(run, new AbortController().signal, hooks);
  return { owner, budId, phone, service, thread, say, destination, invocation, outbound, execute, googleId };
}

test("approved initiative writes one canonical phone message, persists its decision and survives reply-context reload", { skip: !enabled }, async t => {
  const f = await fixture(t), work = await f.invocation();
  const text = "Dinner is at Olive Garden, 42 Main Street. Confirm by 5 PM.";
  let judged = 0;
  assert.deepEqual(await f.execute(work.running, async input => { judged++; assert.equal(input.source, "conversation");
    return { decision: "send", reason: "Concrete commitment", text }; }), { status: "succeeded", reason: "initiative_sent" });
  assert.equal(judged, 1);
  const [delivery] = await f.outbound();
  assert.equal(delivery.threadId, f.destination.thread_id);
  assert.equal(delivery.invocationId, work.running.id);
  assert.notEqual(delivery.threadId, work.running.threadId);
  const [message] = await db.select().from(s.messageTable).where(eq(s.messageTable.messageId, delivery.messageId!));
  assert.equal(message.content, text); assert.equal(message.metadata.model_visible, true);
  assert.equal(message.metadata.origin, "automation"); assert.equal(message.createdByUserId, f.owner);
  assert.equal((await db.select().from(s.initiativeItemTable).where(eq(s.initiativeItemTable.id, work.itemId!)))[0].decision, "send");
  const execution = await loadNotificationExecution(work.running, db); assert.ok(execution);
  const context = await loadInitiativeContext(f.owner, notificationContextOptions(execution), db);
  const repeated = await f.service.queueInitiative({ owner: f.owner, invocationId: work.running.id, invocationFence: 1,
    workerId: "fixture-worker", connectionId: f.destination.connection_id, threadId: f.destination.thread_id, text,
    reason: "Concrete commitment", contextVersion: initiativeContextVersion(context) });
  assert.equal(repeated.id, delivery.id); assert.equal((await f.outbound()).length, 1);
  const sent: string[] = [];
  await db.update(s.agentInvocationTable).set({ status: "succeeded", workerId: null, leaseExpiresAt: null }).where(eq(s.agentInvocationTable.id, work.running.id));
  await new MessagingWorker(f.service, { sendText: async request => { sent.push(request.text);
    return { messageId: randomUUID(), status: "DELIVERED", service: "imessage" }; } }).drain();
  assert.deepEqual(sent, [text]);
  const loaded = await new AgentConversationLoader().load(f.destination.thread_id);
  assert.ok(JSON.stringify(loaded).includes(text), "normal Bud reply sees canonical proactive content after restart");
  assert.ok(!context.conversations.some(row => row.text === text), "initiative output cannot create a new opportunity loop");
});

test("context is owner-visible, bounded, excludes automated/deleted/internal chats and restricts schedule origins", { skip: !enabled }, async t => {
  const f = await fixture(t), other = await fixture(t);
  await f.say("Visible human priority"); await other.say("Foreign secret");
  await f.say("Agent-only content", f.thread.threadId, { origin: "agent" });
  await f.say("Initiative content", f.thread.threadId, { initiative: true }, "assistant");
  await f.say("Delivery notice", f.thread.threadId, { delivery_kind: "offline" }, "assistant");
  await f.say("Hidden model text", f.thread.threadId, { model_visible: false }, "assistant");
  await f.say("Working commentary", f.thread.threadId, { segment_kind: "intermediate" }, "assistant");
  await f.say("Provider commentary", f.thread.threadId, { assistant_phase: "commentary" }, "assistant");
  const hidden = await db.transaction(tx => insertThread(tx, { budId: f.budId, owner: f.owner, title: "Hidden", modelId: null, reasoningEffort: null }));
  await db.update(s.threadTable).set({ listed: false }).where(eq(s.threadTable.threadId, hidden.threadId));
  await f.say("Hidden internal content", hidden.threadId);
  const gone = await db.transaction(tx => insertThread(tx, { budId: f.budId, owner: f.owner, title: "Deleted", modelId: null, reasoningEffort: null }));
  await f.say("Deleted private context", gone.threadId);
  await db.update(s.threadTable).set({ deletedAt: new Date() }).where(eq(s.threadTable.threadId, gone.threadId));
  const unrestricted = await loadInitiativeContext(f.owner, { conversations: true, historyDays: 7 });
  assert.deepEqual(unrestricted.conversations.map(row => row.text), ["Visible human priority"]);
  assert.deepEqual((await loadInitiativeContext(f.owner, { conversations: false, historyDays: 7 })).conversations, []);
  const schedule = await f.invocation("schedule");
  await f.say("Different chat", f.destination.thread_id);
  const execution = await loadNotificationExecution(schedule.running); assert.ok(execution);
  const scoped = await loadInitiativeContext(f.owner, notificationContextOptions(execution));
  assert.deepEqual(scoped.conversations.map(row => row.text), ["Visible human priority"]);
  assert.equal(scoped.scheduled_reminders.length, 0, "a schedule must not suppress itself as an existing reminder");
  for (let n = 0; n < 30; n++) await f.say(`${n}: ${"x".repeat(900)}`);
  const bounded = await loadInitiativeContext(f.owner, { conversations: true, historyDays: 7 });
  assert.equal(bounded.conversations.length, 24); assert.ok(bounded.conversations.every(row => row.text.length <= 600));
});

test("changed human context during evaluation creates a durable retry without texting stale advice", { skip: !enabled }, async t => {
  const f = await fixture(t), work = await f.invocation();
  const outcome = await f.execute(work.running, async () => {
    await f.say("I handled the dinner booking already.");
    return { decision: "send", reason: "Old context", text: "Please book dinner" };
  });
  assert.equal(outcome.reason, "initiative_deferred"); assert.equal((await f.outbound()).length, 0);
  const deliveries = await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.automationId, work.ruleId));
  assert.equal(deliveries.length, 2); assert.ok(deliveries.some(row => row.status === "pending" && row.initiativeAttempt === 1));
});

test("pause and lease loss during model evaluation cannot enqueue or record a stale decision", { skip: !enabled }, async t => {
  const f = await fixture(t);
  for (const lose of ["pause", "fence", "cancel"] as const) {
    const work = await f.invocation();
    await assert.rejects(f.execute(work.running, async () => {
      if (lose === "pause") await db.update(s.automationTable).set({ state: "paused" }).where(eq(s.automationTable.id, work.ruleId));
      else await db.update(s.agentInvocationTable).set(lose === "fence" ? { fence: 2 } : { cancelRequestedAt: new Date() }).where(eq(s.agentInvocationTable.id, work.running.id));
      return lose === "fence" ? { decision: "skip", reason: "Stale worker" } : { decision: "send", reason: "No longer valid", text: "Do not send" };
    }));
    assert.equal((await f.outbound()).length, 0);
    assert.equal((await db.select().from(s.initiativeItemTable).where(eq(s.initiativeItemTable.id, work.itemId!)))[0].decision, null);
  }
});

test("queued notification stops on pause, replacement destination, and unrelated invocation origins", { skip: !enabled }, async t => {
  for (const lose of ["pause", "destination", "origin"] as const) {
    const f = await fixture(t), work = await f.invocation();
    await f.execute(work.running, async () => ({ decision: "send", reason: "Before change", text: `Never send ${lose}` }));
    if (lose === "pause") await db.update(s.automationTable).set({ state: "paused" }).where(eq(s.automationTable.id, work.ruleId));
    if (lose === "destination") await db.update(s.messagingConnectionTable).set({ threadId: f.thread.threadId }).where(eq(s.messagingConnectionTable.id, f.destination.connection_id));
    if (lose === "origin") await db.update(s.agentInvocationTable).set({ origin: "human" }).where(eq(s.agentInvocationTable.id, work.running.id));
    await new MessagingWorker(f.service, { sendText: async () => assert.fail("Lost notification authority must not send") }).drain();
    assert.equal((await f.outbound())[0].status, "canceled");
  }
});

test("two simultaneous judgments serialize against queued messages while distinct subsequent updates have no cooldown", { skip: !enabled }, async t => {
  const f = await fixture(t), first = await f.invocation(), second = await f.invocation();
  let evaluations = 0, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const judge = async (): Promise<InitiativeJudgment> => {
    if (++evaluations === 2) release(); await barrier;
    return { decision: "send", reason: "Same opportunity", text: "Confirm dinner" };
  };
  const outcomes = await Promise.all([f.execute(first.running, judge), f.execute(second.running, judge)]);
  assert.equal(outcomes.filter(row => row.reason === "initiative_sent").length, 1);
  assert.equal(outcomes.filter(row => row.reason === "initiative_deferred").length, 1);
  const third = await f.invocation();
  await f.execute(third.running, async input => {
    assert.ok(input.context.recent_messages.some(row => row.text === "Confirm dinner" && row.status === "pending"));
    return { decision: "send", reason: "Separate urgent event", text: "Your flight gate just changed to C4." };
  });
  assert.equal((await f.outbound()).length, 2, "distinct useful updates can queue immediately after each other");
});

test("approved schedules are reminder-only and do not need urgent Google evidence", { skip: !enabled }, async t => {
  const f = await fixture(t), work = await f.invocation("schedule");
  await f.execute(work.running, async input => {
    assert.equal(input.source, "schedule"); assert.equal(input.google, undefined);
    return { decision: "send", reason: "Explicit recurring reminder", text: "Time for your daily stretch." };
  });
  assert.equal((await f.outbound()).length, 1);
});

test("proactive transcript publication uses the existing committed database feed and rollback publishes no message", { skip: !enabled }, async t => {
  const f = await fixture(t), work = await f.invocation();
  const listener = new ThreadChangeListener(pool);
  const events: { thread: string; event: string; data: Record<string, unknown> }[] = [];
  const publisher = new TranscriptEvents({ emit: (thread: string, event: { event: string; data: Record<string, unknown> }) =>
    events.push({ thread, ...event }), invalidateReplay() {} } as never);
  const unsubscribe = listener.subscribe(hint => { if (hint.owner === f.owner) publisher.changed(hint); }, () => publisher.lost());
  await listener.ready();
  t.after(async () => { unsubscribe(); await listener.close(); });
  const settle = async () => {
    const marker = randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { stop(); reject(new Error("notification timeout")); }, 3000);
      const stop = listener.subscribe(hint => { if (hint.owner === marker) { clearTimeout(timer); stop(); resolve(); } }, () => {});
      void pool.query("select pg_notify('bud_thread_changes',$1)", [JSON.stringify({ schema: "public", owner: marker,
        kind: "reset", thread_id: null, message_id: null })]).catch(reject);
    });
    await publisher.flush();
  };
  await assert.rejects(db.transaction(async tx => {
    const connection = await f.service.ownedConnection(tx, f.owner, f.destination.thread_id);
    await f.service.createOutgoing(tx, connection, { text: "Rolled back message", kind: "initiative", sourceKey: randomUUID() });
    throw new Error("rollback");
  }), /rollback/);
  await settle(); assert.equal(events.length, 0);
  await f.execute(work.running, async () => ({ decision: "send", reason: "Committed opportunity", text: "The dinner reply is due soon." }));
  await settle();
  const emitted = events.filter(row => row.event === "transcript.message" && row.thread === f.destination.thread_id);
  assert.equal(emitted.length, 1);
  const message = emitted[0].data.message as Record<string, unknown>;
  assert.equal(message.content, "The dinner reply is due soon.");
  assert.equal(message.message_id, (await f.outbound())[0].messageId);
  assert.equal((await db.select().from(s.messageTable).where(eq(s.messageTable.messageId, String(message.message_id)))).length, 1,
    "publication follows the durable commit");
});

test("transient evaluation failures and model deferrals stop after three reconsiderations", { skip: !enabled }, async t => {
  const f = await fixture(t);
  for (const verdict of [{ decision: "unavailable", reason: "provider unavailable" },
    { decision: "defer", reason: "Later", defer_until: new Date(Date.now() + 3600_000).toISOString() }] as const) {
    const work = await f.invocation();
    await db.update(s.automationDeliveryTable).set({ initiativeAttempt: 3 }).where(eq(s.automationDeliveryTable.invocationId, work.running.id));
    assert.equal((await f.execute(work.running, async () => verdict)).reason, "initiative_skipped");
    assert.equal((await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.automationId, work.ruleId))).length, 1);
    assert.equal((await db.select().from(s.initiativeItemTable).where(eq(s.initiativeItemTable.id, work.itemId!)))[0].decisionReason,
      "evaluation_reconsideration_limit");
  }
  assert.equal((await f.outbound()).length, 0);
});

test("revoking a real encrypted Google grant after enqueue cancels the pending text and releases the phone queue", { skip: !enabled }, async t => {
  const f = await fixture(t), key = randomBytes(32), clientId = "notification-fixture";
  await db.insert(s.googleConnectionTable).values({ id: f.googleId, createdByUserId: f.owner, accountSubject: f.googleId,
    accountEmail: "owner@example.test", oauthClientId: clientId, status: "connected", grantEpoch: 1,
    grantedScopes: serviceScopes("gmail", "read_only"), encryptedCredentials: encryptGoogleCredentials({
      tokens: { access_token: "fixture", refresh_token: "fixture", expiry_date: Date.now() + 600_000 },
      serviceAccess: { gmail: "read_only", calendar: "none", drive: "none" },
    }, JSON.stringify([f.owner, f.googleId, clientId]), key) });
  const google = new GoogleConnections({ clientId, clientSecret: "fixture", redirectUri: "https://bud.example/api/google/callback" }, db, () => key);
  t.mock.method(googleConnections, "readAuthorization", google.readAuthorization.bind(google));
  const work = await f.invocation("gmail");
  await f.execute(work.running, async input => {
    assert.equal(input.source, "google"); assert.equal(input.google?.account_email, "owner@example.test");
    return { decision: "send", reason: "Requested action", text: "Confirm the dinner reservation today." };
  });
  await google.revokeService(f.owner, f.googleId, "gmail");
  await db.transaction(async tx => {
    const connection = await f.service.ownedConnection(tx, f.owner, f.destination.thread_id);
    await f.service.createOutgoing(tx, connection, { text: "Later legitimate confirmation", kind: "verification", sourceKey: randomUUID() });
  });
  const sent: string[] = [];
  await new MessagingWorker(f.service, { sendText: async request => { sent.push(request.text);
    return { messageId: randomUUID(), status: "DELIVERED", service: "imessage" }; } }).drain();
  assert.equal((await f.outbound())[0].status, "canceled");
  assert.deepEqual(sent, ["Later legitimate confirmation"], "revoked source must not permanently block later conversation messages");
});

test("deleted or hidden source chat loses authority before model execution and again before phone dispatch", { skip: !enabled }, async t => {
  for (const mode of ["deleted", "hidden"] as const) {
    for (const stage of ["model", "dispatch"] as const) {
      const f = await fixture(t), work = await f.invocation();
      if (stage === "dispatch") await f.execute(work.running, async () => ({ decision: "send", reason: "Visible at judgment", text: "Source chat detail" }));
      await db.update(s.threadTable).set(mode === "deleted" ? { deletedAt: new Date() } : { listed: false })
        .where(eq(s.threadTable.threadId, f.thread.threadId));
      if (stage === "model") {
        let calls = 0;
        await assert.rejects(f.execute(work.running, async () => { calls++; return { decision: "skip", reason: "Must not read" }; }));
        assert.equal(calls, 0);
      } else {
        await new MessagingWorker(f.service, { sendText: async () => assert.fail("Hidden/deleted source must not send") }).drain();
        assert.equal((await f.outbound())[0].status, "canceled");
      }
    }
  }
});

test("the real invocation worker delegates approved reminder execution without starting the tool agent", { skip: !enabled }, async t => {
  const f = await fixture(t), work = await f.invocation("schedule");
  await db.update(s.agentInvocationTable).set({ status: "pending", workerId: null, leaseExpiresAt: null, fence: 0 })
    .where(eq(s.agentInvocationTable.id, work.running.id));
  const notification = new InitiativeExecutor(db, f.service, async () => ({ decision: "send", reason: "Approved schedule", text: "Time for your stretch." }));
  const executor = new ServiceInvocationExecutor({ getEnvironmentForBud: async () => assert.fail("Notification needs no computer"),
    startUserMessage: async () => assert.fail("Notification cannot start tool agent") } as never,
  undefined, () => true, false, undefined, undefined, undefined, notification);
  const errors: string[] = [];
  const worker = new InvocationWorker(executor, new InvocationRepository(db), code => errors.push(code), 1);
  t.after(() => worker.stop());
  assert.equal(await worker.runOnce(), true);
  assert.deepEqual(errors, []);
  const [finished] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, work.running.id));
  assert.equal(finished.status, "succeeded", finished.outcomeCode ?? "No outcome");
  assert.equal(finished.outcomeCode, "initiative_sent");
  assert.equal((await f.outbound()).length, 1);
});

test("scheduled phone reminders run in a reusable internal chat while a human approval still reserves Text Bud", { skip: !enabled }, async t => {
  const f = await fixture(t), repository = new InvocationRepository(db), automations = new Automations(db);
  const human = await repository.admit({ owner: f.owner, threadId: f.destination.thread_id, origin: "human",
    idempotencyKey: randomUUID(), text: "Ask me before continuing", model: "gpt-5.6-luna", reasoningEffort: "low" });
  const lease = await repository.claim("park-human", f.owner); assert.ok(lease); assert.equal(lease.id, human.invocation.id);
  await repository.start(lease); await repository.recordAction(lease, "ask", "ask_user_questions");
  const questionId = randomUUID();
  await db.insert(s.agentQuestionRequestTable).values({ questionRequestId: questionId, threadId: lease.threadId,
    turnId: lease.turnId, callId: "ask", clientId: randomUUID(), createdByUserId: f.owner,
    request: normalizeAskUserQuestionsRequest({ questions: [{ question_id: "continue", kind: "boolean", label: "Continue?" }] }) as unknown as Record<string, unknown> });
  await repository.parkQuestion(lease, "ask", questionId);
  const definition = { event_type: "schedule", name: "Stretch reminder", instruction: "Remind me to stretch",
    bud_id: f.budId, model_mode: "explicit", model: "gpt-5.6-luna", reasoning_effort: "low",
    target: { mode: "existing_thread", thread_id: f.destination.thread_id }, origin_thread_id: f.thread.threadId,
    latest_start_seconds: 3600, max_invocations_per_day: 10, data_access: { scopes: [], history_days: 7 },
    schedule: { local_time: "17:00", weekdays: [1, 2, 3, 4, 5, 6, 7], timezone: "UTC" }, notification: f.destination };
  const activate = async (value: unknown) => {
    const draft = await automations.create(f.owner, value);
    return automations.activate(f.owner, draft.automation_id, { expected_version: draft.version,
      expected_grant_version: 0, acknowledge_standing_work: true });
  };
  const phone = await activate(definition), { notification: _notification, ...ordinary } = definition;
  const normal = await activate(ordinary), admission = new AutomationAdmission(db);
  const occurrence = async (rule: typeof phone, sequence: number) => {
    const id = randomUUID();
    await db.insert(s.automationDeliveryTable).values({ id, automationId: rule.automation_id, revision: rule.active_revision!,
      scheduledFor: new Date(Date.now() + sequence * 1000), latestStartAt: new Date(Date.now() + 3600_000), createdByUserId: f.owner });
    assert.equal(await admission.admitNext(f.owner), true);
    return (await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.id, id)))[0];
  };
  const blocked = await occurrence(normal, 0), first = await occurrence(phone, 0);
  const errors: string[] = [];
  const notification = new InitiativeExecutor(db, f.service, async () => ({ decision: "send", reason: "Approved schedule", text: "Time to stretch." }));
  const executor = new ServiceInvocationExecutor({ getEnvironmentForBud: async () => assert.fail("Phone reminder needs no computer"),
    startUserMessage: async () => assert.fail("Phone reminder cannot use action tools") } as never,
  undefined, () => true, false, undefined, undefined, undefined, notification);
  const worker = new InvocationWorker(executor, repository, code => errors.push(code), 1); t.after(() => worker.stop());
  assert.equal(await worker.runOnce(), true);
  const [completed] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, first.invocationId!));
  assert.equal(completed.status, "succeeded"); assert.equal(completed.outcomeCode, "initiative_sent");
  assert.notEqual(completed.threadId, f.destination.thread_id);
  const [internal] = await db.select().from(s.threadTable).where(eq(s.threadTable.threadId, completed.threadId));
  assert.equal(internal.listed, false); assert.equal(internal.createdByUserId, f.owner);
  const second = await occurrence(phone, 1); assert.equal(await worker.runOnce(), true);
  const [again] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, second.invocationId!));
  assert.equal(again.threadId, completed.threadId); assert.equal(again.status, "succeeded");
  const [stillWaiting] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, human.invocation.id));
  assert.equal(stillWaiting.status, "waiting_for_user"); assert.equal(stillWaiting.reservesThread, true);
  assert.equal((await repository.pendingQuestionsForThread(f.owner, f.destination.thread_id))[0]?.request_id, questionId);
  assert.equal((await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, blocked.invocationId!)))[0].status, "pending");
  assert.equal(await worker.runOnce(), false); assert.deepEqual(errors, []);
  const delivered: string[] = [];
  await new MessagingWorker(f.service, { sendText: async request => { delivered.push(request.text);
    return { messageId: randomUUID(), status: "DELIVERED", service: "imessage" }; } }).drain();
  assert.deepEqual(delivered, ["Time to stretch.", "Time to stretch."]);
  assert.ok((await f.outbound()).every(row => row.threadId === f.destination.thread_id));
});

test("notification execution requires the rule's exact unlisted thread before evaluation and dispatch", { skip: !enabled }, async t => {
  for (const stage of ["model", "dispatch"] as const) {
    for (const loss of ["pointer", "listed"] as const) {
      const f = await fixture(t), work = await f.invocation("schedule");
      if (stage === "dispatch") await f.execute(work.running, async () => ({ decision: "send", reason: "Before change", text: "Do not send" }));
      if (loss === "pointer") await db.update(s.automationTable).set({ executionThreadId: f.thread.threadId }).where(eq(s.automationTable.id, work.ruleId));
      else await db.update(s.threadTable).set({ listed: true }).where(eq(s.threadTable.threadId, work.running.threadId));
      if (stage === "model") await assert.rejects(f.execute(work.running, async () => assert.fail("Unauthorized execution thread must not reach model")));
      else {
        await new MessagingWorker(f.service, { sendText: async () => assert.fail("Unauthorized execution thread must not send") }).drain();
        assert.equal((await f.outbound())[0].status, "canceled");
      }
    }
  }
});

test("permanently incomplete Google evidence skips instead of creating an endless retry", { skip: !enabled }, async t => {
  const f = await fixture(t), work = await f.invocation("gmail");
  t.mock.method(googleConnections, "readAuthorization", async () => ({ connection_id: f.googleId, email: "owner@example.test", grant_epoch: 1 }));
  await db.update(s.initiativeItemTable).set({ evidence: { id: "attachment-only", labelIds: ["INBOX"], internalDate: String(Date.now()),
    payload: { mimeType: "application/pdf", filename: "invoice.pdf", body: { attachmentId: "unread-attachment", size: 200 } } } })
    .where(eq(s.initiativeItemTable.id, work.itemId!));
  let modelCalls = 0;
  const outcome = await f.execute(work.running, async () => { modelCalls++; return { decision: "send", reason: "Must not infer attachment", text: "Invented" }; });
  assert.equal(outcome.reason, "initiative_skipped"); assert.equal(modelCalls, 0);
  assert.equal((await f.outbound()).length, 0);
  assert.equal((await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.automationId, work.ruleId))).length, 1);
});

test("queued content is canceled when applied feedback is edited, forgotten, reset or its source disappears", { skip: !enabled }, async t => {
  for (const change of ["edit", "remove", "reset", "source"] as const) {
    const f = await fixture(t), work = await f.invocation(), repo = new InvocationRepository(db);
    const source = await db.transaction(tx => insertThread(tx, { budId: f.budId, owner: f.owner, title: "Feedback", modelId: null, reasoningEffort: null }));
    const text = "Please keep proactive notification texts short.";
    const human = await repo.admit({ owner: f.owner, threadId: source.threadId, origin: "human", idempotencyKey: randomUUID(),
      text, model: "gpt-5.6-luna", reasoningEffort: "low" });
    const [running] = await db.update(s.agentInvocationTable).set({ status: "running", workerId: "feedback", fence: 1,
      leaseExpiresAt: new Date(Date.now() + 60_000) }).where(eq(s.agentInvocationTable.id, human.invocation.id)).returning();
    const preferences = new NotificationPreferencesService(db, async () => ({ text: "Keep proactive texts short.", quote: text }));
    await preferences.learn(running, new AbortController().signal);
    const learned = await preferences.inventory(f.owner); assert.equal(learned.entries.length, 1);
    await f.execute(work.running, async input => {
      assert.equal(input.context.notification_preferences?.[0].text, "Keep proactive texts short.");
      return { decision: "send", reason: "Before feedback changed", text: "Confirm dinner." };
    });
    if (change === "source") await db.update(s.threadTable).set({ deletedAt: new Date() }).where(eq(s.threadTable.threadId, source.threadId));
    else if (change === "reset") await preferences.mutate(f.owner, { expected_version: learned.version, action: "reset" });
    else if (change === "remove") await preferences.mutate(f.owner, { expected_version: learned.version, action: "remove", entry_id: learned.entries[0].id });
    else await preferences.mutate(f.owner, { expected_version: learned.version, action: "edit", entry_id: learned.entries[0].id, text: "Use two sentences." });
    await new MessagingWorker(f.service, { sendText: async () => assert.fail("Outdated preference content cannot send") }).drain();
    const [outbound] = await f.outbound(); assert.equal(outbound.status, "canceled", change);
    assert.equal(outbound.errorCode, "initiative_preferences_changed", change);
  }
});

test("graceful worker stop releases a tool-free notification and a fresh worker retries under a new fence", { skip: !enabled }, async t => {
  const f = await fixture(t), work = await f.invocation("schedule"), repository = new InvocationRepository(db);
  await db.update(s.agentInvocationTable).set({ status: "pending", workerId: null, leaseExpiresAt: null, fence: 0 })
    .where(eq(s.agentInvocationTable.id, work.running.id));
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const notification = new InitiativeExecutor(db, f.service, async (_input, options) => {
    entered();
    await new Promise<void>((_resolve, reject) => options.signal!.addEventListener("abort", () => reject(new Error("stopped")), { once: true }));
    return { decision: "send", reason: "Must not resume", text: "Stale reply" };
  });
  const serviceExecutor = (executor: InitiativeExecutor) => new ServiceInvocationExecutor({
    getEnvironmentForBud: async () => assert.fail("Notifications need no computer"),
    startUserMessage: async () => assert.fail("Notifications cannot use action tools"),
  } as never, undefined, () => true, false, undefined, undefined, undefined, executor);
  const errors: string[] = [];
  const worker = new InvocationWorker(serviceExecutor(notification), repository, code => errors.push(code), 1);
  t.after(() => worker.stop());
  worker.start(); await started;
  const [original] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, work.running.id));
  await worker.stop();
  const [interrupted] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, original.id));
  assert.deepEqual([interrupted.status, interrupted.reservesThread, interrupted.outcomeCode],
    ["retry_wait", false, "notification_execution_interrupted"]);
  assert.ok(interrupted.fence > original.fence); assert.equal((await f.outbound()).length, 0);
  await assert.rejects(repository.finish(original, "succeeded", "stale"), /lease_lost/);
  await f.say("The reminder is still useful; keep it brief.");
  await db.update(s.agentInvocationTable).set({ nextAttemptAt: new Date(0) }).where(eq(s.agentInvocationTable.id, original.id));
  const fresh = new InitiativeExecutor(db, f.service, async input => {
    assert.ok(input.context.conversations.some(row => row.text.includes("still useful")), "retry reloads current context");
    return { decision: "send", reason: "Approved reminder", text: "Time to stretch." };
  });
  const restarted = new InvocationWorker(serviceExecutor(fresh), new InvocationRepository(db), code => errors.push(code), 1);
  t.after(() => restarted.stop());
  assert.equal(await restarted.runOnce(), true);
  const [finished] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, original.id));
  assert.equal(finished.status, "succeeded"); assert.equal(finished.reservesThread, false);
  assert.ok(finished.fence > interrupted.fence); assert.equal((await f.outbound()).length, 1);
  assert.deepEqual(errors, []);
});

test("notification recovery settles committed decisions without replaying queued, sending or unknown texts", { skip: !enabled }, async t => {
  for (const method of ["stop", "expired"] as const) {
    for (const decision of ["pending", "sending", "unknown", "skip", "defer"] as const) {
      const f = await fixture(t), work = await f.invocation(), repository = new InvocationRepository(db);
      await f.execute(work.running, async () => decision === "skip" ? { decision: "skip", reason: "Resolved" }
        : decision === "defer" ? { decision: "defer", reason: "Review later", defer_until: new Date(Date.now() + 60_000).toISOString() }
          : { decision: "send", reason: "Helpful now", text: "Confirm dinner." });
      if (decision === "sending" || decision === "unknown") await db.update(s.messagingDeliveryTable)
        .set({ status: decision, startedAt: new Date(), attempts: 1 })
        .where(eq(s.messagingDeliveryTable.invocationId, work.running.id));
      const before = await f.outbound();
      const deliveryCount = (await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.automationId, work.ruleId))).length;
      if (method === "stop") await repository.finish(work.running, "needs_review", "execution_interrupted");
      else {
        await db.update(s.agentInvocationTable).set({ leaseExpiresAt: new Date(0) }).where(eq(s.agentInvocationTable.id, work.running.id));
        assert.equal(await repository.recoverExpired(f.owner), 1);
      }
      const [settled] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, work.running.id));
      assert.equal(settled.status, "succeeded", `${method}/${decision}`); assert.equal(settled.reservesThread, false);
      assert.equal(settled.outcomeCode, decision === "skip" ? "initiative_skipped" : decision === "defer" ? "initiative_deferred" : "initiative_sent");
      assert.deepEqual(await f.outbound(), before, "recovery does not touch provider state or create another outbox");
      assert.equal((await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.automationId, work.ruleId))).length,
        deliveryCount, "defer creates only its already committed next delivery");
      assert.equal(await repository.claim("must-not-replay", f.owner), null);
      const sent: string[] = [];
      await new MessagingWorker(f.service, { sendText: async request => { sent.push(request.text);
        return { messageId: randomUUID(), status: "DELIVERED", service: "imessage" }; } }).drain();
      assert.deepEqual(sent, decision === "pending" ? ["Confirm dinner."] : [], "uncertain or in-flight sends are never resent");
    }
  }
});

test("notification interruption retries are bounded and tool-bearing or ordinary work keeps review semantics", { skip: !enabled }, async t => {
  const f = await fixture(t), work = await f.invocation("schedule"), repository = new InvocationRepository(db);
  await db.update(s.agentInvocationTable).set({ status: "pending", workerId: null, leaseExpiresAt: null, fence: 0 })
    .where(eq(s.agentInvocationTable.id, work.running.id));
  for (let attempt = 1; attempt <= 3; attempt++) {
    const leased = await repository.claim(`attempt-${attempt}`, f.owner); assert.ok(leased);
    await repository.start(leased);
    await db.update(s.agentInvocationTable).set({ leaseExpiresAt: new Date(0) }).where(eq(s.agentInvocationTable.id, leased.id));
    await repository.recoverExpired(f.owner);
    const [interrupted] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, leased.id));
    assert.equal(interrupted.status, attempt === 3 ? "failed" : "retry_wait");
    assert.equal(interrupted.reservesThread, false, "every retry or exhausted attempt releases Bud capacity");
    await assert.rejects(repository.recordAction(leased, "stale", "terminal.run"), /lease_lost/);
    await db.update(s.agentInvocationTable).set({ nextAttemptAt: new Date(0) }).where(eq(s.agentInvocationTable.id, leased.id));
  }
  assert.equal(await repository.claim("exhausted", f.owner), null);
  for (const kind of ["ordinary", "tool", "canceled"] as const) {
    const target = await f.invocation("schedule");
    if (kind === "ordinary") {
      assert.ok(target.definition.event_type === "schedule");
      const { notification: _notification, ...definition } = target.definition;
      await db.update(s.automationRevisionTable).set({ definition }).where(eq(s.automationRevisionTable.automationId, target.ruleId));
    } else if (kind === "tool") {
      await repository.recordAction(target.running, "unexpected-tool", "terminal.run");
      await repository.completeAction(target.running, "unexpected-tool", { ok: true });
    } else await repository.requestCancel(f.owner, target.running.id);
    await repository.finish(target.running, "needs_review", "execution_interrupted");
    const [settled] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, target.running.id));
    assert.equal(settled.status, kind === "canceled" ? "canceled" : "needs_review");
    assert.equal(settled.reservesThread, kind !== "canceled");
  }
  assert.equal((await f.outbound()).length, 0);
});
