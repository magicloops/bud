import test, { after, before, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "../db/schema.js";
import { InvocationRepository } from "../agent/invocation-repository.js";
import { InvocationWorker } from "../agent/invocation-worker.js";
import { AgentConversationLoader } from "../agent/conversation-loader.js";
import { pool as conversationPool } from "../db/client.js";
import { MessagingService, hashMessagingValue } from "./service.js";
import { MessagingError, type MessagingConfig } from "./config.js";
import { parseSendblueWebhook, type SendblueWebhook } from "./sendblue.js";
import { MessagingWorker } from "./worker.js";

const enabled = process.env.BUD_DATA_DB_TEST === "1";
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 6 });
const database = drizzle(pool, { schema });
before(async () => {
  if (!enabled) return;
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && /test/i.test(url.pathname), "Use an isolated local test database");
  await pool.query("select 1 from messaging_connection limit 1");
});
after(async () => { await pool.end(); await conversationPool.end(); });

async function fixture(t: TestContext) {
  const suffix = randomUUID(), owner = `imessage-${suffix}`, other = `other-${suffix}`;
  const bud = schema.asBudId(`bud-${suffix}`), otherBud = schema.asBudId(`other-bud-${suffix}`);
  const phone = `+1555${randomInt(1000000, 9999999)}`;
  const cfg: MessagingConfig = { apiKey: "test", apiSecret: "test", fromNumber: "+15550000000",
    webhookSecret: "x".repeat(32), publicBaseUrl: "https://bud.example" };
  await database.insert(schema.authUserTable).values([
    { id: owner, email: `${owner}@example.test`, name: "Alice", emailVerified: true },
    { id: other, email: `${other}@example.test`, name: "Bob", emailVerified: true },
  ]);
  await database.insert(schema.budTable).values([
    { budId: bud, name: "Alice's Bud", createdByUserId: owner, tenantId: "test-tenant" },
    { budId: otherBud, name: "Bob's Bud", createdByUserId: other },
  ]);
  t.after(async () => {
    await database.delete(schema.budTable).where(inArray(schema.budTable.budId, [bud, otherBud]));
    await database.delete(schema.authUserTable).where(inArray(schema.authUserTable.id, [owner, other]));
  });
  const service = new MessagingService(database, () => cfg, () => true);
  function inbound(text: string, overrides: Partial<Extract<SendblueWebhook, { kind: "message" }>> = {}) {
    const event = parseSendblueWebhook({ message_handle: randomUUID(), is_outbound: false,
      from_number: phone, to_number: cfg.fromNumber, status: "RECEIVED", content: text,
      date_sent: new Date().toISOString(), service: "iMessage" }, cfg.fromNumber);
    assert.equal(event.kind, "message");
    return { ...event as Extract<SendblueWebhook, { kind: "message" }>, ...overrides };
  }
  async function link() {
    const pending = await service.begin(owner, bud, phone);
    assert.deepEqual(await service.receive(inbound(pending.message)), { verified: true });
    return pending.connection;
  }
  const messages = () => database.select().from(schema.messageTable).where(eq(schema.messageTable.createdByUserId, owner));
  const deliveries = () => database.select().from(schema.messagingDeliveryTable).where(eq(schema.messagingDeliveryTable.createdByUserId, owner));
  const invocations = () => database.select().from(schema.agentInvocationTable).where(eq(schema.agentInvocationTable.createdByUserId, owner));
  async function running(threadId: string, channel: "imessage" | "web" = "imessage") {
    const [connection] = await database.select().from(schema.messagingConnectionTable).where(and(
      eq(schema.messagingConnectionTable.createdByUserId, owner), eq(schema.messagingConnectionTable.status, "connected")));
    const admitted = await new InvocationRepository(database).admit({ owner, threadId, origin: "human",
      idempotencyKey: randomUUID(), text: "Where is dinner?", model: "gpt-5.6-luna", reasoningEffort: "low",
      metadata: channel === "imessage" ? { channel, messaging_connection_id: connection.id } : {} });
    const [row] = await database.update(schema.agentInvocationTable).set({ status: "running", workerId: "fixture-worker",
      fence: 7, leaseExpiresAt: new Date(Date.now() + 60_000) }).where(eq(schema.agentInvocationTable.id, admitted.invocation.id)).returning();
    return row;
  }
  async function final(invocation: typeof schema.agentInvocationTable.$inferSelect, content = "Dinner is at Chez Bud.") {
    return database.transaction(async tx => {
      const [message] = await tx.insert(schema.messageTable).values({ clientId: randomUUID(), threadId: invocation.threadId,
        role: "assistant", content, createdByUserId: owner, tenantId: "test-tenant", metadata: { turn_id: invocation.turnId } }).returning();
      const queued = await service.queueFinal(tx, { owner, threadId: invocation.threadId, turnId: invocation.turnId,
        messageId: message.messageId, text: content });
      return { message, queued };
    });
  }
  return { owner, other, bud, otherBud, phone, cfg, service, inbound, link, messages, deliveries, invocations, running, final };
}
function code(expected: string) { return (error: unknown) => error instanceof MessagingError && error.code === expected; }

async function lockRow(t: TestContext, table: "messaging_connection" | "agent_invocation" | "thread", id: string) {
  const client = await pool.connect();
  await client.query("begin");
  await client.query(`select * from ${table} where ${table === "thread" ? "thread_id" : "id"} = $1 for no key update`, [id]);
  const { rows: [{ pid }] } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
  let held = true;
  const release = async () => { if (held) { held = false; await client.query("commit"); client.release(); } };
  t.after(release);
  return { pid, release };
}

async function waitForBlockedQuery(pid: number) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const { rows: [{ blocked }] } = await pool.query<{ blocked: boolean }>(
      "select exists (select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))) as blocked", [pid]);
    if (blocked) return;
    await delay(10);
  }
  assert.fail("Expected the operation to wait on the held PostgreSQL row lock");
}

