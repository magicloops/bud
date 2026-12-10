import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import test, { after, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import * as s from "../db/schema.js";
import { insertThread } from "../routes/threads/creation-repository.js";
import { Automations } from "../personal-data/automations.js";
import { AutomationAdmission } from "../personal-data/automation-admission.js";
import { automationDefinitionSchema, type InitiativeDefinition } from "../personal-data/automation-contracts.js";
import { GoogleConnections, googleConnections } from "../google/connections.js";
import { encryptGoogleCredentials } from "../google/credentials.js";
import { serviceScopes } from "../google/config.js";
import { InitiativeRepository, loadNotificationExecution, validateNotificationModel } from "./repository.js";
import type { InitiativePage } from "./contracts.js";

const enabled = process.env.BUD_DATA_DB_TEST === "1";
after(async () => { await pool.end(); });

async function fixture(t: TestContext) {
  const url = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname) && /test/i.test(url.pathname));
  const owner = `initiative-repo-${randomUUID()}`, budId = s.asBudId(`bud-${randomUUID()}`), key = randomBytes(32);
  await db.insert(s.authUserTable).values({ id: owner, email: `${owner}@example.test`, name: "Fixture", emailVerified: true });
  await db.insert(s.budTable).values({ budId, name: "Fixture", createdByUserId: owner });
  t.after(async () => {
    for (const table of [s.automationDeliveryTable, s.initiativeItemTable, s.initiativeSourceTable,
      s.automationRevisionTable, s.automationTable, s.dataOwnerStateTable, s.googleConnectionTable])
      await db.delete(table).where(eq(table.createdByUserId, owner));
    await db.delete(s.budTable).where(eq(s.budTable.budId, budId));
    await db.delete(s.authUserTable).where(eq(s.authUserTable.id, owner));
  });
  const thread = await db.transaction(tx => insertThread(tx, { owner, budId, title: "Text Bud", modelId: "gpt-5.6-luna", reasoningEffort: "low" }));
  const connectionId = randomUUID();
  await db.insert(s.messagingConnectionTable).values({ id: connectionId, threadId: thread.threadId, createdByUserId: owner,
    fromNumber: "+15550000000", phoneNumber: `+1${String(Math.floor(Math.random() * 9e9) + 1e9)}`, status: "connected", verifiedAt: new Date() });
  const google = new GoogleConnections({ clientId: "fixture", clientSecret: "fixture", redirectUri: "https://bud.example/callback" }, db, () => key);
  t.mock.method(googleConnections, "readAuthorization", google.readAuthorization.bind(google));
  const accounts = [randomUUID(), randomUUID()];
  for (const id of accounts) await db.insert(s.googleConnectionTable).values({ id, createdByUserId: owner,
    accountSubject: id, accountEmail: `${id}@example.test`, oauthClientId: "fixture", status: "connected", grantEpoch: 1,
    grantedScopes: [...serviceScopes("gmail", "read_only"), ...serviceScopes("calendar", "read_only")],
    encryptedCredentials: encryptGoogleCredentials({ tokens: { access_token: "fixture", refresh_token: "fixture" },
      serviceAccess: { gmail: "read_only", calendar: "read_only", drive: "none" } }, JSON.stringify([owner, id, "fixture"]), key) });
  const definition = automationDefinitionSchema.parse({ event_type: "initiative", name: "Useful updates", instruction: "Only actionable updates",
    bud_id: budId, model_mode: "explicit", model: "gpt-5.6-luna", reasoning_effort: "low", target: { mode: "new_thread" },
    latest_start_seconds: 86400, max_invocations_per_day: 100, data_access: { scopes: [], history_days: 7 },
    notification: { channel: "imessage", connection_id: connectionId, thread_id: thread.threadId },
    initiative: { google: [{ service: "gmail", connection_id: accounts[0] }], conversation_history: false } }) as InitiativeDefinition;
  const rules = new Automations(db), repo = new InitiativeRepository(db);
  const activate = async (value: unknown = definition) => {
    const draft = await rules.create(owner, value);
    return rules.activate(owner, draft.automation_id, { expected_version: draft.version, expected_grant_version: 0, acknowledge_standing_work: true });
  };
  const claim = async () => { const lease = await repo.claimNext(`fixture-${owner}`); assert.ok(lease); assert.equal(lease.createdByUserId, owner); return lease; };
  const due = async (id: string) => { await db.update(s.initiativeSourceTable).set({ nextPollAt: new Date(0) }).where(eq(s.initiativeSourceTable.id, id)); };
  return { owner, budId, thread, connectionId, accounts, google, definition, rules, repo, activate, claim, due };
}

const page = (itemId: string, revision: string, baseline = false, grantEpoch = 1): InitiativePage => ({
  cursor: { history: revision }, grantEpoch, ready: true, accountEmail: "fixture@example.test",
  observations: [{ itemId, revision, resource: { id: itemId, summary: revision }, change: "received", observedAt: new Date(), baseline }],
});

