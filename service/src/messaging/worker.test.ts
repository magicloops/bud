import test, { after, before, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import * as schema from "../db/schema.js";
import type { Database } from "../db/client.js";
import { MessagingService, hashMessagingValue } from "./service.js";
import type { MessagingConfig } from "./config.js";
import { SendblueError, type SendTextInput, type SendblueWebhook } from "./sendblue.js";
import { MessagingWorker } from "./worker.js";
import { InvocationRepository } from "../agent/invocation-repository.js";
import { InvocationWorker } from "../agent/invocation-worker.js";

const enabled = process.env.BUD_DATA_DB_TEST === "1";
const pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 8 });
const database = drizzle(pool, { schema });
const deliveryTable = schema.messagingDeliveryTable;
type Status = Extract<SendblueWebhook, { kind: "status" }>;
before(async () => {
  if (!enabled) return;
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && /test/i.test(url.pathname), "Use an isolated local test database");
  await pool.query("select 1 from messaging_delivery limit 1");
});
after(async () => { await pool.end(); });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, isMachineOnline: (machineId: schema.MachineId) => boolean = () => true, withMachine = false) {
  const suffix = randomUUID(), owner = `imessage-worker-${suffix}`, other = `imessage-worker-other-${suffix}`;
  const bud = schema.asBudId(`bud-worker-${suffix}`), machineId = schema.asMachineId(`machine-worker-${suffix}`);
  const cfg: MessagingConfig = { apiKey: "test", apiSecret: "test", fromNumber: "+15550000000",
    webhookSecret: "x".repeat(32), publicBaseUrl: "https://bud.example" };
  await database.insert(schema.authUserTable).values([
    { id: owner, email: `${owner}@example.test`, name: "Delivery owner", emailVerified: false },
    { id: other, email: `${other}@example.test`, name: "Other owner", emailVerified: false },
  ]);
  await database.insert(schema.budTable).values({ budId: bud, name: "Worker fixture", createdByUserId: owner, tenantId: "worker-tenant" });
  if (withMachine) {
    await database.insert(schema.machineTable).values({ machineId, name: "Worker computer", os: "darwin", arch: "arm64", createdByUserId: owner });
    await database.insert(schema.budMachineTable).values({ budId: bud, machineId, isDefault: true, createdByUserId: owner });
  }
  const [thread] = await database.insert(schema.threadTable).values({ budId: bud, title: "Worker test", createdByUserId: owner, tenantId: "worker-tenant" }).returning();
  const [connection] = await database.insert(schema.messagingConnectionTable).values({ id: ulid(),
    threadId: thread.threadId, fromNumber: cfg.fromNumber, phoneNumber: `+1555${randomInt(1000000, 9999999)}`,
    status: "connected", verifiedAt: new Date(), createdByUserId: owner, tenantId: "worker-tenant" }).returning();
  t.after(async () => {
    await database.delete(schema.budTable).where(eq(schema.budTable.budId, bud));
    await database.delete(schema.machineTable).where(eq(schema.machineTable.machineId, machineId));
    await database.delete(schema.authUserTable).where(inArray(schema.authUserTable.id, [owner, other]));
  });
  const service = new MessagingService(database, () => cfg, isMachineOnline);
  let sequence = 0;
  async function enqueue(text = "Dinner is at seven.") {
    const row = await database.transaction(tx => service.createOutgoing(tx, connection, {
      text, sourceKey: `worker-test:${randomUUID()}`, kind: "tool",
    }));
    // Deliberate millisecond ordering makes the FIFO assertion independent of ULID randomness.
    const [ordered] = await database.update(deliveryTable).set({ createdAt: new Date(Date.now() - 60_000 + sequence++) })
      .where(eq(deliveryTable.id, row.id)).returning();
    return ordered;
  }
  async function read(id: string) {
    const [row] = await database.select().from(deliveryTable).where(eq(deliveryTable.id, id));
    assert.ok(row); return row;
  }
  async function ageRetry(id: string) {
    await database.update(deliveryTable).set({ updatedAt: new Date(Date.now() - 16_000) }).where(eq(deliveryTable.id, id));
  }
  async function waiting(status: typeof schema.agentInvocationTable.$inferSelect.status = "waiting_for_user") {
    const [input] = await database.insert(schema.messageTable).values({ clientId: randomUUID(), threadId: thread.threadId,
      role: "user", content: "Please check dinner", createdByUserId: owner, tenantId: "worker-tenant",
      metadata: { channel: "imessage", messaging_connection_id: connection.id } }).returning();
    const [invocation] = await database.insert(schema.agentInvocationTable).values({ id: ulid(), turnId: ulid(),
      threadId: thread.threadId, budId: bud, inputMessageId: input.messageId, origin: "human", idempotencyKey: randomUUID(),
      model: "gpt-5.6-luna", reasoningEffort: "low", status, createdByUserId: owner, tenantId: "worker-tenant" }).returning();
    return invocation;
  }
  function event(messageId: string, status: Status["status"] = "DELIVERED"): Status {
    return { kind: "status", messageId, status, from: cfg.fromNumber, to: connection.phoneNumber, service: "imessage", updatedAt: new Date().toISOString() };
  }
  function receipt(input: SendTextInput) {
    const segments = new URL(input.statusCallbackUrl!).pathname.split("/");
    return { id: segments.at(-2)!, token: segments.at(-1)! };
  }
  async function inbound(text = "What is the dinner location?"): Promise<Extract<SendblueWebhook, { kind: "message" }>> {
    await database.update(schema.threadTable).set({ modelId: "gpt-5.6-luna", reasoningEffort: "low" })
      .where(eq(schema.threadTable.threadId, thread.threadId));
    return { kind: "message", messageId: randomUUID(), from: connection.phoneNumber, to: cfg.fromNumber,
      text, sentAt: new Date().toISOString(), service: "imessage", hasMedia: false };
  }
  return { owner, other, bud, machineId, cfg, thread, connection, service, enqueue, read, ageRetry, waiting, event, receipt, inbound };
}