test("verification binds only the stated phone, line and owned Bud; plaintext challenge never persists", { skip: !enabled }, async t => {
  const f = await fixture(t);
  await assert.rejects(f.service.begin(f.owner, f.otherBud, f.phone), code("imessage_not_found"));
  const challenge = await f.service.begin(f.owner, f.bud, f.phone);
  const [stored] = await database.select().from(schema.messagingConnectionTable).where(eq(schema.messagingConnectionTable.id, challenge.connection.connection_id));
  assert.equal(stored.challengeHash, hashMessagingValue(challenge.code));
  assert.ok(!JSON.stringify(stored).includes(challenge.code));
  assert.equal(stored.createdByUserId, f.owner);
  assert.equal(stored.tenantId, "test-tenant");
  assert.deepEqual(await f.service.receive(f.inbound(challenge.message, { from: "+15559999999" })), { ignored: true });
  assert.deepEqual(await f.service.receive(f.inbound(challenge.message, { to: "+15558888888" })), { ignored: true });
  assert.deepEqual(await f.service.receive(f.inbound(`BUD ${"0".repeat(32)}`)), { ignored: true });
  assert.equal((await f.invocations()).length, 0);
  assert.deepEqual(await f.service.receive(f.inbound(challenge.message)), { verified: true });
  assert.deepEqual(await f.service.receive(f.inbound(challenge.message)), { ignored: true });
  const inventory = await f.service.inventory(f.owner);
  assert.equal(inventory.connection?.status, "connected");
  assert.deepEqual(inventory.buds.map(b => b.bud_id), [f.bud]);
  assert.equal((await f.service.inventory(f.other)).connection, null);
  assert.equal((await f.deliveries()).length, 1);
  assert.equal((await f.messages())[0].role, "assistant");
  assert.equal((await f.messages())[0].tenantId, "test-tenant");
  assert.equal((await f.invocations()).length, 0, "A verification message never runs the agent");
});

test("expired codes and duplicate pairing attempts cannot activate or replace a connection", { skip: !enabled }, async t => {
  const f = await fixture(t);
  const challenge = await f.service.begin(f.owner, f.bud, f.phone);
  await assert.rejects(f.service.begin(f.owner, f.bud, f.phone), code("imessage_connection_exists"));
  await database.update(schema.messagingConnectionTable).set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(schema.messagingConnectionTable.id, challenge.connection.connection_id));
  assert.deepEqual(await f.service.receive(f.inbound(challenge.message)), { ignored: true });
  const replacement = await f.service.begin(f.owner, f.bud, f.phone);
  assert.equal(replacement.connection.thread_id, challenge.connection.thread_id);
  assert.notEqual(replacement.code, challenge.code);
  assert.deepEqual(await f.service.receive(f.inbound(challenge.message)), { ignored: true });
  assert.deepEqual(await f.service.receive(f.inbound(replacement.message)), { verified: true });
  const competing = await f.service.begin(f.other, f.otherBud, f.phone);
  assert.deepEqual(await f.service.receive(f.inbound(competing.message)), { ignored: true });
  assert.equal((await f.service.inventory(f.other)).connection?.status, "pending");
  assert.equal((await f.service.inventory(f.owner)).connection?.status, "connected");
});

test("concurrent pairing serializes one active connection per owner and one verified owner per phone", { skip: !enabled }, async t => {
  const f = await fixture(t);
  const attempts = await Promise.allSettled([f.service.begin(f.owner, f.bud, f.phone), f.service.begin(f.owner, f.bud, f.phone)]);
  const successful = attempts.filter(attempt => attempt.status === "fulfilled");
  assert.equal(successful.length, 1);
  const rejected = attempts.find(attempt => attempt.status === "rejected");
  assert.ok(rejected && code("imessage_connection_exists")(rejected.reason));
  const alice = successful[0].value;
  const bob = await f.service.begin(f.other, f.otherBud, f.phone);
  const results = await Promise.all([f.service.receive(f.inbound(alice.message)), f.service.receive(f.inbound(bob.message))]);
  assert.equal(results.filter(result => "verified" in result).length, 1);
  assert.equal(results.filter(result => "ignored" in result).length, 1);
  const rows = await database.select().from(schema.messagingConnectionTable).where(inArray(schema.messagingConnectionTable.createdByUserId, [f.owner, f.other]));
  assert.equal(rows.filter(row => row.status === "connected").length, 1);
  assert.equal(rows.filter(row => row.status === "pending").length, 1);
});

test("two connected owners retain separate inventories, admissions and disconnect authority", { skip: !enabled }, async t => {
  const f = await fixture(t), alice = await f.link();
  const otherPhone = "+15559999999";
  const bob = await f.service.begin(f.other, f.otherBud, otherPhone);
  await f.service.receive(f.inbound(bob.message, { from: otherPhone }));
  await Promise.all([f.service.receive(f.inbound("Alice's calendar")),
    f.service.receive(f.inbound("Bob's calendar", { from: otherPhone }))]);
  const [aliceInventory, bobInventory] = await Promise.all([f.service.inventory(f.owner), f.service.inventory(f.other)]);
  assert.equal(aliceInventory.connection?.thread_id, alice.thread_id);
  assert.equal(bobInventory.connection?.thread_id, bob.connection.thread_id);
  assert.deepEqual(bobInventory.buds.map(bud => bud.bud_id), [f.otherBud]);
  assert.ok(aliceInventory.deliveries.every(delivery => !bobInventory.deliveries.some(other => other.delivery_id === delivery.delivery_id)));
  const bobInvocations = await database.select().from(schema.agentInvocationTable).where(eq(schema.agentInvocationTable.createdByUserId, f.other));
  assert.equal((await f.invocations()).length, 1);
  assert.equal(bobInvocations.length, 1);
  assert.equal(bobInvocations[0].threadId, bob.connection.thread_id);
  await f.service.disconnect(f.other);
  assert.equal((await f.service.inventory(f.owner)).connection?.status, "connected");
  assert.equal((await f.service.inventory(f.other)).connection, null);
  assert.deepEqual(await f.service.receive(f.inbound("Alice is still connected")), { admitted: true });
  assert.deepEqual(await f.service.receive(f.inbound("Bob is disconnected", { from: otherPhone })), { ignored: true });
  assert.equal((await f.invocations()).length, 2);
});