test("activation creates independent account/service sources only after explicit consent and validates phone ownership", { skip: !enabled }, async t => {
  const f = await fixture(t);
  const value = { ...f.definition, initiative: { google: [
    { service: "gmail", connection_id: f.accounts[0] }, { service: "gmail", connection_id: f.accounts[1] },
    { service: "calendar", connection_id: f.accounts[1], calendar_ids: ["primary", "work"] }], conversation_history: true } };
  const draft = await f.rules.create(f.owner, value);
  assert.equal((await db.select().from(s.initiativeSourceTable).where(eq(s.initiativeSourceTable.createdByUserId, f.owner))).length, 0);
  await assert.rejects(f.rules.activate(f.owner, draft.automation_id, { expected_version: 0, expected_grant_version: 0 }));
  await f.rules.activate(f.owner, draft.automation_id, { expected_version: 0, expected_grant_version: 0, acknowledge_standing_work: true });
  const sources = await db.select().from(s.initiativeSourceTable).where(eq(s.initiativeSourceTable.createdByUserId, f.owner));
  assert.equal(sources.length, 5); assert.ok(sources.every(row => row.cursor === null && row.ready === false && row.revision === 1));
  assert.equal(new Set(sources.map(row => row.sourceKey)).size, 5);
  await assert.rejects(f.rules.create(f.owner, { ...f.definition, notification: { ...f.definition.notification, connection_id: randomUUID() } }),
    { code: "notification_destination_unavailable" });
  await assert.rejects(f.rules.create(f.owner, { ...f.definition, initiative: { google: [{ service: "gmail", connection_id: randomUUID() }], conversation_history: false } }));
  assert.throws(() => validateNotificationModel("machine-local:fixture:model"), { code: "notification_cloud_model_required" });
});

test("source lease, evidence and cursor commit atomically; baseline and replay never enqueue duplicate work", { skip: !enabled }, async t => {
  const f = await fixture(t); await f.activate();
  const claims = await Promise.all([f.repo.claimNext("worker-a"), f.repo.claimNext("worker-b")]);
  assert.equal(claims.filter(Boolean).length, 1);
  const initial = claims.find(Boolean)!;
  await f.repo.persistPage(initial, page("message", "baseline", true));
  assert.equal((await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.createdByUserId, f.owner))).length, 0);
  await assert.rejects(f.repo.persistPage(initial, page("message", "stale")), { code: "initiative_authority_lost" });
  await f.due(initial.id); const lease = await f.claim();
  assert.deepEqual(await f.repo.getSnapshot(lease, "message"), { id: "message", summary: "baseline" });
  const invalid = page("message", "v2"); invalid.observations.push({ ...invalid.observations[0], itemId: "", revision: "broken" });
  await assert.rejects(f.repo.persistPage(lease, invalid), { code: "invalid_initiative" });
  const [rolledBack] = await db.select().from(s.initiativeSourceTable).where(eq(s.initiativeSourceTable.id, lease.id));
  assert.deepEqual(rolledBack.cursor, { history: "baseline" }); assert.equal(rolledBack.leaseOwner, lease.leaseOwner);
  await f.repo.persistPage(lease, page("message", "v2"));
  await f.due(lease.id); await f.repo.persistPage(await f.claim(), page("message", "v2"));
  const items = await db.select().from(s.initiativeItemTable).where(eq(s.initiativeItemTable.createdByUserId, f.owner));
  assert.equal(items.length, 2); assert.deepEqual(items.find(row => !row.baseline)?.previous, { id: "message", summary: "baseline" });
  assert.equal((await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.createdByUserId, f.owner))).length, 1);
});

test("grant changes silently rebaseline, fence old evidence and cancel queued source work", { skip: !enabled }, async t => {
  const f = await fixture(t); await f.activate();
  const initial = await f.claim(); await f.repo.persistPage(initial, page("old", "1"));
  await db.update(s.googleConnectionTable).set({ grantEpoch: 2 }).where(eq(s.googleConnectionTable.id, f.accounts[0]));
  await f.due(initial.id); const next = await f.claim();
  await f.repo.assertSourceCurrent(next); // Changed epoch must allow the collector to discover and reset it.
  await assert.rejects(f.repo.persistPage(next, page("new", "2", false, 2)), { code: "initiative_authority_lost" });
  await f.repo.persistPage(next, { ...page("new", "2", true, 2), reset: true });
  const [source] = await db.select().from(s.initiativeSourceTable).where(eq(s.initiativeSourceTable.id, initial.id));
  assert.equal(source.generation, 1); assert.equal(source.grantEpoch, 2);
  const [oldDelivery] = await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.createdByUserId, f.owner));
  assert.equal(oldDelivery.status, "canceled"); assert.equal(oldDelivery.outcomeCode, "initiative_source_reset");
  await f.due(source.id); const latest = await f.claim();
  assert.equal(await f.repo.getSnapshot(latest, "old"), null);
  await f.google.revokeService(f.owner, f.accounts[0], "gmail");
  await assert.rejects(f.repo.assertSourceCurrent(latest));
  await assert.rejects(f.repo.persistPage(latest, page("revoked", "3", false, 2)));
});