const offlineNotice = "Bud’s default computer is offline, so tools on that computer aren’t available right now. I can still chat here.";

test("offline texts send one notice before model execution and keep their normal final reply", { skip: !enabled }, async t => {
  const checkedMachines: string[] = [];
  const f = await fixture(t, machineId => { checkedMachines.push(machineId); return false; }, true);
  const incoming = await f.inbound();
  assert.deepEqual(await f.service.receive(incoming), { admitted: true });
  assert.deepEqual(await Promise.all([f.service.receive(incoming), f.service.receive(incoming)]),
    [{ duplicate: true }, { duplicate: true }]);
  assert.deepEqual(checkedMachines, [f.machineId], "only the linked Bud's granted default machine is checked once");
  const invocations = await database.select().from(schema.agentInvocationTable)
    .where(eq(schema.agentInvocationTable.createdByUserId, f.owner));
  assert.equal(invocations.length, 1, "offline chat is still admitted to the durable agent");
  const invocation = invocations[0];
  assert.equal(invocation.status, "pending");
  const rows = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
  assert.equal(rows.length, 2, "one inbound receipt and one notice survive webhook retries");
  const notice = rows.find(row => row.direction === "outbound")!;
  assert.equal(notice.sourceKey, `offline:sendblue:in:${hashMessagingValue(incoming.messageId)}`);
  assert.equal(notice.text, offlineNotice);
  assert.equal(notice.status, "pending");
  assert.equal(notice.invocationId, invocation.id);
  assert.equal(notice.turnId, invocation.turnId);
  assert.equal(notice.threadId, f.thread.threadId);
  assert.equal(notice.createdByUserId, f.owner);
  assert.equal(notice.tenantId, "worker-tenant");
  const [noticeMessage] = await database.select().from(schema.messageTable)
    .where(eq(schema.messageTable.messageId, notice.messageId));
  assert.equal(noticeMessage.metadata.delivery_kind, "offline");
  assert.equal(noticeMessage.metadata.model_visible, false);

  const calls: SendTextInput[] = [];
  const worker = new MessagingWorker(f.service, { async sendText(input) {
    calls.push(input); return { messageId: randomUUID(), status: "DELIVERED", service: "imessage" };
  } });
  await worker.drain(); await worker.drain();
  assert.deepEqual(calls.map(call => call.text), [offlineNotice], "the acknowledgment does not depend on a model run");
  assert.equal(calls[0].to, f.connection.phoneNumber);
  assert.equal((await f.read(notice.id)).status, "delivered");

  const answer = "Dinner is at Olive Garden.";
  await database.transaction(async tx => {
    const [message] = await tx.insert(schema.messageTable).values({ clientId: randomUUID(),
      threadId: f.thread.threadId, role: "assistant", content: answer, createdByUserId: f.owner,
      tenantId: "worker-tenant", metadata: { turn_id: invocation.turnId, segment_kind: "final" } }).returning();
    await tx.update(schema.agentInvocationTable).set({ status: "succeeded" })
      .where(eq(schema.agentInvocationTable.id, invocation.id));
    const input = { owner: f.owner, threadId: f.thread.threadId, turnId: invocation.turnId,
      messageId: message.messageId, text: answer };
    assert.equal(await f.service.queueFinal(tx, input), true);
    assert.equal(await f.service.queueFinal(tx, input), true);
  });
  await worker.drain(); await worker.drain();
  assert.deepEqual(calls.map(call => call.text), [offlineNotice, answer], "an offline acknowledgment never suppresses the actual answer");
});