test("simultaneous owners on one provider number keep their conversations and delivered replies separate", { skip: !enabled }, async t => {
  const f = await fixture(t), otherPhone = "+15559990002";
  const participants = [
    { owner: f.owner, bud: f.bud, phone: f.phone, fact: "Alice's dinner is at Cedar Room.", reply: "Your dinner is at Cedar Room." },
    { owner: f.other, bud: f.otherBud, phone: otherPhone, fact: "Bob's dinner is at Juniper Cafe.", reply: "Your dinner is at Juniper Cafe." },
  ];
  const links = await Promise.all(participants.map(person => f.service.begin(person.owner, person.bud, person.phone)));
  assert.notEqual(links[0].connection.thread_id, links[1].connection.thread_id);
  const verified = await Promise.all(links.map((link, index) => f.service.receive(f.inbound(link.message, { from: participants[index].phone }))));
  assert.deepEqual(verified, [{ verified: true }, { verified: true }]);
  const admitted = await Promise.all(participants.map(person => f.service.receive(f.inbound(person.fact, { from: person.phone }))));
  assert.deepEqual(admitted, [{ admitted: true }, { admitted: true }]);

  const invocations = await database.select().from(schema.agentInvocationTable)
    .where(inArray(schema.agentInvocationTable.createdByUserId, participants.map(person => person.owner)));
  assert.equal(invocations.length, 2);
  const workerErrors: string[] = [];
  const agentWorker = new InvocationWorker({ async preflight() { return "ready"; }, async execute(invocation) {
    const index = participants.findIndex(person => person.owner === invocation.createdByUserId);
    assert.ok(index >= 0);
    const person = participants[index];
    assert.equal(invocation.threadId, links[index].connection.thread_id);
    assert.equal(invocation.budId, person.bud);
    await database.transaction(async tx => {
      const [message] = await tx.insert(schema.messageTable).values({ clientId: randomUUID(), threadId: invocation.threadId,
        role: "assistant", content: person.reply, createdByUserId: person.owner, tenantId: invocation.tenantId,
        metadata: { turn_id: invocation.turnId, segment_kind: "final" } }).returning();
      assert.equal(await f.service.queueFinal(tx, { owner: person.owner, threadId: invocation.threadId,
        turnId: invocation.turnId, messageId: message.messageId, text: person.reply }), true);
    });
    return { status: "succeeded" };
  } }, new InvocationRepository(database), error => workerErrors.push(error));
  t.after(() => agentWorker.stop());
  assert.deepEqual(await Promise.all([agentWorker.runOnce(), agentWorker.runOnce()]), [true, true]);
  assert.deepEqual(workerErrors, []);
  const restarted = new MessagingService(database, () => f.cfg, () => true);
  const loader = new AgentConversationLoader();
  for (const [index, person] of participants.entries()) {
    const connection = (await restarted.inventory(person.owner)).connection!;
    assert.equal(connection.thread_id, links[index].connection.thread_id);
    assert.equal(connection.phone_number, person.phone);
    const context = JSON.stringify(await loader.load(connection.thread_id));
    assert.ok(context.includes(person.fact) && context.includes(person.reply));
    assert.ok(!context.includes(participants[1 - index].fact) && !context.includes(participants[1 - index].reply),
      "The real model-context loader sees only this phone's owned conversation");
    assert.deepEqual(await restarted.receive(f.inbound("Where is my dinner?", { from: person.phone })), { admitted: true });
    assert.equal((await restarted.inventory(person.owner)).connection?.thread_id, connection.thread_id);
  }
  const sent: { to: string; text: string; id: string }[] = [];
  const transport = { async sendText(input: { to: string; text: string; idempotencyKey?: string }) {
    sent.push({ to: input.to, text: input.text, id: input.idempotencyKey! });
    return { messageId: randomUUID(), status: "DELIVERED" as const, service: "imessage" as const };
  } };
  const worker = new MessagingWorker(restarted, transport);
  await Promise.all([worker.drain(), new MessagingWorker(restarted, transport).drain()]);
  await worker.drain();
  assert.equal(sent.length, 4, "Exactly two welcome texts and each owner's reply are delivered");
  for (const person of participants) {
    const own = sent.filter(send => send.to === person.phone);
    assert.equal(own.length, 2);
    assert.ok(own.some(send => send.text === person.reply));
    assert.ok(!own.some(send => send.text === participants.find(other => other.owner !== person.owner)!.reply));
    const stored = await database.select().from(schema.messagingDeliveryTable)
      .where(and(eq(schema.messagingDeliveryTable.createdByUserId, person.owner), eq(schema.messagingDeliveryTable.direction, "outbound")));
    assert.ok(stored.every(row => row.status === "delivered" && row.toNumber === person.phone && row.fromNumber === f.cfg.fromNumber));
    assert.deepEqual(new Set(own.map(send => send.id)), new Set(stored.map(row => row.id)));
  }
});

