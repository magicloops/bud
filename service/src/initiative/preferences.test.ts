import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import * as s from "../db/schema.js";
import { NotificationPreferencesService, loadNotificationPreferences } from "./preferences.js";
import { loadInitiativeContext, initiativeContextVersion } from "./context.js";
import type { extractNotificationPreference } from "./preference-judge.js";

const enabled = process.env.BUD_DATA_DB_TEST === "1";
after(async () => { await pool.end(); });
const feedback = "Please make your proactive notifications shorter, one sentence is enough.";
const candidate = { text: "Keep proactive notifications to one sentence.", quote: feedback };
async function fixture(t: TestContext, extract: typeof extractNotificationPreference = async () => candidate) {
  const owner = `pref-${randomUUID()}`, budId = `bud_${randomUUID()}`, phoneId = randomUUID(), ruleId = `auto_${randomUUID()}`;
  await db.insert(s.authUserTable).values({ id: owner, name: "Test owner", email: `${owner}@example.test` });
  await db.insert(s.budTable).values({ budId, name: "Test Bud", createdByUserId: owner });
  const [thread] = await db.insert(s.threadTable).values({ budId, createdByUserId: owner }).returning();
  await db.insert(s.dataOwnerStateTable).values({ createdByUserId: owner });
  await db.insert(s.messagingConnectionTable).values({ id: phoneId, threadId: thread.threadId, status: "connected",
    fromNumber: "+15550000000", phoneNumber: `+1${Math.floor(1000000000 + Math.random() * 8999999999)}`,
    verifiedAt: new Date(), createdByUserId: owner });
  const definition = { event_type: "initiative", bud_id: budId, initiative: { google: [], conversation_history: false },
    notification: { channel: "imessage", connection_id: phoneId, thread_id: thread.threadId } };
  await db.insert(s.automationTable).values({ id: ruleId, draft: definition, state: "enabled", activeRevision: 1,
    createdByUserId: owner, updatedByUserId: owner });
  await db.insert(s.automationRevisionTable).values({ automationId: ruleId, revision: 1, definition,
    publicationBoundary: 0, grantVersion: 0, activatedByUserId: owner, createdByUserId: owner });
  const input = async (text = feedback, channel = true, onThread = thread.threadId) => {
    const [message] = await db.insert(s.messageTable).values({ threadId: onThread, clientId: randomUUID(), role: "user", content: text,
      createdByUserId: owner, metadata: channel ? { channel: "imessage", messaging_connection_id: phoneId } : {} }).returning();
    const [invocation] = await db.insert(s.agentInvocationTable).values({ id: `inv_${randomUUID()}`, turnId: randomUUID(),
      threadId: onThread, budId, inputMessageId: message.messageId, origin: "human", status: "running", fence: 1,
      workerId: "preference-test", leaseExpiresAt: new Date(Date.now() + 60_000), model: "gpt-6-luna", reasoningEffort: "low",
      idempotencyKey: randomUUID(), createdByUserId: owner }).returning();
    return invocation;
  };
  t.after(async () => {
    await db.delete(s.automationRevisionTable).where(eq(s.automationRevisionTable.createdByUserId, owner));
    await db.delete(s.automationTable).where(eq(s.automationTable.createdByUserId, owner));
    await db.delete(s.messagingConnectionTable).where(eq(s.messagingConnectionTable.createdByUserId, owner));
    await db.delete(s.agentInvocationTable).where(eq(s.agentInvocationTable.createdByUserId, owner));
    await db.delete(s.messageTable).where(eq(s.messageTable.createdByUserId, owner));
    await db.delete(s.threadTable).where(eq(s.threadTable.createdByUserId, owner));
    await db.delete(s.budTable).where(eq(s.budTable.createdByUserId, owner));
    await db.delete(s.dataOwnerStateTable).where(eq(s.dataOwnerStateTable.createdByUserId, owner));
    await db.delete(s.authUserTable).where(eq(s.authUserTable.id, owner));
  });
  return { owner, budId, phoneId, ruleId, definition, threadId: thread.threadId, input,
    service: new NotificationPreferencesService(db, extract) };
}

test("explicit feedback persists across service instances, is owner isolated and changes decision context", { skip: !enabled }, async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return candidate; });
  const other = await fixture(t), invocation = await f.input();
  const before = await loadInitiativeContext(f.owner, { conversations: false, historyDays: 30 });
  await f.service.learn(invocation, new AbortController().signal);
  await f.service.learn(invocation, new AbortController().signal);
  const saved = await new NotificationPreferencesService(db).inventory(f.owner);
  assert.equal(saved.entries.length, 1); assert.equal(saved.version, 1); assert.equal(calls, 1);
  assert.deepEqual(saved.entries[0].source, { thread_id: f.threadId, message_id: invocation.inputMessageId,
    invocation_id: invocation.id, channel: "imessage" });
  assert.equal(saved.entries[0].quote, feedback);
  assert.deepEqual((await other.service.inventory(other.owner)).entries, []);
  assert.deepEqual(await loadNotificationPreferences(other.owner), []);
  const after = await loadInitiativeContext(f.owner, { conversations: false, historyDays: 30 });
  assert.notEqual(initiativeContextVersion(before), initiativeContextVersion(after));
  assert.equal(after.notification_preferences?.[0].text, candidate.text);
  await assert.rejects(other.service.mutate(other.owner, { expected_version: 0, action: "remove", entry_id: saved.entries[0].id }), /preference_not_found/);
});