test("online texts do not send an offline notice, including a retry after the machine disconnects", { skip: !enabled }, async t => {
  let online = true;
  const f = await fixture(t, () => online, true), incoming = await f.inbound();
  assert.deepEqual(await f.service.receive(incoming), { admitted: true });
  online = false;
  assert.deepEqual(await f.service.receive(incoming), { duplicate: true });
  let sends = 0;
  await new MessagingWorker(f.service, { async sendText() { sends++; throw new Error("Unexpected offline notice"); } }).drain();
  assert.equal(sends, 0);
  const rows = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].direction, "inbound");
});

for (const state of ["cloud-only", "grant-removed", "machine-removed"] as const) {
  test(`${state} Bud continues texting without an offline computer warning`, { skip: !enabled }, async t => {
    const checked: string[] = [];
    const f = await fixture(t, machineId => { checked.push(machineId); return false; }, state !== "cloud-only");
    if (state === "grant-removed") {
      await database.delete(schema.budMachineTable).where(eq(schema.budMachineTable.budId, f.bud));
    } else if (state === "machine-removed") {
      await database.delete(schema.machineTable).where(eq(schema.machineTable.machineId, f.machineId));
    }
    assert.deepEqual(await f.service.receive(await f.inbound()), { admitted: true });
    assert.deepEqual(checked, [], "A Bud without a granted default machine is not an offline machine");
    const rows = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].direction, "inbound");
    assert.equal((await f.service.inventory(f.owner)).connection?.status, "connected");
    const invocations = await database.select().from(schema.agentInvocationTable)
      .where(eq(schema.agentInvocationTable.createdByUserId, f.owner));
    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].status, "pending");
  });
}

for (const action of ["cancel", "disconnect"] as const) {
  test(`an offline notice is not sent after ${action}`, { skip: !enabled }, async t => {
    const f = await fixture(t, () => false, true);
    assert.deepEqual(await f.service.receive(await f.inbound()), { admitted: true });
    const [notice] = await database.select().from(deliveryTable).where(and(
      eq(deliveryTable.connectionId, f.connection.id), eq(deliveryTable.direction, "outbound")));
    if (action === "cancel") {
      await database.update(schema.agentInvocationTable).set({ cancelRequestedAt: new Date() })
        .where(eq(schema.agentInvocationTable.id, notice.invocationId!));
    } else await f.service.disconnect(f.owner);
    let sends = 0;
    await new MessagingWorker(f.service, { async sendText() { sends++; throw new Error("Unexpected offline notice"); } }).drain();
    assert.equal(sends, 0);
    assert.equal((await f.read(notice.id)).status, "canceled");
    assert.equal((await f.read(notice.id)).attempts, 0);
  });
}

test("concurrent workers send each queued message once, in connection order", { skip: !enabled }, async t => {
  const f = await fixture(t);
  const rows = [await f.enqueue("First"), await f.enqueue("Second"), await f.enqueue("Third")];
  const entered = deferred(), release = deferred(), calls: SendTextInput[] = [];
  const provider = { async sendText(input: SendTextInput) {
    calls.push(input);
    if (calls.length === 1) { entered.resolve(); await release.promise; }
    return { messageId: `provider-${input.idempotencyKey}`, status: "SENT" as const, service: "imessage" as const };
  } };
  const first = new MessagingWorker(f.service, provider), second = new MessagingWorker(f.service, provider);
  const pending = first.drain();
  await entered.promise;
  await second.drain();
  assert.equal(calls.length, 1, "A live sending row blocks later sends on this connection");
  release.resolve();
  await pending;
  await Promise.all([first.drain(), second.drain()]);
  assert.deepEqual(calls.map(call => call.text), ["First", "Second", "Third"]);
  assert.deepEqual(calls.map(call => call.idempotencyKey), rows.map(row => row.id));
  assert.ok(calls.every(call => call.to === f.connection.phoneNumber));
  for (const row of rows) {
    const stored = await f.read(row.id);
    assert.equal(stored.attempts, 1); assert.equal(stored.status, "sent");
    const sent = calls.find(call => call.idempotencyKey === row.id)!;
    assert.equal(stored.callbackTokenHash, hashMessagingValue(f.receipt(sent).token));
    assert.ok(!JSON.stringify(stored).includes(f.receipt(sent).token));
  }
});