test("texting before account connection is ignored and only a fresh phone challenge activates the selected account", { skip: !enabled }, async t => {
  const f = await fixture(t);
  const beforeLink = f.inbound("Read my email before I have connected", { sentAt: new Date(Date.now() - 60_000).toISOString() });
  assert.deepEqual(await f.service.receive(beforeLink), { ignored: true });
  assert.equal((await f.messages()).length, 0);
  assert.equal((await f.invocations()).length, 0);
  assert.equal((await f.deliveries()).length, 0);
  const link = await f.service.begin(f.owner, f.bud, f.phone);
  assert.deepEqual(await f.service.receive(f.inbound("Just entering my number is not verification")), { ignored: true });
  assert.equal((await f.invocations()).length, 0);
  assert.deepEqual(await f.service.receive(f.inbound(link.message)), { verified: true });
  assert.deepEqual(await f.service.receive(beforeLink), { ignored: true }, "A delayed pre-link webhook never becomes a new command");
  assert.deepEqual(await f.service.receive(f.inbound("Now help with my dinner")), { admitted: true });
  const [invocation] = await f.invocations();
  assert.equal(invocation.createdByUserId, f.owner);
  assert.equal(invocation.threadId, link.connection.thread_id);
  assert.deepEqual((await f.messages()).filter(row => row.role === "user").map(row => row.content), ["Now help with my dinner"]);
  assert.equal((await f.service.inventory(f.other)).connection, null);
});

test("another account's challenge and known provider message cannot take over a verified phone or cross owners", { skip: !enabled }, async t => {
  const f = await fixture(t), original = await f.link();
  const competing = await f.service.begin(f.other, f.otherBud, f.phone);
  assert.deepEqual(await f.service.receive(f.inbound(competing.message)), { ignored: true });
  assert.equal((await f.service.inventory(f.owner)).connection?.connection_id, original.connection_id);
  assert.equal((await f.service.inventory(f.other)).connection?.status, "pending");
  const event = f.inbound("Alice private request");
  assert.deepEqual(await f.service.receive(event), { admitted: true });
  assert.equal((await f.invocations())[0].createdByUserId, f.owner);

  await f.service.disconnect(f.other);
  const otherPhone = "+15559990003", other = await f.service.begin(f.other, f.otherBud, otherPhone);
  assert.deepEqual(await f.service.receive(f.inbound(other.message, { from: otherPhone })), { verified: true });
  const replay = { ...event, from: otherPhone, text: "Pretend this known receipt belongs to Bob" };
  assert.deepEqual(await f.service.receive(replay), { duplicate: true });
  assert.deepEqual(await f.service.receive(event), { duplicate: true });
  const bobInvocations = await database.select().from(schema.agentInvocationTable)
    .where(eq(schema.agentInvocationTable.createdByUserId, f.other));
  assert.equal(bobInvocations.length, 0);
  const [receipt] = await database.select().from(schema.messagingDeliveryTable)
    .where(eq(schema.messagingDeliveryTable.providerMessageId, event.messageId));
  assert.equal(receipt.createdByUserId, f.owner);
  assert.equal(receipt.threadId, original.thread_id);
  assert.equal(receipt.connectionId, original.connection_id);
  assert.equal(receipt.text, "Alice private request");
  assert.deepEqual(await f.service.receive(f.inbound("Bob's fresh request", { from: otherPhone })), { admitted: true });
  const [bob] = await database.select().from(schema.agentInvocationTable).where(eq(schema.agentInvocationTable.createdByUserId, f.other));
  assert.equal(bob.threadId, other.connection.thread_id);
  assert.equal((await f.invocations()).length, 1);
});

test("incoming texts after three hours and a service restart retain their thread, owner and tenant", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link();
  const threeHoursAgo = new Date(Date.now() - 3 * 60 * 60_000);
  await database.update(schema.messagingConnectionTable).set({ verifiedAt: new Date(threeHoursAgo.getTime() - 1000) })
    .where(eq(schema.messagingConnectionTable.id, connection.connection_id));
  assert.deepEqual(await f.service.receive(f.inbound("Dinner at seven", { sentAt: threeHoursAgo.toISOString() })), { admitted: true });
  const restarted = new MessagingService(database, () => f.cfg, () => true);
  assert.deepEqual(await restarted.receive(f.inbound("What's the dinner location?")), { admitted: true });
  const messages = (await f.messages()).filter(message => message.role === "user");
  assert.equal(messages.length, 2);
  assert.ok(messages.every(message => message.threadId === connection.thread_id && message.createdByUserId === f.owner && message.tenantId === "test-tenant"));
  assert.ok(messages.every(message => message.metadata.channel === "imessage" && message.metadata.messaging_connection_id === connection.connection_id));
  const invocations = await f.invocations();
  assert.equal(invocations.length, 2);
  assert.ok(invocations.every(invocation => invocation.threadId === connection.thread_id && invocation.createdByUserId === f.owner && invocation.origin === "human"));
  assert.equal((await restarted.inventory(f.owner)).connection?.thread_id, connection.thread_id);
});

test("concurrent duplicate inbound delivery admits one message and rejects unknown or pre-link senders", { skip: !enabled }, async t => {
  const f = await fixture(t);
  await f.link();
  const inbound = f.inbound("Check my calendar");
  const results = await Promise.all([f.service.receive(inbound), f.service.receive(inbound), f.service.receive(inbound)]);
  assert.equal(results.filter(result => "admitted" in result).length, 1);
  assert.equal(results.filter(result => "duplicate" in result).length, 2);
  assert.equal((await f.invocations()).length, 1);
  assert.equal((await f.messages()).filter(message => message.role === "user").length, 1);
  for (const bad of [f.inbound("Unknown", { from: "+15559999999" }),
    f.inbound("Pre-link", { sentAt: new Date(Date.now() - 60_000).toISOString() }),
    f.inbound("Future", { sentAt: new Date(Date.now() + 60 * 60_000).toISOString() })]) {
    assert.deepEqual(await f.service.receive(bad), { ignored: true });
  }
  assert.equal((await f.invocations()).length, 1);
});