test("admission uses one internal thread, rejects superseded observations and pause cancels pending judgments", { skip: !enabled }, async t => {
  const f = await fixture(t), rule = await f.activate(), admission = new AutomationAdmission(db);
  const first = await f.claim(); await f.repo.persistPage(first, page("event", "1"));
  await f.due(first.id); await f.repo.persistPage(await f.claim(), page("event", "2"));
  await admission.admitNext(f.owner); // Older event version is no longer actionable.
  await admission.admitNext(f.owner);
  const records = await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.createdByUserId, f.owner));
  assert.equal(records.filter(row => row.status === "failed").length, 1);
  const admitted = records.find(row => row.status === "admitted")!; assert.ok(admitted?.invocationId);
  const execution = await loadNotificationExecution({ id: admitted.invocationId, createdByUserId: f.owner }); assert.ok(execution);
  const [internal] = await db.select().from(s.threadTable).where(eq(s.threadTable.threadId, execution.executionThreadId));
  assert.equal(internal.listed, false); assert.equal(internal.createdByUserId, f.owner); assert.notEqual(internal.threadId, f.thread.threadId);
  await f.due(first.id); await f.repo.persistPage(await f.claim(), page("other", "1"));
  await admission.admitNext(f.owner);
  const invocations = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.createdByUserId, f.owner));
  assert.equal(new Set(invocations.map(row => row.threadId)).size, 1);
  await f.due(first.id); await f.repo.persistPage(await f.claim(), page("pending", "1"));
  await f.rules.pause(f.owner, rule.automation_id, { expected_version: rule.version, cancel_pending: false, cancel_active: false });
  assert.equal(await f.repo.claimNext("paused"), null);
  assert.ok((await db.select().from(s.automationDeliveryTable).where(and(eq(s.automationDeliveryTable.createdByUserId, f.owner), eq(s.automationDeliveryTable.status, "pending")))).length === 0);
  await assert.rejects(loadNotificationExecution({ id: admitted.invocationId, createdByUserId: f.owner }));
});

test("phone schedules remain separate from ordinary schedule invocations and schema rejects ambiguous triggers", { skip: !enabled }, async t => {
  const f = await fixture(t), admission = new AutomationAdmission(db);
  const { initiative: _initiative, ...base } = f.definition;
  const schedule = { ...base, event_type: "schedule", target: { mode: "existing_thread", thread_id: f.thread.threadId },
    schedule: { local_time: "12:00", weekdays: [1, 2, 3, 4, 5, 6, 7], timezone: "UTC" } };
  await assert.rejects(f.rules.create(f.owner, { ...schedule, data_access: { scopes: ["contacts.read"], history_days: 7 } }), { code: "notification_tools_not_supported" });
  const phone = await f.activate(schedule), { notification: _notification, ...ordinary } = schedule;
  const normal = await f.activate(ordinary);
  for (const rule of [phone, normal]) await db.insert(s.automationDeliveryTable).values({ id: randomUUID(), automationId: rule.automation_id,
    revision: rule.active_revision!, scheduledFor: new Date(), latestStartAt: new Date(Date.now() + 60_000), createdByUserId: f.owner });
  await admission.admitNext(f.owner); await admission.admitNext(f.owner);
  const rows = await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.createdByUserId, f.owner));
  assert.equal(new Set(rows.map(row => row.invocationId)).size, 2);
  for (const row of rows) assert.equal(Boolean(await loadNotificationExecution({ id: row.invocationId!, createdByUserId: f.owner })), row.automationId === phone.automation_id);
  await assert.rejects(db.insert(s.automationDeliveryTable).values({ id: randomUUID(), automationId: phone.automation_id,
    revision: phone.active_revision!, latestStartAt: new Date(), createdByUserId: f.owner }),
    (error: unknown) => (error as { cause?: { constraint?: string } }).cause?.constraint === "automation_delivery_trigger_check");
});