test("edit, forget, reset and disabled learning survive replay and version conflicts", { skip: !enabled }, async t => {
  const f = await fixture(t), invocation = await f.input();
  await f.service.learn(invocation, new AbortController().signal);
  let saved = await f.service.inventory(f.owner);
  saved = await f.service.mutate(f.owner, { expected_version: saved.version, action: "edit", entry_id: saved.entries[0].id, text: "Use two short sentences." });
  assert.equal(saved.entries[0].edited, true); assert.equal(saved.entries[0].quote, feedback);
  await assert.rejects(f.service.mutate(f.owner, { expected_version: 0, action: "reset" }), /preferences_changed/);
  saved = await f.service.mutate(f.owner, { expected_version: saved.version, action: "remove", entry_id: saved.entries[0].id });
  await f.service.learn(invocation, new AbortController().signal);
  assert.deepEqual((await f.service.inventory(f.owner)).entries, []);
  const next = await f.input(); await f.service.learn(next, new AbortController().signal);
  saved = await f.service.inventory(f.owner);
  saved = await f.service.mutate(f.owner, { expected_version: saved.version, action: "set_learning", learning_enabled: false });
  assert.equal((await loadNotificationPreferences(f.owner)).length, 1, "disable learning preserves existing preferences");
  saved = await f.service.mutate(f.owner, { expected_version: saved.version, action: "reset" });
  assert.equal(saved.learning_enabled, false);
  await f.service.learn(await f.input(), new AbortController().signal);
  assert.deepEqual((await f.service.inventory(f.owner)).entries, []);
  saved = await f.service.mutate(f.owner, { expected_version: saved.version, action: "set_learning", learning_enabled: true });
  await f.service.learn(next, new AbortController().signal);
  assert.deepEqual((await f.service.inventory(f.owner)).entries, [], "reset is not undone by replay after re-enable");
});

test("disable/reset while classifier runs wins and marks old input as consumed", { skip: !enabled }, async t => {
  let finish!: (value: typeof candidate) => void, started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const f = await fixture(t, async () => { started(); return new Promise(resolve => { finish = resolve; }); });
  const invocation = await f.input();
  const work = f.service.learn(invocation, new AbortController().signal);
  await entered;
  await f.service.mutate(f.owner, { expected_version: 0, action: "set_learning", learning_enabled: false });
  finish(candidate); await work;
  assert.deepEqual((await f.service.inventory(f.owner)).entries, []);
  await f.service.mutate(f.owner, { expected_version: 1, action: "set_learning", learning_enabled: true });
  await f.service.learn(invocation, new AbortController().signal);
  assert.deepEqual((await f.service.inventory(f.owner)).entries, []);
});

test("no rule, foreign identity, automation/agent origins, hidden or deleted inputs never reach classifier", { skip: !enabled }, async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return candidate; }), invocation = await f.input();
  for (const origin of ["automation", "agent"] as const) await f.service.learn({ ...invocation, origin }, new AbortController().signal);
  await f.service.learn({ ...invocation, createdByUserId: "foreign" }, new AbortController().signal);
  await db.update(s.automationTable).set({ state: "paused" }).where(eq(s.automationTable.id, f.ruleId));
  await f.service.learn(invocation, new AbortController().signal);
  await db.update(s.automationTable).set({ state: "enabled" }).where(eq(s.automationTable.id, f.ruleId));
  await db.update(s.messageTable).set({ metadata: { model_visible: false } }).where(eq(s.messageTable.messageId, invocation.inputMessageId));
  await f.service.learn(invocation, new AbortController().signal);
  await db.update(s.messageTable).set({ metadata: {} }).where(eq(s.messageTable.messageId, invocation.inputMessageId));
  await db.update(s.threadTable).set({ listed: false }).where(eq(s.threadTable.threadId, f.threadId));
  await f.service.learn(invocation, new AbortController().signal);
  await db.update(s.threadTable).set({ listed: true, deletedAt: new Date() }).where(eq(s.threadTable.threadId, f.threadId));
  await f.service.learn(invocation, new AbortController().signal);
  assert.equal(calls, 0);
});