test("a receipt write failure rolls back the admitted user message and invocation", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link();
  const event = f.inbound("This must commit atomically");
  // Reserve this provider handle on a different receipt key to force the last insert to fail.
  const [outgoing] = await f.deliveries();
  await database.update(schema.messagingDeliveryTable).set({ providerMessageId: event.messageId }).where(eq(schema.messagingDeliveryTable.id, outgoing.id));
  await assert.rejects(f.service.receive(event));
  assert.equal((await f.invocations()).length, 0);
  assert.equal((await f.messages()).filter(message => message.role === "user").length, 0);
  await database.update(schema.messagingDeliveryTable).set({ providerMessageId: null }).where(eq(schema.messagingDeliveryTable.id, outgoing.id));
  assert.deepEqual(await f.service.receive(event), { admitted: true });
  assert.equal((await f.invocations())[0].threadId, connection.thread_id);
});

test("STOP cancels queued output and disconnects admission; relinking preserves the canonical thread", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link();
  assert.deepEqual(await f.service.receive(f.inbound("STOP")), { disconnected: true });
  assert.equal((await f.service.inventory(f.owner)).connection, null);
  assert.ok((await f.deliveries()).every(delivery => delivery.status === "canceled"));
  assert.deepEqual(await f.service.receive(f.inbound("Where is dinner?")), { ignored: true });
  assert.equal((await f.invocations()).length, 0);
  const replacement = await f.service.begin(f.owner, f.bud, f.phone);
  assert.equal(replacement.connection.thread_id, connection.thread_id);
  await f.service.receive(f.inbound(replacement.message));
  assert.deepEqual(await f.service.receive(f.inbound("Where is dinner?")), { admitted: true });
});

test("standalone provider opt-outs revoke local channel authority without invoking the agent", { skip: !enabled }, async t => {
  const f = await fixture(t);
  for (const command of ["unsubscribe", "cancel", "opt out", "revoke", "end", "quit", "cancel messages"]) {
    await f.link();
    assert.deepEqual(await f.service.receive(f.inbound(` ${command.toUpperCase()} `)), { disconnected: true });
    assert.equal((await f.service.inventory(f.owner)).connection, null);
    assert.ok((await f.deliveries()).every(delivery => delivery.status === "canceled"));
  }
  assert.equal((await f.invocations()).length, 0);
});

test("tool sends require the linked owner/thread and a live uncanceled invocation fence", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link();
  const invocation = await f.running(connection.thread_id);
  const input = { owner: f.owner, threadId: connection.thread_id, turnId: invocation.turnId, invocationId: invocation.id,
    invocationFence: invocation.fence, workerId: invocation.workerId!, callId: "tool-call", text: "Dinner is at Chez Bud." };
  for (const changed of [{ owner: f.other }, { threadId: randomUUID() }, { invocationFence: 6 }, { workerId: "old-worker" }, { turnId: "another-turn" }]) {
    await assert.rejects(f.service.sendFromTool({ ...input, ...changed }));
  }
  const first = await f.service.sendFromTool(input);
  assert.deepEqual(await f.service.sendFromTool(input), first);
  assert.equal(first.status, "pending");
  await assert.rejects(f.service.sendFromTool({ ...input, text: "Different content" }), code("imessage_idempotency_conflict"));
  const delivered = (await f.deliveries()).find(delivery => delivery.id === first.delivery_id)!;
  assert.equal(delivered.toNumber, f.phone);
  assert.equal(delivered.fromNumber, f.cfg.fromNumber);
  assert.equal(delivered.threadId, connection.thread_id);
  assert.equal(delivered.createdByUserId, f.owner);
  await database.update(schema.agentInvocationTable).set({ cancelRequestedAt: new Date() }).where(eq(schema.agentInvocationTable.id, invocation.id));
  await assert.rejects(f.service.sendFromTool({ ...input, callId: "after-cancel" }), code("imessage_invocation_unavailable"));
  await database.update(schema.agentInvocationTable).set({ cancelRequestedAt: null, leaseExpiresAt: new Date(Date.now() - 1000) }).where(eq(schema.agentInvocationTable.id, invocation.id));
  await assert.rejects(f.service.sendFromTool({ ...input, callId: "after-expiry" }), code("imessage_invocation_unavailable"));
  assert.equal((await f.deliveries()).length, 2);
});

test("tool dispatch rechecks lease expiry after connection and invocation row lock waits", { skip: !enabled }, async t => {
  for (const table of ["messaging_connection", "agent_invocation"] as const) await t.test(table, async child => {
    const f = await fixture(child), connection = await f.link(), invocation = await f.running(connection.thread_id);
    await database.update(schema.agentInvocationTable).set({ leaseExpiresAt: new Date(Date.now() + 1000) })
      .where(eq(schema.agentInvocationTable.id, invocation.id));
    const held = await lockRow(child, table, table === "messaging_connection" ? connection.connection_id : invocation.id);
    const outcome = f.service.sendFromTool({ owner: f.owner, threadId: connection.thread_id, turnId: invocation.turnId,
      invocationId: invocation.id, invocationFence: invocation.fence, workerId: invocation.workerId!, callId: "expired-after-wait", text: "Must not be sent" })
      .then(value => ({ value, error: null }), error => ({ value: null, error }));
    try {
      await waitForBlockedQuery(held.pid);
      await delay(1100);
    } finally { await held.release(); }
    assert.ok(code("imessage_invocation_unavailable")((await outcome).error));
    assert.equal((await f.deliveries()).length, 1, "Only the verification welcome remains queued");
  });
});