test("definitive 429 rejections back off, retain FIFO order, and stop after three attempts", { skip: !enabled }, async t => {
  const f = await fixture(t), first = await f.enqueue("Rate limited"), second = await f.enqueue("Must wait");
  const calls: string[] = [];
  const worker = new MessagingWorker(f.service, { async sendText(input) {
    calls.push(input.text);
    if (input.text === "Rate limited") throw new SendblueError("provider_rejected", "not_sent", true);
    return { messageId: randomUUID(), status: "SENT", service: "imessage" };
  } });
  await worker.drain(); await worker.drain();
  assert.deepEqual(calls, ["Rate limited"]);
  assert.equal((await f.read(first.id)).status, "pending");
  assert.equal((await f.read(second.id)).attempts, 0);
  await f.ageRetry(first.id); await worker.drain();
  assert.deepEqual(calls, ["Rate limited", "Rate limited"]);
  await f.ageRetry(first.id); await worker.drain(); await worker.drain();
  assert.deepEqual(calls, ["Rate limited", "Rate limited", "Rate limited", "Must wait"]);
  assert.equal((await f.read(first.id)).status, "failed");
  assert.equal((await f.read(first.id)).attempts, 3);
  assert.equal((await f.read(second.id)).status, "sent");
});

test("a stale candidate from another worker cannot bypass a fresh 429 backoff", { skip: !enabled }, async t => {
  const f = await fixture(t), row = await f.enqueue(), beforeClaim = deferred(), releaseClaim = deferred();
  let blocked = false;
  const delayedDatabase = new Proxy(database, { get(target, key) {
    if (key === "transaction") return async (...args: Parameters<Database["transaction"]>) => {
      if (!blocked) { blocked = true; beforeClaim.resolve(); await releaseClaim.promise; }
      return target.transaction(...args);
    };
    const value = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } });
  let calls = 0;
  const provider = { async sendText(): Promise<never> { calls++; throw new SendblueError("provider_rejected", "not_sent", true); } };
  const stale = new MessagingWorker(new MessagingService(delayedDatabase, () => f.cfg, () => true), provider).drain();
  await beforeClaim.promise;
  await new MessagingWorker(f.service, provider).drain();
  releaseClaim.resolve(); await stale;
  assert.equal(calls, 1);
  assert.equal((await f.read(row.id)).attempts, 1);
});

test("ambiguous sends and non-retryable rejections are never automatically sent again", { skip: !enabled }, async t => {
  const f = await fixture(t), unknown = await f.enqueue("Unknown"), rejected = await f.enqueue("Rejected");
  const calls: string[] = [];
  const worker = new MessagingWorker(f.service, { async sendText(input): Promise<never> {
    calls.push(input.text);
    throw input.text === "Unknown" ? new SendblueError("send_outcome_unknown", "unknown") : new SendblueError("provider_rejected", "not_sent");
  } });
  await worker.drain(); await worker.drain();
  await f.ageRetry(unknown.id); await f.ageRetry(rejected.id); await worker.drain();
  assert.deepEqual(calls, ["Unknown", "Rejected"]);
  assert.equal((await f.read(unknown.id)).status, "unknown");
  assert.equal((await f.read(unknown.id)).errorCode, "send_outcome_unknown");
  assert.equal((await f.read(rejected.id)).status, "failed");
  assert.equal((await f.read(rejected.id)).errorCode, "provider_rejected");
});

test("a crashed sending attempt becomes unknown without resending and can accept a late callback", { skip: !enabled }, async t => {
  const f = await fixture(t), row = await f.enqueue(), token = "a".repeat(64);
  await database.update(deliveryTable).set({ status: "sending", attempts: 1,
    startedAt: new Date(Date.now() - 61_000), callbackTokenHash: hashMessagingValue(token) }).where(eq(deliveryTable.id, row.id));
  let calls = 0;
  const worker = new MessagingWorker(f.service, { async sendText() { calls++; throw new Error("unexpected send"); } });
  await worker.drain(); await worker.drain();
  assert.equal(calls, 0); assert.equal((await f.read(row.id)).status, "unknown");
  assert.deepEqual(await worker.recordStatus(f.event("crashed-provider-message"), { id: row.id, token }), { accepted: true });
  assert.equal((await f.read(row.id)).status, "delivered");
  assert.equal((await f.read(row.id)).errorCode, null);
  await worker.drain(); assert.equal(calls, 0);
});