test("Calendar resource access loss retires admitted and pending evidence before a silent recovery baseline", { skip: !enabled }, async t => {
  const f = await fixture(t), admission = new AutomationAdmission(db);
  await f.activate({ ...f.definition, initiative: { google: [{ service: "calendar", connection_id: f.accounts[0], calendar_ids: ["primary"] }], conversation_history: false } });
  const initial = await f.claim(); await f.repo.persistPage(initial, page("event", "1"));
  await admission.admitNext(f.owner);
  const [admitted] = await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.createdByUserId, f.owner));
  assert.ok(await loadNotificationExecution({ id: admitted.invocationId!, createdByUserId: f.owner }));
  await f.due(initial.id); await f.repo.persistPage(await f.claim(), page("pending", "1"));
  await f.due(initial.id); const failing = await f.claim();
  await f.repo.failSource(failing, "initiative_source_access_lost");
  await assert.rejects(loadNotificationExecution({ id: admitted.invocationId!, createdByUserId: f.owner }), { code: "initiative_authority_lost" });
  const [reset] = await db.select().from(s.initiativeSourceTable).where(eq(s.initiativeSourceTable.id, initial.id));
  assert.equal(reset.generation, 1); assert.equal(reset.cursor, null); assert.equal(reset.ready, false);
  assert.equal((await db.select().from(s.automationDeliveryTable).where(and(eq(s.automationDeliveryTable.createdByUserId, f.owner),
    eq(s.automationDeliveryTable.status, "pending")))).length, 0);
  await f.due(initial.id); const recovery = await f.claim(); await f.repo.assertSourceCurrent(recovery);
  await f.repo.persistPage(recovery, page("current", "baseline", true));
  await assert.rejects(loadNotificationExecution({ id: admitted.invocationId!, createdByUserId: f.owner }));
  const [restored] = await db.select().from(s.initiativeSourceTable).where(eq(s.initiativeSourceTable.id, initial.id));
  assert.equal(restored.lastError, null); assert.equal(restored.generation, 1);
});

test("delivery history resolves each revision's owned phone chat without exposing internal or unavailable destinations", { skip: !enabled }, async t => {
  const f = await fixture(t);
  const { initiative: _initiative, ...base } = f.definition;
  const definition = { ...base, event_type: "schedule", schedule: { local_time: "12:00", weekdays: [1], timezone: "UTC" } };
  const rule = await f.activate(definition), oldId = randomUUID(), nextId = randomUUID();
  await db.insert(s.automationDeliveryTable).values({ id: oldId, automationId: rule.automation_id, revision: rule.active_revision!,
    scheduledFor: new Date(), latestStartAt: new Date(Date.now() + 60_000), createdByUserId: f.owner });
  await new AutomationAdmission(db).admitNext(f.owner);
  const nextThread = await db.transaction(tx => insertThread(tx, { owner: f.owner, budId: f.budId,
    title: "New Text Bud", modelId: "gpt-5.6-luna", reasoningEffort: "low" }));
  await db.update(s.messagingConnectionTable).set({ threadId: nextThread.threadId }).where(eq(s.messagingConnectionTable.id, f.connectionId));
  const changed = await f.rules.update(f.owner, rule.automation_id, { expected_version: rule.version,
    definition: { ...definition, notification: { ...definition.notification, thread_id: nextThread.threadId } } });
  const active = await f.rules.activate(f.owner, rule.automation_id, { expected_version: changed.version,
    expected_grant_version: 0, acknowledge_standing_work: true });
  await db.insert(s.automationDeliveryTable).values({ id: nextId, automationId: rule.automation_id, revision: active.active_revision!,
    scheduledFor: new Date(), latestStartAt: new Date(Date.now() + 60_000), createdByUserId: f.owner });
  const history = () => f.rules.history(f.owner, rule.automation_id);
  const rows = (await history()).items;
  assert.equal(rows.find(row => row.delivery_id === oldId)?.notification_thread_id, f.thread.threadId);
  assert.equal(rows.find(row => row.delivery_id === nextId)?.notification_thread_id, nextThread.threadId);
  const old = rows.find(row => row.delivery_id === oldId)!;
  assert.equal(old.notification_channel, "imessage"); assert.notEqual(old.invocation?.thread_id, old.notification_thread_id);
  await db.update(s.threadTable).set({ deletedAt: new Date() }).where(eq(s.threadTable.threadId, f.thread.threadId));
  const deleted = (await history()).items.find(row => row.delivery_id === oldId)!;
  assert.equal(deleted.notification_thread_id, null); assert.equal(deleted.notification_channel, "imessage");
  const foreign = await fixture(t);
  await assert.rejects(f.rules.history(foreign.owner, rule.automation_id), { code: "automation_not_found" });
  await db.update(s.automationRevisionTable).set({ definition: { ...definition, bud_id: foreign.budId,
    notification: { ...definition.notification, thread_id: foreign.thread.threadId } } }).where(and(
    eq(s.automationRevisionTable.automationId, rule.automation_id), eq(s.automationRevisionTable.revision, rule.active_revision!)));
  assert.equal((await history()).items.find(row => row.delivery_id === oldId)?.notification_thread_id, null);
});