test("a linking challenge cannot activate after expiry while waiting for thread authority", { skip: !enabled }, async t => {
  const f = await fixture(t), challenge = await f.service.begin(f.owner, f.bud, f.phone);
  await database.update(schema.messagingConnectionTable).set({ expiresAt: new Date(Date.now() + 1000) })
    .where(eq(schema.messagingConnectionTable.id, challenge.connection.connection_id));
  const held = await lockRow(t, "thread", challenge.connection.thread_id);
  const outcome = f.service.receive(f.inbound(challenge.message));
  try {
    await waitForBlockedQuery(held.pid);
    await delay(1100);
  } finally { await held.release(); }
  assert.deepEqual(await outcome, { ignored: true });
  assert.equal((await f.deliveries()).length, 0);
  assert.equal((await f.service.inventory(f.owner)).connection?.status, "pending");
});

test("relinking the same thread cannot redirect an old incoming invocation to the replacement phone", { skip: !enabled }, async t => {
  const f = await fixture(t), original = await f.link(), invocation = await f.running(original.thread_id);
  await f.service.disconnect(f.owner);
  const phone = "+15558885555", replacement = await f.service.begin(f.owner, f.bud, phone);
  await f.service.receive(f.inbound(replacement.message, { from: phone }));
  assert.equal(replacement.connection.thread_id, original.thread_id);
  await assert.rejects(f.service.sendFromTool({ owner: f.owner, threadId: original.thread_id, turnId: invocation.turnId,
    invocationId: invocation.id, invocationFence: invocation.fence, workerId: invocation.workerId!, callId: "stale-phone", text: "Old phone request" }), code("imessage_disconnected"));
  assert.equal((await f.deliveries()).length, 2, "No old-invocation message was queued to the new connection");
  const web = await f.running(original.thread_id, "web");
  const sent = await f.service.sendFromTool({ owner: f.owner, threadId: original.thread_id, turnId: web.turnId,
    invocationId: web.id, invocationFence: web.fence, workerId: web.workerId!, callId: "new-web-request", text: "Explicit web request" });
  assert.equal((await f.deliveries()).find(row => row.id === sent.delivery_id)?.toNumber, phone);
});

test("incoming-turn finals use the canonical assistant row; web-only turns are not automatically texted", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link();
  const incoming = await f.running(connection.thread_id);
  const final = await f.final(incoming);
  assert.equal(final.queued, true);
  const outgoing = (await f.deliveries()).find(row => row.sourceKey === `final:${final.message.messageId}`)!;
  assert.equal(outgoing.messageId, final.message.messageId);
  assert.equal(outgoing.text, final.message.content);
  await database.transaction(tx => f.service.queueFinal(tx, { owner: f.owner, threadId: connection.thread_id,
    turnId: incoming.turnId, messageId: final.message.messageId, text: final.message.content }));
  assert.equal((await f.deliveries()).length, 2);
  const web = await f.running(connection.thread_id, "web");
  assert.equal((await f.final(web, "This answer stays on the web.")).queued, false);
  assert.equal((await f.deliveries()).length, 2);
});

test("an explicit tool response prevents duplicate final delivery and unlink fences queued invocation access", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link();
  const invocation = await f.running(connection.thread_id);
  await f.service.sendFromTool({ owner: f.owner, threadId: connection.thread_id, turnId: invocation.turnId,
    invocationId: invocation.id, invocationFence: invocation.fence, workerId: invocation.workerId!, callId: "answer", text: "Dinner at seven." });
  assert.equal((await f.final(invocation, "Sent you the location.")).queued, true);
  assert.equal((await f.deliveries()).length, 2);
  await f.service.assertInvocationConnection(invocation);
  await f.service.disconnect(f.owner);
  await assert.rejects(f.service.assertInvocationConnection(invocation), code("imessage_disconnected"));
  assert.ok((await f.deliveries()).every(row => row.status === "canceled"));
});

test("deleting Text Bud keeps verification and starts a fresh owned chat on the next text", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link();
  await f.service.receive(f.inbound("This belongs only to the deleted conversation"));
  const byId = (a: typeof schema.messageTable.$inferSelect, b: typeof schema.messageTable.$inferSelect) => a.messageId.localeCompare(b.messageId);
  const previousMessages = (await f.messages()).sort(byId);
  const [verified] = await database.select().from(schema.messagingConnectionTable)
    .where(eq(schema.messagingConnectionTable.id, connection.connection_id));
  const deletedAt = new Date();
  await database.update(schema.threadTable).set({ deletedAt, modelId: "gpt-5.6-luna", reasoningEffort: "low" })
    .where(eq(schema.threadTable.threadId, connection.thread_id));
  assert.equal((await f.service.inventory(f.owner)).connection?.status, "connected");
  await assert.rejects(f.service.begin(f.owner, f.bud, f.phone), code("imessage_connection_exists"));

  const restarted = new MessagingService(database, () => f.cfg, () => true);
  assert.deepEqual(await restarted.receive(f.inbound("Where is dinner now?")), { admitted: true });
  const [current] = await database.select().from(schema.messagingConnectionTable)
    .where(eq(schema.messagingConnectionTable.id, connection.connection_id));
  assert.equal(current.status, "connected");
  assert.equal(current.phoneNumber, verified.phoneNumber);
  assert.equal(current.fromNumber, verified.fromNumber);
  assert.deepEqual(current.verifiedAt, verified.verifiedAt);
  assert.equal(current.challengeHash, null);
  assert.notEqual(current.threadId, connection.thread_id);
  const threads = await database.select().from(schema.threadTable).where(eq(schema.threadTable.createdByUserId, f.owner));
  assert.equal(threads.length, 2);
  assert.deepEqual(threads.find(row => row.threadId === connection.thread_id)?.deletedAt, deletedAt);
  const replacement = threads.find(row => row.threadId === current.threadId)!;
  assert.equal(replacement.deletedAt, null);
  assert.equal(replacement.title, "Text Bud");
  assert.equal(replacement.budId, f.bud);
  assert.equal(replacement.createdByUserId, f.owner);
  assert.equal(replacement.tenantId, "test-tenant");
  assert.equal(replacement.modelId, null);
  assert.equal(replacement.reasoningEffort, null);
  const messages = await f.messages(), freshMessages = messages.filter(row => row.threadId === current.threadId);
  assert.deepEqual(messages.filter(row => row.threadId === connection.thread_id).sort(byId), previousMessages,
    "Recovery leaves the deleted conversation's history untouched");
  assert.equal(freshMessages.length, 1);
  assert.equal(freshMessages[0].content, "Where is dinner now?");
  assert.equal(freshMessages[0].createdByUserId, f.owner);
  assert.equal(freshMessages[0].tenantId, "test-tenant");
  assert.equal(freshMessages[0].metadata.messaging_connection_id, connection.connection_id);
  const freshInvocation = (await f.invocations()).find(row => row.threadId === current.threadId)!;
  assert.equal(freshInvocation.inputMessageId, freshMessages[0].messageId);
  assert.equal(freshInvocation.createdByUserId, f.owner);
  assert.equal((await restarted.inventory(f.owner)).connection?.thread_id, current.threadId);
  assert.equal((await restarted.inventory(f.other)).connection, null);
});