test("callbacks arriving before the HTTP response advance monotonically through delivered and read", { skip: !enabled }, async t => {
  const f = await fixture(t), row = await f.enqueue();
  const worker = new MessagingWorker(f.service, { async sendText(input) {
    assert.deepEqual(await worker.recordStatus(f.event("early-callback"), f.receipt(input)), { accepted: true });
    return { messageId: "early-callback", status: "PENDING", service: "imessage" };
  } });
  await worker.drain();
  assert.equal((await f.read(row.id)).status, "delivered");
  for (const status of ["SENT", "ERROR", "QUEUED"] as const) await worker.recordStatus(f.event("early-callback", status));
  assert.equal((await f.read(row.id)).status, "delivered");
  await worker.recordStatus(f.event("early-callback", "READ"));
  await worker.recordStatus(f.event("early-callback", "DELIVERED"));
  assert.equal((await f.read(row.id)).status, "read");
});

test("an early positive callback wins over a lost or rejected HTTP response", { skip: !enabled }, async t => {
  const f = await fixture(t), row = await f.enqueue();
  const worker = new MessagingWorker(f.service, { async sendText(input): Promise<never> {
    await worker.recordStatus(f.event("callback-before-error"), f.receipt(input));
    throw new SendblueError("send_outcome_unknown", "unknown");
  } });
  await worker.drain();
  assert.equal((await f.read(row.id)).status, "delivered");
  assert.equal((await f.read(row.id)).errorCode, null);
});

test("callback capabilities are bound to the delivery, phone pair and provider handle", { skip: !enabled }, async t => {
  const f = await fixture(t), row = await f.enqueue();
  let sent!: SendTextInput;
  const worker = new MessagingWorker(f.service, { async sendText(input) {
    sent = input; return { messageId: "bound-provider-message", status: "SENT", service: "imessage" };
  } });
  await worker.drain();
  const receipt = f.receipt(sent), event = f.event("bound-provider-message");
  for (const [changedEvent, changedReceipt] of [
    [event, { ...receipt, token: "0".repeat(64) }],
    [event, { ...receipt, id: ulid() }],
    [{ ...event, from: "+15559999999" }, receipt],
    [{ ...event, to: "+15558888888" }, receipt],
    [{ ...event, messageId: "different-handle" }, receipt],
  ] as const) assert.deepEqual(await worker.recordStatus(changedEvent, changedReceipt), { ignored: true });
  assert.equal((await f.read(row.id)).status, "sent");
  assert.deepEqual(await worker.recordStatus(event, receipt), { accepted: true });
  assert.deepEqual(await worker.recordStatus(event, receipt), { accepted: true });
  assert.equal((await f.read(row.id)).status, "delivered");
  const neverStarted = await f.enqueue("Not yet sent");
  await database.update(deliveryTable).set({ callbackTokenHash: hashMessagingValue(receipt.token) }).where(eq(deliveryTable.id, neverStarted.id));
  assert.deepEqual(await worker.recordStatus(f.event("premature"), { ...receipt, id: neverStarted.id }), { ignored: true });
});

test("disconnect cancels pending deliveries while an already dispatched send finishes once", { skip: !enabled }, async t => {
  const f = await fixture(t), first = await f.enqueue("In flight"), second = await f.enqueue("Queued");
  const entered = deferred(), release = deferred(), calls: string[] = [];
  const worker = new MessagingWorker(f.service, { async sendText(input) {
    calls.push(input.text); entered.resolve(); await release.promise;
    return { messageId: randomUUID(), status: "SENT", service: "imessage" };
  } });
  const pending = worker.drain(); await entered.promise;
  await f.service.disconnect(f.owner);
  release.resolve(); await pending; await worker.drain();
  assert.deepEqual(calls, ["In flight"]);
  assert.equal((await f.read(first.id)).status, "sent");
  assert.equal((await f.read(second.id)).status, "canceled");
  assert.equal((await f.read(second.id)).attempts, 0);
});

test("ownership loss and soft-deleted threads or Buds cancel queued sends before contacting the provider", { skip: !enabled }, async t => {
  const f = await fixture(t), first = await f.enqueue();
  let calls = 0;
  const worker = new MessagingWorker(f.service, { async sendText() { calls++; throw new Error("unexpected send"); } });
  await database.update(schema.budTable).set({ createdByUserId: f.other }).where(eq(schema.budTable.budId, f.bud));
  await worker.drain();
  assert.equal((await f.read(first.id)).status, "canceled");
  await database.update(schema.budTable).set({ createdByUserId: f.owner }).where(eq(schema.budTable.budId, f.bud));
  const second = await f.enqueue();
  await database.update(schema.threadTable).set({ deletedAt: new Date() }).where(eq(schema.threadTable.threadId, f.thread.threadId));
  await worker.drain();
  assert.equal((await f.read(second.id)).status, "canceled");
  await database.update(schema.threadTable).set({ deletedAt: null }).where(eq(schema.threadTable.threadId, f.thread.threadId));
  const third = await f.enqueue();
  await database.update(schema.budTable).set({ deletedAt: new Date() }).where(eq(schema.budTable.budId, f.bud));
  await worker.drain();
  assert.equal((await f.read(third.id)).status, "canceled");
  assert.equal(calls, 0);
});

