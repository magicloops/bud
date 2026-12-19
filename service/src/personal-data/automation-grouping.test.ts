import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { config } from "../config.js";
import * as s from "../db/schema.js";
import { ContactProcessor } from "./contact-processor.js";
import { PostgresIngestRepository } from "./repository.js";
import { parseBatch } from "./parser.js";
import { AutomationMatcher } from "./automation-matcher.js";
import { AutomationAdmission } from "./automation-admission.js";
import { checkAutomationPolicy, loadAutomationDataCeiling } from "./automation-policy.js";
import { automationStartEvidence } from "./automation-contact-context.js";
import { Places } from "./places.js";

test("location triggers for one conversation combine into one timeline run, one run at a time", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(config.databaseUrl).hostname));
  const namespace = `automation_grouping_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl });
  const pool = new Pool({ connectionString: config.databaseUrl, options: `-c search_path=${namespace}` });
  const db = drizzle(pool, { schema: s });
  t.after(async () => {
    await pool.end();
    try { await admin.query(`drop schema if exists "${namespace}" cascade`); }
    finally { await admin.end(); }
  });
  await admin.query(`create schema "${namespace}"`);
  for (const table of ["data_owner_state", "data_installation", "data_collection_epoch", "data_event", "data_processing_job",
    "location_observation", "location_visit", "location_visit_name", "place", "place_presence", "place_presence_event",
    "health_workout", "data_domain_event",
    "automation", "automation_revision", "automation_delivery", "automation_bootstrap", "automation_bootstrap_member", "automation_bootstrap_group",
    "agent_invocation", "agent_invocation_action", "data_source_setting", "bud_data_grant", "agent_data_grant", "agent_data_grant_history", "data_access_log", "machine", "bud", "bud_machine", "thread", "message", "browser_handoff"])
    await admin.query(`create table "${namespace}"."${table}" (like public."${table}" including all)`);

  const owner = "grouping-owner", budId = "bud", thread = randomUUID();
  const repository = new PostgresIngestRepository(db), processor = new ContactProcessor(db), places = new Places(db);
  const now = Date.now(), ago = (minutes: number) => new Date(now - minutes * 60_000);
  const visit = (key: string, arrival: Date, departure: Date | null, lat: number) => ["location.visit.v2", { visit_key: key,
    phase: departure ? "completed" : "arrived", arrival_at: arrival.toISOString(), departure_at: departure?.toISOString() ?? null,
    coordinate: { lat, lon: -122.4 }, horizontal_accuracy_m: 20 }] as [string, unknown];
  // The service names a visit (Phase 11's naming worker, which calls Geoapify); admission waits for
  // a name from after the visit ended. Tests write the name the worker would.
  const nameVisit = async (key: string, short: string | null = null, at = new Date()) => {
    const values = { address: short ? { full: short, short, city: null, city_with_context: null, region: null, region_code: null } : null,
      place: null, namedAt: at, receivedAt: at, source: "geoapify", rawEventId: null };
    await db.insert(s.locationVisitNameTable).values({ id: randomUUID(), visitKey: key, createdByUserId: owner, ...values })
      .onConflictDoUpdate({ target: [s.locationVisitNameTable.createdByUserId, s.locationVisitNameTable.visitKey], set: values });
  };
  const upload = async (values: Array<[string, unknown]>, options: { names?: boolean } = {}) => {
    const context = { userId: owner, installationId: "phone", collectionEpoch: "legacy", batchId: randomUUID() };
    const lines = values.map(([type, payload]) => JSON.stringify({ schema_version: 1, event_id: randomUUID(), event_type: type,
      occurred_at: ago(0).toISOString(), recorded_at: ago(0).toISOString(), actor: { user_id: owner, installation_id: "phone" }, payload }));
    await repository.persist(context, await parseBatch(Buffer.from(lines.join("\n")), "", context));
    while (await processor.processNext()) { /* drain */ }
    if (options.names !== false) for (const [type, payload] of values) {
      const visit = payload as { phase?: string; visit_key?: string };
      if (type === "location.visit.v2" && visit.phase === "completed") await nameVisit(visit.visit_key!);
    }
  };

  const home = await places.create(owner, { name: "Home", latitude: 37.70, longitude: -122.4 }, "user");
  const office = await places.create(owner, { name: "Office", latitude: 37.71, longitude: -122.4 }, "user");
  await db.update(s.placeTable).set({ geometryChangedAt: ago(1000) });
  // The device, the agent Bud, and the grant that makes the device the Bud's default machine.
  await db.insert(s.machineTable).values({ machineId: "machine", name: "Fixture", os: "test", arch: "test", createdByUserId: owner });
  await db.insert(s.budTable).values({ budId, name: "Fixture", createdByUserId: owner });
  await db.insert(s.budMachineTable).values({ budId, machineId: "machine", isDefault: true, createdByUserId: owner });
  await db.insert(s.threadTable).values({ threadId: thread, budId, createdByUserId: owner, modelId: "gpt-6-astra", reasoningEffort: "medium" });
  await db.insert(s.budDataGrantTable).values(["location"].map(source => ({
      budId: budId, createdByUserId: owner, version: 1, allowed: true, source,
    })));
  await db.insert(s.dataSourceSettingTable).values({ createdByUserId: owner, source: "location", enabled: true, changedBy: "web" });
  await db.insert(s.agentDataGrantTable).values({ createdByUserId: owner, updatedByUserId: owner, version: 1, scopes: ["location.read"], historyDays: 90 });
  const common = { instruction: "", bud_id: budId, model_mode: "inherit", origin_thread_id: thread, model: "", reasoning_effort: "none",
    target: { mode: "existing_thread", thread_id: thread }, latest_start_seconds: 3600, max_invocations_per_day: 10,
    data_access: { scopes: ["location.read"], history_days: 30 }, max_event_age_seconds: 21600 };
  const rule = async (id: string, definition: Record<string, unknown>) => {
    await db.insert(s.automationTable).values({ id, state: "enabled", version: 1, activeRevision: 1, draft: definition, createdByUserId: owner, updatedByUserId: owner });
    await db.insert(s.automationRevisionTable).values({ automationId: id, revision: 1, definition, publicationBoundary: 0,
      grantVersion: 1, activatedByUserId: owner, createdByUserId: owner });
  };
  await rule("leave-home", { ...common, name: "Leave Home", instruction: "Say I left home.", event_type: "place.departed", place_trigger: { place_ids: [home.id] } });
  await rule("ended", { ...common, name: "Visit ended", instruction: "Say where I was.", event_type: "visit.ended",
    visit_filter: { place_ids: [], min_duration_minutes: 0 } });
  await rule("arrive-office", { ...common, name: "Arrive at Office", instruction: "Say I arrived.", event_type: "place.arrived",
    place_trigger: { place_ids: [office.id] } });
  // Same conversation, but different data access: never shares a run.
  await rule("arrive-office-weekly", { ...common, name: "Office log", instruction: "Log it.", event_type: "place.arrived",
    place_trigger: { place_ids: [office.id] }, data_access: { scopes: ["location.read"], history_days: 7 } });

  // Left home (a completed visit), then arrived at the Office: all published together.
  await upload([visit("h", ago(90), ago(20), 37.70), visit("o", ago(10), null, 37.71)]);
  const matcher = new AutomationMatcher(db), admission = new AutomationAdmission(db);
  while (await matcher.matchNext(owner)) { /* drain */ }
  const delivery = async (id: string) => (await db.select().from(s.automationDeliveryTable).where(eq(s.automationDeliveryTable.automationId, id)))[0];
  // Hold the differently-scoped delivery back for now, so the order is deterministic.
  const weeklyId = (await delivery("arrive-office-weekly")).id;
  await db.update(s.automationDeliveryTable).set({ nextAttemptAt: ago(-60) }).where(eq(s.automationDeliveryTable.id, weeklyId));
  while (await admission.admitNext(owner)) { /* drain */ }
  const grouped = await Promise.all(["leave-home", "ended", "arrive-office"].map(delivery));
  assert.deepEqual(grouped.map(row => row.status), ["admitted", "admitted", "admitted"]);
  assert.equal(new Set(grouped.map(row => row.invocationId)).size, 1, "one run for the three");
  // Due now, while the run is queued: it waits (different data access, so its own run, next).
  await db.update(s.automationDeliveryTable).set({ nextAttemptAt: ago(1) }).where(eq(s.automationDeliveryTable.id, weeklyId));
  while (await admission.admitNext(owner)) { /* drain */ }
  const weekly = await delivery("arrive-office-weekly");
  assert.deepEqual([weekly.status, weekly.outcomeCode], ["pending", "location_run_in_progress"]);

  const [invocation] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, grouped[0].invocationId!));
  const [input] = await db.select().from(s.messageTable).where(eq(s.messageTable.messageId, invocation.inputMessageId));
  assert.match(input.content, /^Since the last update:\n- Left Home [^\n]+\.\n- A visit at [^\n]+ ended [^\n]+\.\n- Arrived at Office [^\n]+\.\n\n/,
    "in the order things happened");
  assert.match(input.content, /\n\nFor "Leave Home": Say I left home\.\nFor "Visit ended": Say where I was\.\nFor "Arrive at Office": Say I arrived\.\n\n---\n/);
  assert.match(input.content, /- Triggered by the "Leave Home", "Visit ended" and "Arrive at Office" automations \(IDs leave-home, ended, arrive-office\)\./);
  assert.equal((input.content.match(/Times are in UTC/g) ?? []).length, 1, "shared reference lines once");
  assert.deepEqual([input.metadata?.automation_name, (input.metadata?.automation_names as string[]).length, (input.metadata?.delivery_ids as string[]).length],
    ["Leave Home, Visit ended and Arrive at Office", 3, 3]);
  const evidence = await db.transaction(tx => automationStartEvidence(tx, invocation));
  const [log] = await db.select().from(s.dataAccessLogTable).where(eq(s.dataAccessLogTable.invocationId, invocation.id));
  assert.deepEqual(log.automationIds?.slice().sort(), ["arrive-office", "ended", "leave-home"]);
  assert.equal(log.recordCount, 3);
  const json = JSON.parse(evidence!.slice(evidence!.indexOf("{")));
  assert.deepEqual(json.events.map((entry: { trigger: string }) => entry.trigger), ["place.departed", "visit.ended", "place.arrived"]);

  // A straggler (a visit that ended before the Office arrival already told) joins the run while
  // it hasn't started: the input becomes the timeline with it in its place.
  await upload([visit("x", ago(70), ago(25), 37.75)]);
  while (await matcher.matchNext(owner)) { /* drain */ }
  const visitDelivery = async (key: string) => {
    const [row] = await db.select({ delivery: s.automationDeliveryTable }).from(s.automationDeliveryTable)
      .innerJoin(s.dataDomainEventTable, eq(s.dataDomainEventTable.id, s.automationDeliveryTable.domainEventId))
      .innerJoin(s.locationVisitTable, eq(s.locationVisitTable.id, s.dataDomainEventTable.visitId))
      .where(eq(s.locationVisitTable.visitKey, key));
    return row.delivery;
  };
  // Its deadline is earlier than the run's (it may start for 30 more minutes, the run for an hour).
  await db.update(s.automationDeliveryTable).set({ latestStartAt: ago(-30) }).where(eq(s.automationDeliveryTable.id, (await visitDelivery("x")).id));
  while (await admission.admitNext(owner)) { /* drain */ }
  const joined = await visitDelivery("x");
  assert.deepEqual([joined.status, joined.invocationId, joined.outcomeCode], ["admitted", invocation.id, "joined_unstarted_run"]);
  const [rewritten] = await db.select().from(s.messageTable).where(eq(s.messageTable.messageId, invocation.inputMessageId));
  // Visit x ended (25 minutes ago) before leaving home (20 minutes ago), so it comes first.
  assert.match(rewritten.content, /^Since the last update:\n- A visit at [^\n]+ ended [^\n]+, after 45 minutes\.\n- Left Home [^\n]+\.\n- A visit at [^\n]+ ended [^\n]+\.\n- Arrived at Office [^\n]+\.\n/);
  assert.equal((rewritten.metadata?.delivery_ids as string[]).length, 4);
  // The run must start by the earliest deadline among its deliveries, the straggler's included.
  const [rescheduled] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, invocation.id));
  assert.ok(ago(-30) < invocation.latestStartAt!);
  assert.equal(rescheduled.latestStartAt?.getTime(), ago(-30).getTime());

  // Once the run has started, a straggler can't join: it's a quiet entry, with no run and no push.
  await db.update(s.agentInvocationTable).set({ status: "running", workerId: "worker", leaseExpiresAt: ago(-5) })
    .where(eq(s.agentInvocationTable.id, invocation.id));
  const ceiling = await loadAutomationDataCeiling(thread, owner, invocation.turnId, db);
  assert.deepEqual(ceiling?.automationIds, ["arrive-office", "ended", "leave-home"]);
  await upload([visit("y", ago(60), ago(30), 37.76)]);
  while (await matcher.matchNext(owner)) { /* drain */ }
  while (await admission.admitNext(owner)) { /* drain */ }
  const folded = await visitDelivery("y");
  assert.deepEqual([folded.status, folded.invocationId, folded.outcomeCode], ["folded", null, "older_than_last_update"]);
  const [entry] = await db.select().from(s.messageTable).where(eq(s.messageTable.messageId, folded.timelineMessageId!));
  assert.match(entry.content, /^Earlier: A visit at [^\n]+ ended [^\n]+, after 30 minutes\.$/);
  assert.deepEqual([entry.role, entry.threadId, entry.metadata?.timeline_entry, entry.metadata?.origin], ["system", thread, true, "automation"]);
  const runs = await db.select().from(s.agentInvocationTable);
  assert.equal(runs.length, 1, "no run for the straggler");
  // A newer event while the run is running still waits for the next run.
  await upload([visit("z", ago(9), ago(4), 37.80)]);
  while (await matcher.matchNext(owner)) { /* drain */ }
  while (await admission.admitNext(owner)) { /* drain */ }
  const newer = await visitDelivery("z");
  assert.deepEqual([newer.status, newer.outcomeCode], ["pending", "location_run_in_progress"]);
  // Folding needs more than 5 minutes: a visit end 2 minutes older than the newest event told (like
  // a departure published after its settle wait, November 5) isn't a backlog. It waits for the next run.
  await upload([visit("q", ago(40), ago(12), 37.81)]);
  while (await matcher.matchNext(owner)) { /* drain */ }
  while (await admission.admitNext(owner)) { /* drain */ }
  const close = await visitDelivery("q");
  assert.deepEqual([close.status, close.outcomeCode], ["pending", "location_run_in_progress"]);
  // A run resuming after the user answered is `leased` again, but it has started (its input has
  // `model_context_at`): a straggler folds instead of rewriting that input.
  await db.update(s.messageTable).set({ metadata: { ...rewritten.metadata, model_context_at: ago(5).toISOString() } })
    .where(eq(s.messageTable.messageId, invocation.inputMessageId));
  await db.update(s.agentInvocationTable).set({ status: "leased", workerId: "worker", leaseExpiresAt: ago(-5) })
    .where(eq(s.agentInvocationTable.id, invocation.id));
  await upload([visit("w", ago(55), ago(35), 37.77)]);
  while (await matcher.matchNext(owner)) { /* drain */ }
  while (await admission.admitNext(owner)) { /* drain */ }
  assert.equal((await visitDelivery("w")).status, "folded");
  assert.equal((await db.select().from(s.messageTable).where(eq(s.messageTable.messageId, invocation.inputMessageId)))[0].content,
    rewritten.content, "the started run's input is unchanged");
  await db.update(s.agentInvocationTable).set({ status: "pending", workerId: null, leaseExpiresAt: null })
    .where(eq(s.agentInvocationTable.id, invocation.id));

  // Every rule in the run is checked at start: one paused holds it, one deleted ends it.
  assert.equal(await checkAutomationPolicy(invocation, true, db), "ready");
  await db.update(s.automationTable).set({ state: "paused" }).where(eq(s.automationTable.id, "ended"));
  assert.equal(await checkAutomationPolicy(invocation, true, db), "retry_wait");
  await db.update(s.automationTable).set({ state: "deleted" }).where(eq(s.automationTable.id, "ended"));
  await assert.rejects(checkAutomationPolicy(invocation, true, db), { code: "automation_authority_lost" });

  // Once the run is over, what waited forms the next run.
  await db.update(s.agentInvocationTable).set({ status: "succeeded" }).where(eq(s.agentInvocationTable.id, invocation.id));
  await db.update(s.automationDeliveryTable).set({ nextAttemptAt: ago(1) }).where(eq(s.automationDeliveryTable.id, weekly.id));
  while (await admission.admitNext(owner)) { /* drain */ }
  const next = await delivery("arrive-office-weekly");
  assert.equal(next.status, "admitted");
  assert.notEqual(next.invocationId, invocation.id);
  const [nextInvocation] = await db.select().from(s.agentInvocationTable).where(eq(s.agentInvocationTable.id, next.invocationId!));
  const [nextInput] = await db.select().from(s.messageTable).where(eq(s.messageTable.messageId, nextInvocation.inputMessageId));
  assert.match(nextInput.content, /^Arrived at Office [^\n]+\.\n\nLog it\./, "a run of one keeps the single-event form");
});