test("old webhook retries do not recreate deleted chats and concurrent fresh retries recreate only once", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link(), oldEvent = f.inbound("Previously handled");
  await f.service.receive(oldEvent);
  await database.update(schema.threadTable).set({ deletedAt: new Date() })
    .where(eq(schema.threadTable.threadId, connection.thread_id));
  assert.deepEqual(await f.service.receive(oldEvent), { duplicate: true });
  const before = await database.select().from(schema.threadTable).where(eq(schema.threadTable.createdByUserId, f.owner));
  assert.equal(before.length, 1, "A retry alone must not create a new chat");
  const [unchanged] = await database.select().from(schema.messagingConnectionTable)
    .where(eq(schema.messagingConnectionTable.id, connection.connection_id));
  assert.equal(unchanged.threadId, connection.thread_id);

  const freshEvent = f.inbound("A new conversation");
  const results = await Promise.all([f.service.receive(freshEvent), f.service.receive(freshEvent), f.service.receive(freshEvent)]);
  assert.equal(results.filter(result => "admitted" in result).length, 1);
  assert.equal(results.filter(result => "duplicate" in result).length, 2);
  const threads = await database.select().from(schema.threadTable).where(eq(schema.threadTable.createdByUserId, f.owner));
  assert.equal(threads.length, 2);
  const freshThread = threads.find(row => row.deletedAt === null)!;
  assert.equal((await f.invocations()).filter(row => row.threadId === freshThread.threadId).length, 1);
  const receipts = (await f.deliveries()).filter(row => row.providerMessageId === freshEvent.messageId);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].connectionId, connection.connection_id);
  assert.equal(receipts[0].threadId, freshThread.threadId);
  assert.equal((await f.messages()).filter(row => row.threadId === freshThread.threadId && row.role === "user").length, 1);
});

test("receipt failure rolls back the fresh thread and connection rebinding together", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link(), event = f.inbound("Retry after storage recovers");
  await database.update(schema.threadTable).set({ deletedAt: new Date() })
    .where(eq(schema.threadTable.threadId, connection.thread_id));
  const [welcome] = await f.deliveries();
  await database.update(schema.messagingDeliveryTable).set({ providerMessageId: event.messageId })
    .where(eq(schema.messagingDeliveryTable.id, welcome.id));
  await assert.rejects(f.service.receive(event));
  const threads = await database.select().from(schema.threadTable).where(eq(schema.threadTable.createdByUserId, f.owner));
  assert.equal(threads.length, 1);
  const [unchanged] = await database.select().from(schema.messagingConnectionTable)
    .where(eq(schema.messagingConnectionTable.id, connection.connection_id));
  assert.equal(unchanged.threadId, connection.thread_id);
  assert.equal(unchanged.status, "connected");
  assert.equal((await f.invocations()).length, 0);
  assert.equal((await f.messages()).filter(row => row.role === "user").length, 0);
  await database.update(schema.messagingDeliveryTable).set({ providerMessageId: null })
    .where(eq(schema.messagingDeliveryTable.id, welcome.id));
  assert.deepEqual(await f.service.receive(event), { admitted: true });
  assert.equal((await f.invocations()).length, 1);
});

test("deleted chat recovery never crosses thread or Bud ownership and does not replace a deleted Bud", { skip: !enabled }, async t => {
  for (const target of ["bud", "thread", "removed-bud", "deleted-bud"] as const) await t.test(target, async child => {
    const f = await fixture(child), connection = await f.link();
    await database.update(schema.threadTable).set({ deletedAt: new Date() })
      .where(eq(schema.threadTable.threadId, connection.thread_id));
    if (target === "bud") {
      await database.update(schema.budTable).set({ createdByUserId: f.other }).where(eq(schema.budTable.budId, f.bud));
    } else if (target === "thread") {
      await database.update(schema.threadTable).set({ createdByUserId: f.other }).where(eq(schema.threadTable.threadId, connection.thread_id));
    } else if (target === "deleted-bud") {
      await database.update(schema.budTable).set({ deletedAt: new Date() }).where(eq(schema.budTable.budId, f.bud));
      await assert.rejects(f.service.begin(f.owner, f.bud, f.phone), code("imessage_not_found"));
      assert.ok(!(await f.service.inventory(f.owner)).buds.some(bud => bud.bud_id === f.bud));
    } else {
      await database.delete(schema.budTable).where(eq(schema.budTable.budId, f.bud));
    }
    if (target === "removed-bud") assert.deepEqual(await f.service.receive(f.inbound("Read my email")), { ignored: true });
    else await assert.rejects(f.service.receive(f.inbound("Read my email")), code("imessage_not_found"));
    assert.equal((await f.invocations()).length, 0);
    assert.equal((await f.messages()).filter(row => row.role === "user").length, 0);
    assert.equal((await f.service.inventory(f.owner)).connection, null);
    const rows = await database.select().from(schema.threadTable).where(eq(schema.threadTable.budId, f.bud));
    assert.ok(rows.every(row => row.threadId === connection.thread_id && row.deletedAt !== null));
  });
});