test("waiting notices link to the same Bud conversation once per invocation and waiting status", { skip: !enabled }, async t => {
  const f = await fixture(t), invocation = await f.waiting();
  const worker = new MessagingWorker(f.service);
  await Promise.all([worker.queueWaitingNotices(), worker.queueWaitingNotices()]);
  let rows = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceKey, `waiting:${invocation.id}:waiting_for_user`);
  assert.ok(rows[0].text.includes(`/${f.bud}/${f.thread.threadId}`));
  assert.ok(rows[0].text.includes("input or approval in Bud"));
  const [message] = await database.select().from(schema.messageTable).where(eq(schema.messageTable.messageId, rows[0].messageId));
  assert.equal(message.metadata.model_visible, false);
  assert.equal(message.createdByUserId, f.owner); assert.equal(message.tenantId, "worker-tenant");
  await database.update(schema.agentInvocationTable).set({ status: "needs_review" }).where(eq(schema.agentInvocationTable.id, invocation.id));
  await worker.queueWaitingNotices(); await worker.queueWaitingNotices();
  rows = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
  assert.equal(rows.length, 2);
  assert.ok(rows.some(row => row.sourceKey === `waiting:${invocation.id}:needs_review`));
});

test("a human turn that waits on another chat persists its lifecycle outcome and texts one web continuation link", { skip: !enabled }, async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.service.receive(await f.inbound()), { admitted: true });
  const errors: string[] = [];
  const agentWorker = new InvocationWorker({
    async preflight() { return "ready"; },
    async execute() { return { status: "succeeded", reason: "waiting_for_threads" }; },
  }, new InvocationRepository(database), error => errors.push(error), 1);
  t.after(() => agentWorker.stop());
  assert.equal(await agentWorker.runOnce(), true);
  assert.deepEqual(errors, []);
  const [original] = await database.select().from(schema.agentInvocationTable)
    .where(eq(schema.agentInvocationTable.createdByUserId, f.owner));
  assert.equal(original.origin, "human");
  assert.equal(original.status, "succeeded");
  assert.equal(original.outcomeCode, "waiting_for_threads", "The real invocation worker persists the executor's reason");

  const continuation = await f.waiting("succeeded");
  await database.update(schema.agentInvocationTable).set({ origin: "agent", outcomeCode: "waiting_for_threads" })
    .where(eq(schema.agentInvocationTable.id, continuation.id));
  const calls: SendTextInput[] = [];
  const worker = new MessagingWorker(f.service, { async sendText(input) {
    calls.push(input); return { messageId: randomUUID(), status: "SENT", service: "imessage" };
  } });
  await Promise.all([worker.queueWaitingNotices(), worker.queueWaitingNotices()]);
  await worker.drain(); await worker.drain();
  assert.equal(calls.length, 1, "Only the original human request can produce the notice");
  assert.ok(calls[0].text.startsWith("Bud is working in another chat. Follow the results in Bud:\n"));
  assert.equal(new URL(calls[0].text.split("\n")[1]).pathname, `/${f.bud}/${f.thread.threadId}`);
  const [notice] = await database.select().from(deliveryTable).where(and(eq(deliveryTable.connectionId, f.connection.id),
    eq(deliveryTable.direction, "outbound")));
  assert.equal(notice.sourceKey, `waiting:${original.id}:waiting_for_threads`);
  assert.equal(notice.invocationId, original.id);
  assert.equal(notice.turnId, original.turnId);
  const [message] = await database.select().from(schema.messageTable).where(eq(schema.messageTable.messageId, notice.messageId));
  assert.equal(message.metadata.model_visible, false);
});

