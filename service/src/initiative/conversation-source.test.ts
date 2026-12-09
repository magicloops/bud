import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { InitiativeSourceLease } from "./contracts.js";

test("conversation opportunities start after activation, stay owner-visible and never recurse from automated turns", {
  skip: process.env.BUD_DATA_DB_TEST !== "1", timeout: 30_000,
}, async t => {
  const address = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(address.hostname) && /test/i.test(address.pathname));
  const [{ db, pool }, s, { eq }, { InvocationRepository }, { collectConversationSourcePage }] = await Promise.all([
    import("../db/client.js"), import("../db/schema.js"), import("drizzle-orm"),
    import("../agent/invocation-repository.js"), import("./conversation-source.js"),
  ]);
  const suffix = randomUUID(), owners = [`initiative-chat-${suffix}`, `initiative-other-${suffix}`];
  const buds = owners.map(owner => s.asBudId(`bud-${owner}`));
  t.after(async () => {
    try {
      for (const owner of owners) {
        await db.delete(s.initiativeItemTable).where(eq(s.initiativeItemTable.createdByUserId, owner));
        await db.delete(s.initiativeSourceTable).where(eq(s.initiativeSourceTable.createdByUserId, owner));
        await db.delete(s.automationRevisionTable).where(eq(s.automationRevisionTable.createdByUserId, owner));
        await db.delete(s.automationTable).where(eq(s.automationTable.createdByUserId, owner));
      }
      for (const bud of buds) await db.delete(s.budTable).where(eq(s.budTable.budId, bud));
      for (const owner of owners) await db.delete(s.authUserTable).where(eq(s.authUserTable.id, owner)); }
    finally { await pool.end(); }
  });
  for (let i = 0; i < owners.length; i++) {
    await db.insert(s.authUserTable).values({ id: owners[i], name: "Chat fixture", email: `${owners[i]}@example.test`, emailVerified: true });
    await db.insert(s.budTable).values({ budId: buds[i], name: "Bud", createdByUserId: owners[i] });
  }
  const ruleId = randomUUID(), sourceId = randomUUID();
  await db.insert(s.automationTable).values({ id: ruleId, draft: {}, state: "enabled", activeRevision: 1,
    createdByUserId: owners[0], updatedByUserId: owners[0] });
  await db.insert(s.automationRevisionTable).values({ automationId: ruleId, revision: 1, definition: {},
    publicationBoundary: 0, grantVersion: 0, activatedByUserId: owners[0], createdByUserId: owners[0] });
  await db.insert(s.initiativeSourceTable).values({ id: sourceId, automationId: ruleId, revision: 1,
    kind: "conversation", sourceKey: "conversation", createdByUserId: owners[0] });
  const persistReceipts = async (page: Awaited<ReturnType<typeof collectConversationSourcePage>>) => {
    for (const item of page.observations) await db.insert(s.initiativeItemTable).values({ id: randomUUID(),
      sourceId, generation: 0, itemId: item.itemId, itemRevision: item.revision, evidence: item.resource,
      change: item.change, observedAt: item.observedAt, baseline: item.baseline, createdByUserId: owners[0] });
  };
  const repository = new InvocationRepository(db);
  async function completed(ownerIndex: number, text: string, options: { listed?: boolean; deleted?: boolean; origin?: "human" | "automation" | "agent" } = {}) {
    const [thread] = await db.insert(s.threadTable).values({ budId: buds[ownerIndex], title: text,
      createdByUserId: owners[ownerIndex], listed: options.listed ?? true }).returning();
    const admitted = await db.transaction(tx => repository.admitInTransaction(tx, { owner: owners[ownerIndex], threadId: thread.threadId,
      origin: "human", idempotencyKey: randomUUID(), text, model: "gpt-6-luna", reasoningEffort: "none" }));
    await db.update(s.agentInvocationTable).set({ status: "succeeded", origin: options.origin ?? "human", reservesThread: false, updatedAt: new Date() })
      .where(eq(s.agentInvocationTable.id, admitted.invocation.id));
    if (options.deleted) await db.update(s.threadTable).set({ deletedAt: new Date() }).where(eq(s.threadTable.threadId, thread.threadId));
    return admitted.invocation.id;
  }
  await completed(0, "An old completed request");
  let source: InitiativeSourceLease = { id: sourceId, automationId: ruleId, revision: 1, kind: "conversation",
    connectionId: null, calendarId: null, grantEpoch: null, accountEmail: null, cursor: null,
    createdByUserId: owners[0], tenantId: null, leaseOwner: "test", leaseFence: 1, generation: 0 };
  const baseline = await collectConversationSourcePage(source, new AbortController().signal, db);
  assert.deepEqual(baseline.observations, []);
  source = { ...source, cursor: baseline.cursor };
  const first = await completed(0, "Remind me to book the dentist when I finish this project");
  const second = await completed(0, "The project is finished in this other chat");
  await completed(1, "Foreign secret");
  await completed(0, "Unlisted internal secret", { listed: false });
  await completed(0, "Deleted secret", { deleted: true });
  await completed(0, "Automation must not recurse", { origin: "automation" });
  await completed(0, "Subagent must not recurse", { origin: "agent" });
  const page = await collectConversationSourcePage(source, new AbortController().signal, db);
  assert.deepEqual(page.observations.map(item => item.itemId), [first, second]);
  assert.ok(page.observations.every(item => !item.baseline && item.revision === "completed"));
  assert.doesNotMatch(JSON.stringify(page), /secret|must not recurse|old completed/);
  await persistReceipts(page);
  const replay = await collectConversationSourcePage({ ...source, cursor: page.cursor }, new AbortController().signal, db);
  assert.deepEqual(replay.observations, [], "a consumed completion is not a new opportunity");
  const delayed = await completed(0, "A completion commits late");
  await db.update(s.agentInvocationTable).set({ status: "pending" }).where(eq(s.agentInvocationTable.id, delayed));
  const transaction = await pool.connect();
  try {
    await transaction.query("begin");
    await transaction.query("update agent_invocation set status = 'succeeded', updated_at = clock_timestamp() where id = $1", [delayed]);
    const later = await completed(0, "A later completion commits first");
    const advanced = await collectConversationSourcePage({ ...source, cursor: page.cursor }, new AbortController().signal, db);
    assert.deepEqual(advanced.observations.map(item => item.itemId), [later]);
    await persistReceipts(advanced);
    await transaction.query("commit");
    const afterCommit = await collectConversationSourcePage({ ...source, cursor: advanced.cursor }, new AbortController().signal, db);
    assert.deepEqual(afterCommit.observations.map(item => item.itemId), [delayed], "late commit cannot fall behind a moving timestamp cursor");
    await persistReceipts(afterCommit);
  } finally { await transaction.query("rollback"); transaction.release(); }
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(collectConversationSourcePage(source, aborted.signal, db), { name: "AbortError" });
});