test("Text Bud creation and deleted-chat recovery inherit the Bud's current defaults and content revision", { skip: !enabled }, async t => {
  const f = await fixture(t);
  await database.update(schema.budTable).set({ defaultModelId: "gpt-6-luna", defaultReasoningEffort: "high", contentCommit: "a".repeat(40) })
    .where(eq(schema.budTable.budId, f.bud));
  const connection = await f.link();
  const [original] = await database.select().from(schema.threadTable).where(eq(schema.threadTable.threadId, connection.thread_id));
  assert.equal(original.modelId, "gpt-6-luna");
  assert.equal(original.reasoningEffort, "high");
  assert.equal(original.budCommit, "a".repeat(40));
  await database.update(schema.budTable).set({ defaultReasoningEffort: "low", contentCommit: "b".repeat(40) })
    .where(eq(schema.budTable.budId, f.bud));
  await database.update(schema.threadTable).set({ deletedAt: new Date() }).where(eq(schema.threadTable.threadId, original.threadId));
  assert.deepEqual(await f.service.receive(f.inbound("A fresh conversation")), { admitted: true });
  const threads = await database.select().from(schema.threadTable).where(eq(schema.threadTable.createdByUserId, f.owner));
  const fresh = threads.find(thread => thread.deletedAt === null)!;
  assert.notEqual(fresh.threadId, original.threadId);
  assert.equal(fresh.modelId, "gpt-6-luna");
  assert.equal(fresh.reasoningEffort, "low");
  assert.equal(fresh.budCommit, "b".repeat(40));
  assert.equal(fresh.forkedFromThreadId, null);
  assert.equal(fresh.createdByUserId, f.owner);
  assert.equal(fresh.tenantId, "test-tenant");
  assert.equal(threads.find(thread => thread.threadId === original.threadId)?.budCommit, "a".repeat(40));
  assert.equal((await f.invocations())[0].model, "gpt-6-luna");
  assert.equal((await f.invocations())[0].reasoningEffort, "low");
});

test("agent and automation turns cannot text inherited iMessage provenance", { skip: !enabled }, async t => {
  for (const origin of ["agent", "automation"] as const) await t.test(origin, async child => {
    const f = await fixture(child), connection = await f.link(), invocation = await f.running(connection.thread_id);
    await database.update(schema.agentInvocationTable).set({ origin }).where(eq(schema.agentInvocationTable.id, invocation.id));
    assert.equal((await f.final(invocation, "Delegated work is not a human text request")).queued, false);
    await assert.rejects(f.service.sendFromTool({ owner: f.owner, threadId: connection.thread_id,
      turnId: invocation.turnId, invocationId: invocation.id, invocationFence: invocation.fence,
      workerId: invocation.workerId!, callId: "delegated-send", text: "Must not send" }), code("imessage_invocation_unavailable"));
    assert.equal((await f.deliveries()).length, 1, "Only the verification welcome remains");
  });
});

test("chat replacement fences old invocations and outbox without blocking fresh answers", { skip: !enabled }, async t => {
  const f = await fixture(t), connection = await f.link(), oldInvocation = await f.running(connection.thread_id);
  const oldAnswer = await f.final(oldInvocation, "Answer from the deleted conversation");
  assert.equal(oldAnswer.queued, true);
  await database.update(schema.threadTable).set({ deletedAt: new Date() })
    .where(eq(schema.threadTable.threadId, connection.thread_id));
  assert.deepEqual(await f.service.receive(f.inbound("Start a fresh request")), { admitted: true });
  const [current] = await database.select().from(schema.messagingConnectionTable)
    .where(eq(schema.messagingConnectionTable.id, connection.connection_id));
  await assert.rejects(f.service.assertInvocationConnection(oldInvocation), code("imessage_disconnected"));
  const oldSend = { owner: f.owner, threadId: connection.thread_id, turnId: oldInvocation.turnId,
    invocationId: oldInvocation.id, invocationFence: oldInvocation.fence, workerId: oldInvocation.workerId!, callId: "stale-chat", text: "Must stay unsent" };
  await assert.rejects(f.service.sendFromTool(oldSend), code("imessage_not_connected"));
  await assert.rejects(f.service.sendFromTool({ ...oldSend, threadId: current.threadId }), code("imessage_invocation_unavailable"));
  assert.equal((await f.final(oldInvocation, "A late final must not enter the new chat")).queued, false);

  const freshInvocation = await f.running(current.threadId);
  await f.service.assertInvocationConnection(freshInvocation);
  const answer = await f.final(freshInvocation, "Answer in the fresh conversation");
  assert.equal(answer.queued, true);
  const sent: string[] = [];
  await new MessagingWorker(f.service, { async sendText(input) {
    sent.push(input.text);
    return { messageId: randomUUID(), status: "DELIVERED", service: "imessage" };
  } }).drain();
  assert.deepEqual(sent, ["Answer in the fresh conversation"]);
  const deliveries = await f.deliveries();
  assert.ok(deliveries.filter(row => row.threadId === connection.thread_id && row.direction === "outbound")
    .every(row => row.status === "canceled" && row.errorCode === "imessage_disconnected"));
  const delivered = deliveries.find(row => row.messageId === answer.message.messageId)!;
  assert.equal(delivered.status, "delivered");
  assert.equal(delivered.threadId, current.threadId);
  assert.equal(delivered.connectionId, connection.connection_id);
  assert.equal(delivered.toNumber, f.phone);
});