for (const change of ["superseded", "cancel_requested", "agent_origin"] as const) {
  test(`a delegation notice is fenced if its original request becomes ${change}`, { skip: !enabled }, async t => {
    const f = await fixture(t), invocation = await f.waiting("succeeded");
    await database.update(schema.agentInvocationTable).set({ outcomeCode: "waiting_for_threads" })
      .where(eq(schema.agentInvocationTable.id, invocation.id));
    let calls = 0;
    const worker = new MessagingWorker(f.service, { async sendText() { calls++; throw new Error("Unexpected stale notice"); } });
    await worker.queueWaitingNotices();
    await database.update(schema.agentInvocationTable).set(change === "superseded" ? { outcomeCode: "superseded_by_user_message" }
      : change === "cancel_requested" ? { cancelRequestedAt: new Date() } : { origin: "agent" })
      .where(eq(schema.agentInvocationTable.id, invocation.id));
    await worker.drain(); await worker.drain();
    const rows = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
    assert.equal(calls, 0);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "canceled");
    assert.equal(rows[0].attempts, 0);
  });
}

test("waiting-notice scans progress beyond a batch already recorded in the delivery ledger", { skip: !enabled }, async t => {
  const f = await fixture(t);
  for (let index = 0; index < 51; index++) await f.waiting(index % 2 === 0 ? "waiting_for_machine" : "waiting_for_model");
  const worker = new MessagingWorker(f.service);
  await worker.queueWaitingNotices(); await worker.queueWaitingNotices();
  const rows = await database.select().from(deliveryTable).where(and(eq(deliveryTable.connectionId, f.connection.id),
    sql`${deliveryTable.sourceKey} like 'waiting:%'`)).orderBy(asc(deliveryTable.id));
  assert.equal(rows.length, 51);
  assert.ok(rows.every(row => row.text.includes("model or computer")));
});

test("an obsolete waiting notice is canceled before sending after the task resumes", { skip: !enabled }, async t => {
  const f = await fixture(t), invocation = await f.waiting("waiting_for_model");
  let calls = 0;
  const worker = new MessagingWorker(f.service, { async sendText() { calls++; throw new Error("unexpected send"); } });
  await worker.queueWaitingNotices();
  await database.update(schema.agentInvocationTable).set({ status: "succeeded" }).where(eq(schema.agentInvocationTable.id, invocation.id));
  await worker.drain();
  const [notice] = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
  assert.equal(calls, 0);
  assert.equal(notice.status, "canceled");
  assert.equal(notice.errorCode, "notice_superseded");
});

test("failed task fallback is queued once and omitted when a canonical final already exists", { skip: !enabled }, async t => {
  const f = await fixture(t), first = await f.waiting("failed"), second = await f.waiting("failed");
  const final = await f.enqueue("The canonical failure response.");
  await database.update(deliveryTable).set({ sourceKey: `final:${final.messageId}`, invocationId: second.id,
    turnId: second.turnId }).where(eq(deliveryTable.id, final.id));
  const worker = new MessagingWorker(f.service);
  await worker.queueWaitingNotices(); await worker.queueWaitingNotices();
  const rows = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
  assert.equal(rows.length, 2);
  assert.ok(rows.some(row => row.sourceKey === `waiting:${first.id}:failed` && row.text.includes("couldn’t finish")));
  assert.ok(!rows.some(row => row.sourceKey === `waiting:${second.id}:failed`));
});

test("canceling an invocation fences its queued texts without blocking a completed task's response", { skip: !enabled }, async t => {
  const f = await fixture(t), requested = await f.waiting("pending"), canceled = await f.waiting("canceled"), completed = await f.waiting("succeeded");
  await database.update(schema.agentInvocationTable).set({ cancelRequestedAt: new Date() }).where(eq(schema.agentInvocationTable.id, requested.id));
  const queued = [];
  for (const [invocation, text] of [[requested, "Cancel requested"], [canceled, "Already canceled"], [completed, "Completed reply"]] as const) {
    const row = await f.enqueue(text);
    await database.update(deliveryTable).set({ invocationId: invocation.id, turnId: invocation.turnId }).where(eq(deliveryTable.id, row.id));
    queued.push(row);
  }
  const calls: string[] = [];
  const worker = new MessagingWorker(f.service, { async sendText(input) {
    calls.push(input.text); return { messageId: randomUUID(), status: "SENT", service: "imessage" };
  } });
  await worker.drain();
  assert.deepEqual(calls, ["Completed reply"]);
  for (const row of queued.slice(0, 2)) {
    assert.equal((await f.read(row.id)).status, "canceled");
    assert.equal((await f.read(row.id)).attempts, 0);
  }
  assert.equal((await f.read(queued[2].id)).status, "sent");
});