test("stale lease, revoked phone/rule and forged quote cannot persist model output", { skip: !enabled }, async t => {
  for (const change of ["lease", "phone", "rule", "quote"] as const) {
    const f = await fixture(t, async () => {
      if (change === "lease") await db.update(s.agentInvocationTable).set({ fence: 2 }).where(eq(s.agentInvocationTable.createdByUserId, f.owner));
      if (change === "phone") await db.update(s.messagingConnectionTable).set({ status: "disconnected" }).where(eq(s.messagingConnectionTable.id, f.phoneId));
      if (change === "rule") await db.update(s.automationTable).set({ state: "paused" }).where(eq(s.automationTable.id, f.ruleId));
      return change === "quote" ? { ...candidate, quote: "invented user statement" } : candidate;
    });
    await f.service.learn(await f.input(), new AbortController().signal);
    assert.deepEqual((await f.service.inventory(f.owner)).entries, [], change);
  }
});

test("Bud chat feedback requires approved history and revocation/deletion removes learned context", { skip: !enabled }, async t => {
  let calls = 0;
  const f = await fixture(t, async () => { calls++; return candidate; });
  const [chat] = await db.insert(s.threadTable).values({ budId: f.budId, createdByUserId: f.owner }).returning();
  const invocation = await f.input(feedback, false, chat.threadId);
  await f.service.learn(invocation, new AbortController().signal); assert.equal(calls, 0);
  await db.update(s.automationRevisionTable).set({ definition: { ...f.definition, initiative: { google: [], conversation_history: true } } })
    .where(eq(s.automationRevisionTable.automationId, f.ruleId));
  await f.service.learn(invocation, new AbortController().signal); assert.equal(calls, 1);
  assert.equal((await loadNotificationPreferences(f.owner))[0].source.channel, "bud");
  await db.update(s.automationRevisionTable).set({ definition: f.definition }).where(eq(s.automationRevisionTable.automationId, f.ruleId));
  assert.deepEqual(await loadNotificationPreferences(f.owner), [], "withdrawn history permission fences context");
  await db.update(s.threadTable).set({ deletedAt: new Date() }).where(eq(s.threadTable.threadId, chat.threadId));
  assert.deepEqual((await f.service.inventory(f.owner)).entries, [], "deleted source content cannot leak through inventory");
});

test("preference state stays bounded and duplicate feedback refreshes one entry", { skip: !enabled }, async t => {
  let number = 0;
  const f = await fixture(t, async input => ({ text: `Notification preference ${number++}`, quote: input.text }));
  for (let index = 0; index < 22; index++) await f.service.learn(await f.input(`Please make notification ${index} shorter.`), new AbortController().signal);
  const saved = await f.service.inventory(f.owner);
  assert.equal(saved.entries.length, 20); assert.equal(saved.entries[0].text, "Notification preference 2");
  assert.equal(saved.entries[19].text, "Notification preference 21");
});

test("simultaneous explicit feedback merges under the owner lock without weakening manual-control fencing", { skip: !enabled }, async t => {
  let count = 0, release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture(t, async input => { if (++count === 2) release(); await barrier;
    return { text: input.text, quote: input.text }; });
  const first = await f.input("Please keep notification messages short."), second = await f.input("Please use a friendly tone in notifications.");
  await Promise.all([f.service.learn(first, new AbortController().signal), f.service.learn(second, new AbortController().signal)]);
  const saved = await f.service.inventory(f.owner);
  assert.equal(saved.version, 2); assert.equal(saved.entries.length, 2);
  assert.deepEqual(saved.entries.map(entry => entry.text).sort(), ["Please keep notification messages short.", "Please use a friendly tone in notifications."].sort());
  assert.equal("control_revision" in saved, false, "internal concurrency state is not an API field");
});

test("learning reference context excludes hidden previous notifications", { skip: !enabled }, async t => {
  const seen: Array<string | null> = [];
  const f = await fixture(t, async input => { seen.push(input.previousNotification); return null; });
  const [visible] = await db.insert(s.messageTable).values({ threadId: f.threadId, clientId: randomUUID(),
    role: "assistant", content: "Visible notification", createdByUserId: f.owner,
    createdAt: new Date(Date.now() - 3000), metadata: { initiative: true, model_visible: true } }).returning();
  await db.insert(s.messageTable).values({ threadId: f.threadId, clientId: randomUUID(),
    role: "assistant", content: "Hidden notification must not reach the classifier", createdByUserId: f.owner,
    createdAt: new Date(Date.now() - 2000), metadata: { initiative: true, model_visible: false } });
  await f.service.learn(await f.input(), new AbortController().signal);
  assert.deepEqual(seen, ["Visible notification"]);
  await db.update(s.messageTable).set({ metadata: { initiative: true, model_visible: false } })
    .where(eq(s.messageTable.messageId, visible.messageId));
  await f.service.learn(await f.input(), new AbortController().signal);
  assert.deepEqual(seen, ["Visible notification", null]);
});