test("outbound invocation references must match the persisted owner, thread and turn", { skip: !enabled }, async t => {
  const f = await fixture(t), invocation = await f.waiting("succeeded"), row = await f.enqueue();
  await database.update(deliveryTable).set({ invocationId: invocation.id, turnId: "wrong-turn" }).where(eq(deliveryTable.id, row.id));
  let calls = 0;
  const worker = new MessagingWorker(f.service, { async sendText() { calls++; throw new Error("unexpected send"); } });
  await worker.drain();
  assert.equal(calls, 0);
  assert.equal((await f.read(row.id)).status, "canceled");
  assert.equal((await f.read(row.id)).attempts, 0);
});

for (const lostAuthority of ["deleted_thread", "foreign_bud", "deleted_bud"] as const) {
  test(`waiting notices progress beyond 50 invocations with stale authority: ${lostAuthority}`, { skip: !enabled }, async t => {
    const invalid = await fixture(t);
    for (let index = 0; index < 50; index++) await invalid.waiting("waiting_for_model");
    if (lostAuthority === "deleted_thread") {
      await database.update(schema.threadTable).set({ deletedAt: new Date() }).where(eq(schema.threadTable.threadId, invalid.thread.threadId));
    } else if (lostAuthority === "foreign_bud") {
      await database.update(schema.budTable).set({ createdByUserId: invalid.other }).where(eq(schema.budTable.budId, invalid.bud));
    } else {
      await database.update(schema.budTable).set({ deletedAt: new Date() }).where(eq(schema.budTable.budId, invalid.bud));
    }
    const valid = await fixture(t), invocation = await valid.waiting("waiting_for_model");
    const worker = new MessagingWorker(valid.service);
    await worker.queueWaitingNotices(); await worker.queueWaitingNotices();
    const queued = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, valid.connection.id));
    assert.equal(queued.length, 1, "ineligible old notices cannot consume the whole scan batch");
    assert.equal(queued[0].sourceKey, `waiting:${invocation.id}:waiting_for_model`);
    const rejected = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, invalid.connection.id));
    assert.equal(rejected.length, 0, "lost authority never produces a notice");
  });
}

test("delegated and automated invocations cannot emit waiting notices or queued texts", { skip: !enabled }, async t => {
  const f = await fixture(t);
  const queued = [];
  for (const origin of ["agent", "automation"] as const) {
    const invocation = await f.waiting();
    await database.update(schema.agentInvocationTable).set({ origin }).where(eq(schema.agentInvocationTable.id, invocation.id));
    const row = await f.enqueue(`Stale ${origin} text`);
    await database.update(deliveryTable).set({ invocationId: invocation.id, turnId: invocation.turnId }).where(eq(deliveryTable.id, row.id));
    queued.push(row.id);
  }
  let sends = 0;
  const worker = new MessagingWorker(f.service, { async sendText() { sends++; throw new Error("Unexpected delegated text"); } });
  await worker.queueWaitingNotices();
  const rows = await database.select().from(deliveryTable).where(eq(deliveryTable.connectionId, f.connection.id));
  assert.equal(rows.length, 2, "Delegated iMessage provenance does not authorize a waiting notice");
  await worker.drain();
  assert.equal(sends, 0);
  for (const id of queued) assert.equal((await f.read(id)).status, "canceled");
});

for (const blocker of ["sending", "backoff"] as const) {
  test(`20 outbox successors behind ${blocker} do not starve another connection`, { skip: !enabled }, async t => {
    const blocked = await fixture(t), head = await blocked.enqueue("Blocked head");
    await database.update(deliveryTable).set({ status: blocker === "sending" ? "sending" : "pending",
      attempts: 1, updatedAt: new Date(), startedAt: new Date() }).where(eq(deliveryTable.id, head.id));
    const successors = [];
    for (let index = 0; index < 20; index++) successors.push(await blocked.enqueue(`Must stay behind head ${index}`));
    const ready = await fixture(t), reply = await ready.enqueue("Independent reply");
    await database.update(deliveryTable).set({ createdAt: new Date() }).where(eq(deliveryTable.id, reply.id));
    const calls: SendTextInput[] = [];
    await new MessagingWorker(ready.service, { async sendText(input) {
      calls.push(input); return { messageId: randomUUID(), status: "SENT", service: "imessage" };
    } }).drain();
    assert.deepEqual(calls.map(call => call.text), ["Independent reply"]);
    assert.equal(calls[0].to, ready.connection.phoneNumber);
    assert.equal((await ready.read(reply.id)).status, "sent");
    assert.equal((await blocked.read(head.id)).attempts, 1);
    for (const successor of successors) {
      const row = await blocked.read(successor.id);
      assert.equal(row.status, "pending");
      assert.equal(row.attempts, 0, "FIFO successors remain undispatched");
    }
  });
}
