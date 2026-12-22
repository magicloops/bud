import { BudRepository, DatabaseBudContentPointer } from "../bud-content/index.js";
import { BudContentChanges } from "../bud-content/accept.js";
import { parseContent, type ContentCommand } from "./content-cli.js";
import { AutomationAdmission } from "../personal-data/automation-admission.js";
import { AutomationProposals } from "../personal-data/automation-proposals.js";
import { AutomationBootstrapProposals } from "../personal-data/automation-bootstrap-proposals.js";
import { Automations } from "../personal-data/automations.js";
import type { ManagementOperation } from "../personal-data/automation-management.js";
import Fastify from "fastify";
import { googleRetentionInventory } from "../google/retention.js";
import { AgentAccounts } from "../google/mcp-accounts.js";
import { GoogleTasks } from "../google/mcp-tasks.js";
import { GoogleOAuth } from "../google/oauth.js";
import { googleFixture } from "../google/test-fixture.js";
import { GoogleMcp } from "../google/mcp.js";
import { registerGoogleRoutes } from "../google/routes.js";
import type { Integration } from "./integration-cli.js";
import { InvocationRepository } from "./invocation-repository.js";
import { AppKeys } from "../personal-data/app-keys.js";
import { SourceRequests } from "../personal-data/source-requests.js";
import { generateKeyPairSync } from "node:crypto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { config, PROTO_VERSION } from "../config.js";
import { db, pool } from "../db/client.js";
import * as tables from "../db/schema.js";
import { auditEventTable, budMachineTable, budTable, machineTable, terminalSessionTable, threadTable } from "../db/schema.js";
import { decodeGrpcLegacyJsonEnvelope, encodeGrpcLegacyJsonEnvelope } from "../grpc/envelope-codec.js";
import { decodeBudEnvelopePayloadCase, decodeBudFrame, encodeBudFrame } from "../proto/wire.js";
import { checkAutomationPolicy } from "../personal-data/automation-policy.js";
import { Geoapify, DailyCredits } from "../personal-data/geoapify.js";
import { HealthQueries } from "../personal-data/health.js";
import { ContactQueries } from "../personal-data/contact-queries.js";
import { TerminalSessionStore } from "../runtime/terminal/session-store.js";
import { BrowserRepository } from "../browser/repository.js";
import { hydratedImageIds } from "../browser/image-references.js";
import { AgentTranscriptWriter } from "./transcript-writer.js";
import { grpcRead, websocketRead, workOnce } from "./data-cli-fixture.js";
import type { DataCommand } from "./data-cli.js";
import { supportsTerminalCli } from "./cli-version.js";
import { TerminalCli } from "./terminal-cli.js";
import { TerminalCliRuntime } from "./terminal-cli-runtime.js";
import type { ThreadOperation } from "./thread-cli.js";
import { providerRegistry } from "../llm/index.js";
import { registerCliInterrupt, TerminalCliStore, type CliInput } from "./terminal-cli-store.js";

const file = (path: string, content: string, executable = false) => ({
  path, executable, content_base64: Buffer.from(content).toString("base64"),
});

test("content operations reject unpinned continuations and ambiguous or oversized batches", () => {
  const one = file("BUD.md", "hello");
  const batch = { expected_context: "a".repeat(64), expected_parent: null, summary: "test", changes: [one] };
  for (const input of [{ ...batch, owner: "other" }, { ...batch, expected_parent: undefined },
    { ...batch, changes: [] }, { ...batch, changes: [one, one] },
    { ...batch, changes: [{ ...one, content_base64: null }] }, { ...batch, changes: [{ ...one, content_base64: "/w==" }] },
    { ...batch, changes: [{ ...one, mode: "777" }] }]) assert.equal(parseContent("content.publish", input), null);
  for (const args of [{ offset: 1 }, { path: "BUD.md", hold: true }, { bud_id: "other" }]) {
    assert.equal(parseContent("content.read", args), null);
  }
  const files = Array.from({ length: 4 }, (_, n) => file("skills/test/" + n, "x".repeat(256 * 1024)));
  assert.ok(parseContent("content.publish", { ...batch, changes: files }));
  assert.equal(parseContent("content.publish", { ...batch, changes: [...files, one] }), null);
});

const frame = (type: string) => ({
  type, id: ulid(), ts: Date.now(), proto: PROTO_VERSION, ext: {}, cli_version: 13,
  shell_generation: 'a'.repeat(64), execution_generation: randomUUID(),
  session_id: "sess_" + ulid(), binding_id: ulid(), request_id: ulid(),
});

test("both carriers require the entire CLI v13 command set", () => {
  const operations = ["context", "receipt", "web_view.open", "web_view.list", "web_view.close", "web_view.disable",
    "browser.exec", "browser.handoff", "source.request", "app.request", "contacts.search", "contacts.get", "contacts.history",
    "location.timeline", "location.recent", "location.visits", "location.context", "places.list", "places.nearby", "places.details", "places.save",
    "health.workouts", "health.sleep", "web.search", "web.read", "google.accounts", "google.calendars", "google.events", "google.event", "google.threads", "google.thread", "google.message", "google.drafts", "google.draft", "google.labels", "google.file", "google.create-draft", "google.star", "google.resume",
    "automation.list", "automation.get", "automation.history", "automation.create-draft", "automation.update-draft", "automation.pause", "automation.request-activation", "automation.request-existing-contacts",
    "thread.list-buds", "thread.start", "thread.send", "thread.wait", "thread.stop", "content.read", "content.publish"];
  assert.ok(supportsTerminalCli({ version: 13, operations }));
  assert.ok(!supportsTerminalCli({ version: 12, operations }));
  assert.ok(!supportsTerminalCli({ version: 13, operations: operations.slice(0, -1) }));
  assert.ok(!supportsTerminalCli({ version: 13 }));
});

test("both CLI control codecs preserve typed frames", () => {
  for (const type of ["cli_request", "cli_bound", "cli_cancel", "cli_result"]) {
    const payload = frame(type);
    const bytes = encodeBudFrame(payload);
    assert.equal(decodeBudEnvelopePayloadCase(bytes), type);
    assert.deepEqual(decodeBudFrame(bytes), payload);
    const grpc = encodeGrpcLegacyJsonEnvelope(payload);
    assert.equal(grpc.legacyJson, undefined);
    assert.deepEqual(decodeGrpcLegacyJsonEnvelope(grpc), payload);
  }
});

test("terminal CLI authorization and recovery", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(config.databaseUrl).hostname));
  const schema = "cli_" + randomUUID().replaceAll("-", "");
  pool.on("connect", client => { void client.query(`set search_path to "${schema}"`); });
  await pool.query(`create schema "${schema}"`);
  const workers = new Pool({ connectionString: config.databaseUrl, options: "-c search_path=" + schema });
  const worker = new TerminalCliStore(drizzle(workers, { schema: tables }));
  const packs = new Map<string, Uint8Array>();
  let onPut: (() => Promise<void>) | undefined;
  const repository = new BudRepository({
    async put(key, bytes) {
      packs.set(key, bytes);
      const hook = onPut;
      onPut = undefined;
      await hook?.();
    },
    async get(key) { return packs.get(key) ?? null; },
    async delete(key) { packs.delete(key); },
  }, new DatabaseBudContentPointer());
  const store = new TerminalCliStore(db, undefined, undefined, undefined, () => repository);
  let cli = new TerminalCli(store);
  const workerId = randomUUID();
  const errors: string[] = [];
  const runtime = new TerminalCliRuntime(workerId, () => errors.push("runtime failed"), worker);
  t.after(async () => {
    cli.close();
    await runtime.stop();
    await workers.end();
    try { await pool.query(`drop schema "${schema}" cascade`); }
    finally { await pool.end(); }
  });
  // Install the actual deployment SQL, including its lifecycle triggers.
  for (const name of ["agent_context_checkpoint", "google_connection", "web_retrieval_request", "web_retrieval_artifact", "google_agent_account", "google_agent_grant", "google_agent_task", "machine", "bud", "bud_machine", "thread", "terminal_session", "audit_event",
    "transport_session", "browser_session", "browser_resource", "browser_handoff", "agent_invocation_action", "llm_call", "llm_call_item", "agent_invocation", "thread_wait", "thread_wait_target", "thread_creation_receipt", "message", "automation", "automation_revision",
    "automation_delivery", "automation_bootstrap_member", "automation_bootstrap_proposal_member", "contact_source", "data_collection_epoch", "data_access_request", "data_app_key", "data_source_request",
    "proxied_site", "bud_commit_hold", "push_notification_outbox", "data_installation", "agent_question_request", "automation_proposal", "automation_bootstrap_proposal", "data_owner_state", "data_access_log", "data_installation_source_state", "contact", "contact_revision", "location_visit", "location_observation", "location_visit_name", "place", "place_presence_event", "data_event",
    "health_workout", "health_sleep_segment", "health_sample_deletion",
    "contact_scan", "data_source_setting", "bud_data_grant", "bud_data_machine", "agent_data_grant", "data_domain_event", "automation_bootstrap_group", "automation_bootstrap"]) {
    await pool.query(`create table "${name}" (like public."${name}" including all)`);
  }
  const migration = await readFile(new URL("../../drizzle/migrations/0091_terminal_cli.sql", import.meta.url), "utf8");
  await pool.query(migration.replaceAll('"public".', ""));
  await pool.query(await readFile(new URL("../../drizzle/migrations/0092_terminal_web_views.sql", import.meta.url), "utf8"));

  await pool.query(await readFile(new URL("../../drizzle/migrations/0093_terminal_browser_exec.sql", import.meta.url), "utf8"));
  await pool.query(await readFile(new URL("../../drizzle/migrations/0094_terminal_browser_handoff.sql", import.meta.url), "utf8"));
  await pool.query(`insert into terminal_cli_action
    (machine_id, request_id, session_id, binding_id, shell_generation, transport_id, thread_id, bud_id,
     generation, operation, fingerprint, state, deadline, settled_at, created_by_user_id)
    values ('before', 'old', 'session', 'binding', 'shell', 'transport', gen_random_uuid(), 'bud',
      gen_random_uuid(), 'context', 'hash', 'completed', now(), now(), 'owner')`);
  await pool.query(await readFile(new URL("../../drizzle/migrations/0097_cli_contacts.sql", import.meta.url), "utf8"));
  const upgrade = await readFile(new URL("../../drizzle/migrations/0098_cli_location_places.sql", import.meta.url), "utf8");
  for (const stmt of upgrade.split("--> statement-breakpoint")) if (stmt.trim().startsWith('ALTER TABLE "terminal_cli_action"')) await pool.query(stmt);
  await assert.rejects(store.verifySchema(), /terminal_cli_requires_migration_0099/);
  await pool.query(await readFile(new URL("../../drizzle/migrations/0099_cli_health.sql", import.meta.url), "utf8"));
  await assert.rejects(store.verifySchema(), /terminal_cli_requires_migration_0100/);
  const permissions = await readFile(new URL("../../drizzle/migrations/0100_app_installations.sql", import.meta.url), "utf8");
  for (const stmt of permissions.split("--> statement-breakpoint")) if (stmt.trim().startsWith('ALTER TABLE "terminal_cli_action"')) await pool.query(stmt);
  await assert.rejects(store.verifySchema(), /terminal_cli_requires_migration_0101/);
  const integrations = await readFile(new URL("../../drizzle/migrations/0101_cli_integrations.sql", import.meta.url), "utf8");
  for (const stmt of integrations.split("--> statement-breakpoint")) if (stmt.trim().startsWith('ALTER TABLE "terminal_cli_action"')) await pool.query(stmt);
  await assert.rejects(store.verifySchema(), /terminal_cli_requires_migration_0102/);
  await pool.query(await readFile(new URL("../../drizzle/migrations/0102_cli_automations.sql", import.meta.url), "utf8"));
  await assert.rejects(store.verifySchema(), /terminal_cli_requires_migration_0103/);
  await pool.query(await readFile(new URL("../../drizzle/migrations/0103_cli_delegation.sql", import.meta.url), "utf8"));
  await assert.rejects(store.verifySchema(), /terminal_cli_requires_migration_0104/);
  await pool.query(await readFile(new URL("../../drizzle/migrations/0104_cli_content.sql", import.meta.url), "utf8"));
  assert.deepEqual((await pool.query("select state, read_rows, read_bytes from terminal_cli_action where request_id='old'")).rows,
    [{ state: "completed", read_rows: null, read_bytes: null }]);
  await pool.query("alter table thread_wait disable trigger cli_wait_epoch");
  await assert.rejects(store.verifySchema(), /terminal_cli_requires_migration_0091/);
  await pool.query("alter table thread_wait enable trigger cli_wait_epoch");
  await store.verifySchema();

  const createdByUserId = "owner", machineId = "machine", tenantId = "tenant", transportId = "transport";
  await db.insert(machineTable).values({ machineId, createdByUserId, name: "Test", os: "test", arch: "test" });
  await db.insert(tables.transportSessionTable).values({ transportSessionId: transportId, transportKind: "websocket", machineId });
  const replies: Record<string, unknown>[] = [];
  const channel = { machineId, transportId, current: () => true,
    send: async (type: string, body: Record<string, unknown>) => { replies.push({ type, ...body }); } };
  const terminals = new TerminalSessionStore({ info() {} } as never);
  async function open(budId: string, handle = "t1", threadId: string = randomUUID()) {
    await db.insert(budTable).values({ budId, createdByUserId, name: budId, originMachineId: machineId }).onConflictDoNothing();
    await db.insert(budMachineTable).values({ budId, machineId, createdByUserId, isDefault: true }).onConflictDoNothing();
    await db.insert(threadTable).values({ threadId, budId, createdByUserId, tenantId }).onConflictDoNothing();
    const { session } = await terminals.openTerminal({ threadId, createdByUserId, mode: handle === "t1" ? "default" : "explicit" });
    assert.equal(session.handle, handle);
    const req = { ...frame("cli_request"), session_id: session.sessionId };
    const { session_id, binding_id, shell_generation } = req;
    await db.update(terminalSessionTable).set({ state: "active" }).where(eq(terminalSessionTable.sessionId, session_id));
    const ready = { session_id, state: "ready", info: { cli_binding_id: binding_id, cli_shell_generation: shell_generation } };
    await cli.status(channel, ready);
    const generation = () => {
      const ack = [...replies].reverse().find(row => row.type === "cli_bound" && row.session_id === session_id);
      assert.equal(ack?.binding_id, binding_id);
      return String(ack?.execution_generation);
    };
    const next = () => ({ ...req, request_id: ulid(), execution_generation: generation(), operation: "context", deadline_ms: Date.now() + 5000 });
    const input = async (): Promise<CliInput> => {
      const current = (await store.generations(transportId)).find(row => row.bindingId === binding_id);
      assert.ok(current);
      return { machineId, transportId, sessionId: session_id, bindingId: binding_id, shellGeneration: shell_generation,
        requestId: ulid(), generation: current.generation, operation: "context", targetRequestId: null, deadline: new Date(Date.now() + 5000) };
    };
    return { threadId, budId, ready, next, input, generation };
  }
  async function send(req: ReturnType<Awaited<ReturnType<typeof open>>["next"]>) {
    await cli.receive(channel, req);
    return [...replies].reverse().find(row => row.request_id === req.request_id);
  }
  async function exchangeData(shell: Awaited<ReturnType<typeof open>>, exchange: typeof grpcRead | typeof websocketRead, command: DataCommand | Integration | { operation: ManagementOperation | ThreadOperation | ContentCommand["operation"]; args: Record<string, unknown> }) {
    await cli.status(channel, shell.ready);
    const current = (await shell.input()).generation;
    for (let i = 0; i < 100 && shell.generation() !== current; i++) await sleep(10);
    assert.equal(shell.generation(), current);
    const request = { ...shell.next(), deadline_ms: Date.now() + 9000, ...command };
    return exchange(request, async raw => {
      await Promise.all([cli.receive(channel, raw), workOnce(schema, workerId)]);
      const response = replies.find(row => row.request_id === request.request_id);
      assert.ok(response);
      return { id: ulid(), ts: Date.now(), proto: PROTO_VERSION, ext: {}, ...response };
    });
  }
  const start = async ({ threadId, budId }: { threadId: string; budId: string }, origin: "human" | "automation" = "human") => {
    const id = ulid();
    await db.insert(tables.agentInvocationTable).values({ threadId, budId, origin, id, turnId: ulid(), createdByUserId, tenantId,
      workerId, status: "running", fence: 1, reservesThread: true, leaseExpiresAt: new Date(Date.now() + 60_000),
      inputMessageId: randomUUID(), idempotencyKey: id, model: "model", reasoningEffort: "low" });
    return (patch: Partial<typeof tables.agentInvocationTable.$inferInsert>) =>
      db.update(tables.agentInvocationTable).set(patch).where(eq(tables.agentInvocationTable.id, id)).returning();
  };
  async function queued(input: CliInput) {
    const action = await store.admit(input, () => true);
    assert.ok(typeof action !== "string");
    assert.equal(action.state, "queued");
    return action;
  }

  const contentInput = (source: CliInput, op: ContentCommand["operation"], args: unknown): CliInput => {
    const content = parseContent(op, args);
    assert.ok(content);
    return { ...source, operation: op, content };
  };
  const publish = (expected_context: string, expected_parent: string | null, text: string) => ({
    expected_context,
    expected_parent, summary: "Update instructions", changes: [file("BUD.md", text)],
  });
  const release = async (input: CliInput) => {
    const action = await queued(input);
    assert.ok(await worker.work(workerId));
    return action;
  };

  async function contextFor(source: CliInput) {
    const action = await release(contentInput({ ...source, requestId: ulid() }, "content.read", {}));
    const context = (await store.deliverContent(action, () => true)).result?.context_id;
    assert.equal(typeof context, "string");
    return String(context);
  }

  await t.test("content publication cannot follow a live terminal across a change of turn", async () => {
    const shell = await open("content-epoch");
    const end = await start(shell);
    const original = await contextFor(await shell.input());
    await end({ status: "succeeded", reservesThread: false, workerId: null, leaseExpiresAt: null });
    await start(shell);
    const next = await shell.input();
    const fresh = await contextFor(next);
    assert.notEqual(original, fresh);
    assert.equal(await store.admit(contentInput(next, "content.publish", publish(original, null, "late")), () => true), "denied");
    assert.equal(await repository.head(shell.budId), null);
    const accepted = await release(contentInput(next, "content.publish", publish(fresh, null, "reviewed")));
    assert.equal((await store.deliverContent(accepted, () => true)).code, "OK");
  });

  await t.test("content reads stay pinned across pages, isolated by Bud and audited without file text", async () => {
    const shell = await open("content");
    assert.equal(await store.admit(contentInput(await shell.input(), "content.read", {}), () => true), "denied");
    await start(shell);
    const read = async (args: Record<string, unknown>) => {
      const action = await release(contentInput(await shell.input(), "content.read", args));
      return store.deliverContent(action, () => true);
    };
    const empty = await read({});
    const context = String(empty.result?.context_id);
    assert.match(context, /^[a-f0-9]{64}$/);
    assert.deepEqual(empty.result, { scope: { thread_id: shell.threadId, machine_id: machineId, session_id: shell.ready.session_id, bud_id: shell.budId },
      context_id: context, can_publish: true, kind: "content", operation: "read", ok: true, commit: null, offset: 0,
      next_offset: null, files: [], mirror_state: "empty" });
    const skill = "---\nname: example\ndescription: Example\n---\nRun the example.";
    const secret = "synthetic private instructions";
    const files = [file("BUD.md", secret), file("skills/example/SKILL.md", skill),
      ...Array.from({ length: 128 }, (_, i) => file("skills/example/file-" + i, "echo example", true))];
    const created = await exchangeData(shell, websocketRead, { operation: "content.publish",
      args: { expected_context: context, summary: "New skill", expected_parent: null, changes: files } });
    assert.equal(created.code, "OK");
    const head = await repository.head(shell.budId);
    assert.ok(head);
    assert.deepEqual(created.result, { ok: true, kind: "content", operation: "publish", commit: head, parent: null, change_count: 130 });
    const [event] = (await pool.query("select event_data from audit_event where event_data->>'request_id'=$1", [created.request_id])).rows;
    assert.equal(event.event_data.commit, head);
    assert.equal(event.event_data.change_count, 130);
    assert.equal(JSON.stringify(event).includes(secret), false);
    const [info] = await repository.log(shell.budId, { limit: 1 });
    assert.deepEqual(info.attribution, { actor: "agent", threadId: shell.threadId,
      invocationId: event.event_data.invocation_id, callId: created.request_id });
    const listing = await exchangeData(shell, grpcRead, { operation: "content.read", args: { hold: true } });
    const page = listing.result as { commit: string; next_offset: number; files: { executable: boolean }[] };
    assert.equal(page.commit, head);
    assert.equal(page.next_offset, 128);
    assert.ok(page.files.at(-1)?.executable);
    const [hold] = await db.select().from(tables.budCommitHoldTable).where(eq(tables.budCommitHoldTable.threadId, shell.threadId));
    assert.equal(hold.commit, head);
    assert.equal(hold.createdByUserId, createdByUserId);
    await pool.query("update machine set capabilities=$1 where machine_id=$2",
      [{ bud_mirror: { version: 1, base_dir: "/fixture" } }, machineId]);
    await pool.query("update bud_machine set mirror=$1 where bud_id=$2",
      [{ transport: transportId, state: "ready", held: [head], current: head }, shell.budId]);
    const change = await release(contentInput(await shell.input(), "content.publish", { ...publish(context, head, "updated"),
      changes: [file("BUD.md", "updated"), { path: "skills/example/file-9", content_base64: null },
        file("skills/example/file-0", "echo example")] }));
    assert.equal((await store.deliverContent(change, () => true)).result?.change_count, 3);
    assert.equal((await store.deliverContent(change, () => true)).code, "DENIED");
    assert.equal(await store.outcome(change), "completed");
    const next = await read({ commit: head, offset: page.next_offset });
    assert.equal((next.result?.files as unknown[]).length, 2);
    assert.equal(next.result?.next_offset, null);
    const historical = await read({ path: "BUD.md", commit: head });
    assert.equal(historical.result?.content_base64, file("BUD.md", secret).content_base64);
    assert.equal(historical.result?.root, "/fixture/buds/content/commits/" + head);
    const latest = await read({ path: "BUD.md" });
    assert.equal(latest.code, "OK");
    assert.equal(latest.result?.content_base64, file("BUD.md", "updated").content_base64);
    assert.equal(latest.result?.mirror_state, "syncing");
    assert.equal(latest.result?.root, undefined);
    await pool.query("update machine set capabilities='{}' where machine_id=$1", [machineId]);
    const other = await open("other-content");
    await start(other);
    const cross = await release(contentInput(await other.input(), "content.read", { commit: head }));
    assert.equal((await store.deliverContent(cross, () => true)).code, "unknown_revision");
    const denied = await release(contentInput(await other.input(), "content.read", {}));
    await db.update(budTable).set({ createdByUserId: "other-owner" }).where(eq(budTable.budId, other.budId));
    assert.equal((await store.deliverContent(denied, () => true)).code, "DENIED");
  });

  await t.test("competing machines, owner edits, rollback and stale publication", async () => {
    const first = await open("competing");
    const second = await open(first.budId);
    await start(first);
    const update = await start(second);
    await update({ origin: "agent" });
    const remote = { machineId: "other-machine", transportId: "other-transport" };
    await db.insert(machineTable).values({ machineId: remote.machineId, createdByUserId, name: "Other", os: "test", arch: "test" });
    await db.insert(tables.transportSessionTable).values({ machineId: remote.machineId, transportSessionId: remote.transportId, transportKind: "h2_grpc" });
    await db.insert(budMachineTable).values({ machineId: remote.machineId, budId: first.budId, createdByUserId, isDefault: false });
    const source = { ...await second.input(), ...remote, bindingId: ulid() };
    await db.update(terminalSessionTable).set({ machineId: remote.machineId }).where(eq(terminalSessionTable.sessionId, source.sessionId));
    assert.ok(await store.bind(source));
    const context = await contextFor(await first.input());
    const remoteContext = await contextFor(source);
    assert.equal(await store.admit(contentInput(source, "content.publish", publish(context, null, "wrong machine")), () => true), "denied");
    const firstInput = contentInput(await first.input(), "content.publish", publish(context, null, "one"));
    const left = await release(firstInput);
    const right = await release(contentInput(source, "content.publish", publish(remoteContext, null, "two")));
    const results = await Promise.all([left, right].map(action => store.deliverContent(action, () => true)));
    assert.deepEqual(results.map(r => r.code).sort(), ["OK", "stale_parent"]);
    const head = await repository.head(first.budId);
    assert.ok(head);
    assert.equal(results.find(r => r.code === "stale_parent")?.head, head);
    assert.equal(await store.admit(firstInput, () => true), "denied");
    assert.equal(await store.admit(contentInput(firstInput, "content.publish", publish(context, head, "other")), () => true), "denied");
    const edit = async (parent = head) => release(contentInput(await first.input(), "content.publish", publish(context, parent, "agent")));
    const invalid = await release(contentInput(await first.input(), "content.publish", {
      ...publish(context, head, "bad"), changes: [file("BUD.md", "bad"), file("skills/bad/run", "run")] }));
    assert.equal((await store.deliverContent(invalid, () => true)).code, "invalid_skill");
    const failed = await edit();
    await pool.query("alter table audit_event add constraint reject_content check (event_type <> 'terminal_cli.content.publish') not valid");
    try { await assert.rejects(store.deliverContent(failed, () => true), /audit_event/); }
    finally { await pool.query("alter table audit_event drop constraint reject_content"); }
    assert.equal(await repository.head(first.budId), head);
    assert.equal(await store.outcome(failed), "ready");
    await store.cancel(failed);

    const changes = new BudContentChanges(() => repository);
    const owner = { budId: first.budId, owner: createdByUserId, attribution: { actor: "user" as const, userId: createdByUserId } };
    const losing = await edit();
    onPut = async () => {
      await changes.change({ ...owner, expectedParent: head, summary: "Owner", changes: [{ path: "BUD.md", content: "owner" }] });
    };
    assert.equal((await store.deliverContent(losing, () => true)).code, "stale_parent");
    const ownerHead = await repository.head(first.budId);
    assert.ok(ownerHead);
    const restoreRace = await edit(ownerHead);
    onPut = async () => { await changes.restore({ ...owner, expectedParent: ownerHead, to: head }); };
    assert.equal((await store.deliverContent(restoreRace, () => true)).code, "stale_parent");
    assert.equal((await repository.log(first.budId, { limit: 20 })).length, 3);
    await db.delete(tables.transportSessionTable).where(eq(tables.transportSessionTable.transportSessionId, remote.transportId));
  });

  await t.test("pack storage takes no authority locks and cannot outlive its turn or grant", async () => {
    for (const reason of ["cancel", "fence", "grant", "deadline", "disconnect"]) {
      const shell = await open("race-" + reason);
      const update = await start(shell);
      const action = await release(contentInput(await shell.input(), "content.publish", publish(await contextFor(await shell.input()), null, reason)));
      let connected = true;
      onPut = async () => {
        if (reason === "cancel") await update({ cancelRequestedAt: new Date() });
        if (reason === "fence") await update({ fence: 2 });
        if (reason === "disconnect") connected = false;
        if (reason === "deadline") await pool.query("update terminal_cli_action set deadline=now() where request_id=$1", [action.requestId]);
        if (reason === "grant") {
          await db.delete(budMachineTable).where(eq(budMachineTable.budId, shell.budId));
          await db.insert(budMachineTable).values({ machineId, budId: shell.budId, createdByUserId, isDefault: true });
          assert.ok(await store.bind(action));
        }
      };
      assert.equal((await store.deliverContent(action, () => connected)).code, "DENIED", reason);
      assert.equal(await repository.head(shell.budId), null);
      assert.equal(await store.outcome(action), "denied");
    }
  });

  await t.test("web research is invocation bound across carriers and suppresses canceled responses", async t => {
    const shell = await open("research");
    const search = { operation: "web.search", args: { query: "synthetic search", limit: 1 } } as const;
    assert.equal(await store.admit({ ...await shell.input(), operation: search.operation, integration: search }, () => true), "denied");
    const update = await start(shell);
    const before = { ...process.env };
    t.after(() => { process.env = before; });
    process.env.FIRECRAWL_API_KEY = "fixture";
    process.env.WEB_RETRIEVAL_ENABLED = "1";
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      assert.ok(url.startsWith("https://api.firecrawl.dev/v2/"));
      calls++;
      if (calls === 3) await update({ cancelRequestedAt: new Date() });
      return Response.json({ success: true, data: url.endsWith("search")
        ? { web: [{ title: "Transit", url: "https://example.org/schedule", description: "snippet" }] }
        : { markdown: "A🙂B", metadata: { url: "https://example.org/new" } } });
    });
    const hits = await exchangeData(shell, websocketRead, search);
    assert.equal(hits.code, "OK");
    const ref = (hits.result as { results: { reference_id: string }[] }).results[0].reference_id;
    const page = (await exchangeData(shell, grpcRead, { operation: "web.read",
      args: { url_or_reference: ref, start: 0, length: 2 } })).result as Record<string, string>;
    assert.equal(page.text, "A🙂");
    assert.equal(page.url, "https://example.org/new");
    const tail = await exchangeData(shell, websocketRead, { operation: "web.read",
      args: { url_or_reference: page.reference_id, start: 2, length: 10 } });
    assert.equal((tail.result as { text: string }).text, "B");
    process.env.WEB_RETRIEVAL_ENABLED = "0";
    assert.equal((await exchangeData(shell, grpcRead, search)).code, "web_unavailable");
    assert.equal(calls, 2);
    process.env.WEB_RETRIEVAL_ENABLED = "1";
    const job = await queued({ ...await shell.input(), operation: search.operation, integration: search });
    await worker.work(workerId);
    const result = await store.deliverIntegration(job, new AbortController().signal, () => true);
    assert.equal(result.code, "DENIED");
    assert.equal(result.result, undefined);
    assert.equal((await pool.query("select count(*)::int n from web_retrieval_artifact")).rows[0].n, 2);
    assert.doesNotMatch(JSON.stringify((await pool.query("select * from terminal_cli_action where bud_id='research'")).rows), /synthetic search|snippet/);
  });

  await t.test("MCP requires live consent and one-use approvals, including after elicitation", async t => {
    const f = googleFixture();
    const accounts = new AgentAccounts(db, new GoogleOAuth(f.config, f.fetcher), () => Buffer.alloc(32, 1));
    const owner = createdByUserId;
    const session = "cookie";
    const shell = await open("workspace");
    const update = await start(shell);
    async function link(subject: string, id?: string) {
      const url = await accounts.begin(owner, session, "gmail", true, id);
      f.authorize(url, subject);
      const state = new URL(url).searchParams.get("state")!;
      await assert.rejects(accounts.finish(owner, "foreign", state, subject));
      const accountId = await accounts.finish(owner, session, state, subject);
      await assert.rejects(accounts.finish(owner, session, state, subject));
      return accountId;
    }
    const id = await link("alice");
    const second = await link("second");
    await assert.rejects(link("wrong", id));
    let calls = 0;
    let onCall: (params: Record<string, unknown>) => Promise<unknown> = async () => { throw new Error("fixture"); };
    const google = new GoogleTasks(accounts, new GoogleMcp(async (url, init) => {
      calls++;
      assert.equal(url, "https://gmailmcp.googleapis.com/mcp/v1");
      assert.equal(new Headers(init?.headers).get("Authorization"), "Bearer alice");
      const body = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id: body.id, result: await onCall(body.params) });
    }));
    const server = Fastify();
    t.after(() => server.close());
    await registerGoogleRoutes(server, undefined, async request => ({
      userId: String(request.headers["x-viewer"] ?? owner), authType: "cookie", email: null, sessionId: session,
    }), undefined, undefined, google);
    const route = "/api/google/agent";
    const post = (payload: Record<string, unknown>, actor = owner, origin = config.betterAuthTrustedOrigins[0]) =>
      server.inject({ url: route, method: "POST", headers: { origin, "x-viewer": actor }, payload });
    const inventory = async () => (await server.inject({ url: route })).json();
    const info = await inventory();
    const grant = { action: "grant", service: "gmail", write: true, id, bud_id: shell.budId,
      epoch: info.connections.find((c: { id: string }) => c.id === id).epoch,
      grants: [info.choices.find((c: { bud_id: string }) => c.bud_id === shell.budId).id] };
    assert.equal((await post(grant, owner, "https://wrong.invalid")).statusCode, 403);
    assert.equal((await post(grant, "foreign")).statusCode, 404);
    assert.equal((await post(grant)).statusCode, 200);
    const previous = cli;
    const staged = new TerminalCliStore(db, undefined, undefined, google);
    cli = new TerminalCli(staged);
    t.after(() => { cli.close(); cli = previous; });
    const list = { operation: "google.accounts", args: { service: "gmail" } } as const;
    const visible = await exchangeData(shell, grpcRead, list);
    assert.deepEqual((visible.result as { accounts: unknown[] }).accounts, [{ id, email: "alice@example.com", write: true }]);
    assert.doesNotMatch(JSON.stringify(visible), /second/);
    const propose = { operation: "google.create-draft", args: { account: id, subject: "private title",
      to: ["friend@example.com"], body: "private draft" } } as const;
    const first = await exchangeData(shell, websocketRead, { ...propose, args: { ...propose.args, to: [...propose.args.to] } });
    assert.equal(first.code, "PENDING");
    assert.doesNotMatch(JSON.stringify(first), /private|example.com/);
    assert.equal(calls, 0);
    const execute = async (command: Integration) => {
      const admit = async () => staged.admit({ ...await shell.input(), operation: command.operation, integration: command }, () => true);
      let job = await admit();
      if (job === "busy") { await sleep(1050); job = await admit(); }
      assert.ok(typeof job !== "string");
      await worker.work(workerId);
      return staged.deliverIntegration(job, new AbortController().signal, () => true);
    };
    const resume = (request_id: string) => execute({ operation: "google.resume", args: { request_id } });
    const review = async (choice = "allow") => {
      const [r] = (await inventory()).reviews;
      assert.ok(r);
      const body = { action: "decide", id: r.id, revision: r.revision, choice };
      assert.equal((await post(body, "foreign")).statusCode, 404);
      assert.equal((await post(body)).statusCode, 200);
      assert.equal((await post(body)).statusCode, 404);
      return r.id;
    };
    assert.equal((await resume(String(first.request_id))).code, "google_denied");
    assert.equal((await googleRetentionInventory(db, owner)).retained_proposals, 1);
    assert.equal((await googleRetentionInventory(db, "foreign")).retained_proposals, 0);
    assert.doesNotMatch(JSON.stringify((await pool.query("select * from google_agent_task")).rows), /private draft/);
    const task = await review();
    const draft = { to: ["friend@example.com"], body: "private draft", subject: "private title", includeSignature: false };
    onCall = async params => {
      assert.equal(params.name, "create_draft");
      assert.deepEqual(params.arguments, draft);
      return { resultType: "input_required", requestState: "opaque", inputRequests: { approval_choice: {
        method: "elicitation/create", params: { mode: "form", message: "Review draft",
          requestedSchema: { type: "object", required: ["approval_choice"], properties: { approval_choice: {
            type: "string", title: "Allow?", enum: ["ALLOW_ONCE","DENY_ONCE"], enumNames: ["Allow once","Decline"] } } } } } } };
    };
    const concurrent = await Promise.all([resume(task), resume(task)]);
    assert.deepEqual(concurrent.map(r => r.code).sort(), ["PENDING","google_denied"]);
    assert.equal(calls, 1);
    assert.doesNotMatch(JSON.stringify(await inventory()), /opaque|refresh-alice/);
    await review("ALLOW_ONCE");
    onCall = async params => {
      assert.equal(params.requestState, "opaque");
      assert.deepEqual(params.arguments, draft);
      assert.deepEqual(params.inputResponses, { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
      return { resultType: "complete", structuredContent: { id: "draft", raw: "private" } };
    };
    const complete = await resume(task);
    assert.deepEqual(complete.result?.data, { id: "draft" });
    assert.equal((await resume(task)).code, "google_denied");
    assert.equal(calls, 2);
    await execute({ operation: "google.star", args: { message_id: "msg", starred: true } });
    onCall = async params => ({ resultType: "complete", structuredContent: params.name === "get_message"
      ? { id: "msg", labelIds: calls === 3 ? [] : ["STARRED"] } : { messageId: "msg" } });
    assert.equal((await resume(await review())).code, "OK");
    assert.equal(calls, 5);
    await execute({ operation: "google.star", args: { message_id: "msg", starred: true } });
    assert.equal((await resume(await review())).code, "OK");
    assert.equal(calls, 6);
    await execute({ ...propose, args: { ...propose.args, to: draft.to } });
    onCall = async () => { throw new Error("lost reply"); };
    const lost = await review();
    assert.equal((await resume(lost)).code, "UNKNOWN");
    assert.equal((await resume(lost)).code, "google_denied");
    assert.equal((await pool.query("select state from terminal_cli_action where request_id=$1", [lost])).rows[0].state, "unknown");
    const search = { operation: "google.threads", args: { query: "in:inbox", limit: 1 } } as const;
    await execute(search);
    const page = await review();
    onCall = async () => ({ resultType: "complete", structuredContent: { threads: [{ id: "t" }], nextPageToken: "secret-page" } });
    assert.equal((await resume(page)).result?.next_request_id, page);
    onCall = async params => {
      assert.deepEqual(params.arguments, { query: "in:inbox", view: "THREAD_VIEW_SUMMARY", pageSize: 1, pageToken: "secret-page" });
      await post({ ...grant, grants: [] });
      return { resultType: "complete", structuredContent: { threads: [{ id: "private" }] } };
    };
    assert.equal((await resume(page)).result, undefined);
    assert.equal((await execute(search)).code, "google_denied");
    assert.equal((await post(grant)).statusCode, 200);
    await execute(search);
    await update({ cancelRequestedAt: new Date() });
    await google.cleanup();
    assert.equal((await pool.query("select count(*)::int n from google_agent_task where proposal is not null")).rows[0].n, 0);
    await accounts.disconnect(owner, id);
    const receipts = await pool.query("select request_id,state from terminal_cli_action where request_id in ($1,$2)", [task,lost]);
    assert.deepEqual(Object.fromEntries(receipts.rows.map(r => [r.request_id, r.state])), { [task]: "completed", [lost]: "unknown" });
    assert.deepEqual((await inventory()).connections.map((c: { id: string }) => c.id), [second]);
  });

  await t.test("personal data requires the active turn and a reviewed grant for this terminal", async () => {
    const shell = await open("data");
    const sibling = await open("data", "t2", shell.threadId);
    const input = async (contacts: DataCommand, terminal = shell): Promise<CliInput> =>
      ({ ...await terminal.input(), operation: contacts.operation, personalData: contacts });
    const search = (args = {}): DataCommand => ({ operation: "contacts.search", args });
    const read = async () => store.admit(await input(search()), () => true);
    assert.equal(await read(), "denied");
    const update = await start(shell);
    const [link] = await db.select().from(budMachineTable).where(eq(budMachineTable.budId, shell.budId));
    const key = { createdByUserId, budId: shell.budId, source: "contacts" };
    await db.insert(tables.dataSourceSettingTable).values({ createdByUserId, source: "contacts", enabled: true, changedBy: "web" });
    await db.insert(tables.agentDataGrantTable).values({ createdByUserId, updatedByUserId: createdByUserId,
      contactFields: ["names"], scopes: ["contacts.read"] });
    await db.insert(tables.budDataGrantTable).values({ ...key, version: 0, allowed: true });
    assert.equal(await read(), "data_permission_required");
    await db.update(tables.budDataGrantTable).set({ version: 1 });
    assert.equal(await read(), "data_permission_required");
    await db.insert(tables.budDataMachineTable).values({ ...key, machineId, grantId: link.grantId });

    const [first, second, hidden, huge, old] = Array.from({ length: 5 }, () => ulid()).sort();
    const at = new Date(), revision = ulid(), scan = ulid();
    const name = "Private Fixture " + '京都"'.repeat(18000);
    await db.insert(tables.contactTable).values([first, second, hidden, huge, old].map(id => ({
      id, sourceId: "source", sourceContactId: id, generation: 1, visible: id !== hidden,
      firstObservedAt: at, observedAt: id === old ? new Date(0) : at, createdByUserId,
      fields: { given_name: id === huge ? "x".repeat(300000) : id === hidden ? "Hidden" : name, organization: "Withheld" },
    })));
    await db.insert(tables.contactScanTable).values({ id: scan, sourceId: "source", scanId: "scan", generation: 1, createdByUserId });
    await db.insert(tables.contactRevisionTable).values({ id: revision, contactId: first, scanId: scan,
      fields: { given_name: "Original", organization: "Withheld" }, visible: true, observedAt: at, createdByUserId });
    const prepare = async (command: DataCommand, terminal = shell) => {
      const job = await queued(await input(command, terminal));
      assert.ok(await worker.work(workerId));
      assert.equal(await store.outcome(job), "ready");
      return job;
    };
    const deliver = async (command: DataCommand) => store.deliverRead(await prepare(command), () => true);
    const job = await prepare(search({ search: "Private Fixture" }));
    assert.equal((await worker.deliverRead(job, () => true)).code, "DENIED");
    const page = await store.deliverRead(job, () => true);
    assert.equal(page.code, "OK");
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 256 * 1024);
    assert.doesNotMatch(JSON.stringify(page), /Withheld/);
    assert.equal((await store.deliverRead(job, () => true)).code, "DENIED");
    assert.equal(await store.deliver(job), null);
    const data = page.result?.data as { items: { id: string }[]; next_cursor: string };
    assert.deepEqual(data.items.map(r => r.id), [first]);
    assert.ok(data.next_cursor);
    const more = search({ search: "Private Fixture", cursor: data.next_cursor });
    const next = await deliver(more);
    assert.deepEqual((next.result?.data as typeof data).items.map(r => r.id), [second]);
    assert.equal((await deliver(search({ cursor: data.next_cursor }))).code, "invalid_cursor");
    assert.deepEqual(((await deliver(search({ search: "Withheld" }))).result?.data as typeof data).items, []);
    assert.deepEqual(((await deliver(search({ visibility: "hidden" }))).result?.data as typeof data).items.map(r => r.id), [hidden]);
    const get = (contact_id: string, revision_id?: string): DataCommand => ({ operation: "contacts.get", args: { contact_id, revision_id } });
    assert.equal((await deliver(get(huge))).code, "projection_too_large");
    assert.equal((await deliver(get(old))).code, "not_found");
    assert.equal((await deliver(get(second, revision))).code, "not_found");
    assert.deepEqual(((await deliver(get(first, revision))).result?.data as { fields: unknown }).fields, { given_name: "Original" });
    const history = await deliver({ operation: "contacts.history", args: { contact_id: first } });
    assert.deepEqual((history.result?.data as typeof data).items.map(r => r.id), [revision]);
    const lookup = await queued({ ...await sibling.input(), operation: "receipt", targetRequestId: job.requestId });
    await worker.work(workerId);
    assert.deepEqual((await store.deliver(lookup))?.result, { request_id: job.requestId, operation: "contacts.search", state: "completed" });

    const pending = await prepare(get(hidden), sibling);
    await db.update(tables.budDataGrantTable).set({ version: 2, allowed: false });
    assert.deepEqual(await store.deliverRead(pending, () => true), { code: "data_permission_required" });
    await db.update(tables.budDataGrantTable).set({ version: 3, allowed: true });
    assert.equal((await deliver(more)).code, "invalid_cursor");
    const broken = await prepare(get(hidden), sibling);
    await pool.query("alter table data_access_log add constraint fail_log check (false) not valid");
    await assert.rejects(store.deliverRead(broken, () => true), /insert into "data_access_log"/i);
    await pool.query("alter table data_access_log drop constraint fail_log");
    await store.cancel(broken);
    const logs = await db.select().from(tables.dataAccessLogTable);
    assert.ok(logs.some(l => l.requestId === job.requestId && l.channel === "cli" && l.recordCount === 1 &&
      l.machineId === machineId && l.invocationId === job.invocationId && l.terminalSessionId === job.sessionId));
    assert.doesNotMatch(JSON.stringify([logs, (await pool.query("select * from terminal_cli_action")).rows]), /Private Fixture|Withheld|Original/);

    // Set the previous aggregate to just under each cap. Race two different terminals.
    await sleep(1050);
    for (const [rows, bytes, contact] of [[999, 100, hidden], [1, 1900000, first]] as const) {
      await pool.query("update terminal_cli_action set read_rows=0, read_bytes=1 where read_rows is not null");
      await pool.query("update terminal_cli_action set read_rows=$1, read_bytes=$2 where request_id=$3", [rows, bytes, job.requestId]);
      const jobs = [await prepare(get(contact)), await prepare(get(contact), sibling)];
      const results = await Promise.all(jobs.map(item => store.deliverRead(item, () => true)));
      assert.deepEqual(results.map(r => r.code).sort(), ["OK", "read_budget_exceeded"]);
    }
    await pool.query("update terminal_cli_action set read_rows=0, read_bytes=1 where read_rows is not null");
    const foreign = ulid();
    await db.insert(tables.contactTable).values({ id: foreign, sourceId: "other", sourceContactId: foreign, generation: 1,
      visible: true, firstObservedAt: at, observedAt: at, createdByUserId: "another", fields: { given_name: "OtherOwner" } });
    assert.equal((await deliver(get(foreign))).code, "not_found");
    assert.deepEqual(((await deliver(search({ search: "OtherOwner" }))).result?.data as typeof data).items, []);
    const delayed = await prepare(get(hidden));
    await update({ fence: 2 });
    assert.equal((await store.deliverRead(delayed, () => true)).code, "DENIED");
    const stopped = await prepare(get(hidden));
    await store.cancel(stopped);
    assert.equal((await store.deliverRead(stopped, () => true)).code, "DENIED");

    for (const [kind, exchange] of [["h2_grpc", grpcRead], ["websocket", websocketRead]] as const) {
      await db.update(tables.transportSessionTable).set({ transportKind: kind });
      const run = (command: DataCommand) => exchangeData(shell, exchange, command);
      const reply = await run(search({ visibility: "hidden" }));
      assert.equal(reply.code, "OK");
      assert.deepEqual((reply.result as { data: typeof data }).data.items.map(row => row.id), [hidden]);
      assert.doesNotMatch(JSON.stringify(reply), /Withheld/);

      // Revoke after the database has already returned the actual record.
      const original = ContactQueries.prototype.get;
      const revoked = t.mock.method(ContactQueries.prototype, "get", async function(this: ContactQueries, ...args: Parameters<typeof original>) {
        const record = await original.apply(this, args);
        await pool.query("update bud_data_grant set version=version+1, allowed=false");
        return record;
      });
      try {
        const denied = await run(get(hidden));
        assert.equal(denied.code, "data_permission_required");
        assert.equal(denied.result, undefined);
      } finally { revoked.mock.restore(); }
      await pool.query("update bud_data_grant set version=version+1, allowed=true");
    }

    await update({ status: "succeeded", reservesThread: false, workerId: null, leaseExpiresAt: null });
    assert.equal(await read(), "denied");
    const later = await start(shell);
    assert.equal((await deliver(get(hidden))).code, "OK");
    await later({ status: "waiting_for_user", reservesThread: false, workerId: null, leaseExpiresAt: null });
    assert.equal(await read(), "denied");
    await later({ status: "canceled" });
    await db.delete(tables.agentDataGrantTable);
  });

  await t.test("location checks both sources, guards each disclosure and settles a save once", async () => {
    const shell = await open("geo");
    const update = await start(shell);
    const [link] = await db.select().from(budMachineTable).where(eq(budMachineTable.budId, shell.budId));
    await db.insert(tables.dataSourceSettingTable).values({ createdByUserId, source: "location", enabled: true, changedBy: "web" });
    await db.insert(tables.agentDataGrantTable).values({ createdByUserId, updatedByUserId: createdByUserId,
      contactFields: ["names"], scopes: ["contacts.read", "location.read"], version: 1 });
    for (const source of ["contacts", "location"]) {
      const key = { createdByUserId, budId: shell.budId, source };
      await db.insert(tables.budDataGrantTable).values({ ...key, version: 1, allowed: true });
      await db.insert(tables.budDataMachineTable).values({ ...key, machineId, grantId: link.grantId });
    }
    const grant = (source: string, allowed: boolean, save = false) => pool.query(
      "update bud_data_grant set allowed=$1, can_save_places=$2, version=version+1 where source=$3 and bud_id=$4",
      [allowed, save, source, shell.budId]);
    const at = new Date(Date.now() - 100000), contact = ulid();
    const position = { latitude: 37.7812345, longitude: -122.401, horizontalAccuracyM: 10, receivedAt: at };
    await db.insert(tables.contactTable).values({ id: contact, sourceId: "s", sourceContactId: contact, visible: true,
      generation: 1, firstObservedAt: at, observedAt: at, fields: { given_name: "Geo" }, createdByUserId });
    const [visit, next, foreign, ancient] = [ulid(), ulid(), ulid(), ulid()];
    await db.insert(tables.locationVisitTable).values([visit, next, foreign, ancient].map(id => ({
      ...position, id, visitKey: id, arrivalAt: id === ancient ? new Date(0) : at, startedAt: id === ancient ? new Date(0) : at,
      createdByUserId: id === foreign ? "other" : createdByUserId, firstEventId: id, lastEventId: id })));
    await db.insert(tables.locationObservationTable).values([visit, next].map(id => ({
      ...position, id, rawEventId: id, epochId: ulid(), occurredAt: at, kind: "point", createdByUserId })));
    const input = async (personalData: DataCommand): Promise<CliInput> =>
      ({ ...await shell.input(), operation: personalData.operation, personalData });
    const prepare = async (command: DataCommand, gateway = store) => {
      const job = await gateway.admit(await input(command), () => true);
      assert.ok(typeof job !== "string", String(job));
      assert.ok(await worker.work(workerId));
      return job;
    };
    const run = async (command: DataCommand, gateway = store) => gateway.deliverRead(await prepare(command, gateway), () => true);
    const window = { from: new Date(Date.now() - 3600000).toISOString(), to: new Date().toISOString() };
    const logs = async (request: string) => (await pool.query("select * from data_access_log where request_id=$1", [request])).rows;
    const context: DataCommand = { operation: "location.context", args: { ...window, contact_id: contact } };
    const combined = await prepare(context);
    const result = await store.deliverRead(combined, () => true);
    assert.equal(result.code, "OK");
    assert.match(JSON.stringify(result), /37\.7812345/);
    assert.deepEqual((await logs(combined.requestId)).map(e => e.source).sort(), ["contacts", "location"]);
    await db.update(tables.contactTable).set({ visible: false }).where(eq(tables.contactTable.id, contact));
    assert.equal((await run(context)).code, "not_found");
    await db.update(tables.contactTable).set({ visible: true, firstObservedAt: new Date(0) }).where(eq(tables.contactTable.id, contact));
    assert.equal((await run(context)).code, "not_found");
    await db.update(tables.contactTable).set({ firstObservedAt: at }).where(eq(tables.contactTable.id, contact));
    for (const source of ["contacts", "location"]) {
      const pending = await prepare(context);
      await grant(source, false);
      assert.equal((await store.deliverRead(pending, () => true)).code, "data_permission_required");
      await grant(source, true);
    }
    for (const operation of ["location.timeline", "location.visits"] as const) {
      const args = { ...window, limit: 1 };
      const page = await run({ operation, args });
      assert.equal(page.code, "OK");
      const first = page.result!.data as { items: { id: string }[]; next_cursor: string };
      assert.ok(first.next_cursor);
      const more = { operation, args: { ...args, cursor: first.next_cursor } };
      const second = (await run(more)).result!.data as typeof first;
      assert.deepEqual([first.items[0].id, second.items[0].id].sort(), [visit, next].sort());
      assert.equal(second.next_cursor, null);
      await grant("location", true);
      assert.equal((await run(more)).code, "invalid_cursor");
    }
    assert.equal((await run({ operation: "location.recent", args: {} })).code, "OK");
    const save = (visit_id: string): DataCommand => ({ operation: "places.save", args: { name: "Private venue", visit_id } });
    assert.equal(await store.admit(await input(save(visit)), () => true), "place_save_required");
    await sleep(1050);
    await grant("location", true, true);
    for (const id of [foreign, ancient]) assert.equal((await run(save(id))).code, "visit_not_found");
    const denied = await prepare(save(visit));
    await grant("location", true);
    assert.notEqual((await store.deliverRead(denied, () => true)).code, "OK");
    await grant("location", true, true);
    const broken = await prepare(save(visit));
    await pool.query("alter table data_access_log add constraint fail_save check(false) not valid");
    try { await assert.rejects(store.deliverRead(broken, () => true), /insert into "data_access_log"/i); }
    finally { await pool.query("alter table data_access_log drop constraint fail_save"); }
    await store.cancel(broken);
    const job = await prepare(save(visit));
    assert.equal((await store.deliverRead(job, () => true)).code, "OK");
    assert.equal((await store.deliverRead(job, () => true)).code, "DENIED");
    const receipt = await queued({ ...await shell.input(), operation: "receipt", targetRequestId: job.requestId });
    await worker.work(workerId);
    assert.deepEqual((await store.deliver(receipt))?.result, { request_id: job.requestId, operation: "places.save", state: "completed" });
    const saved = await db.select().from(tables.placeTable);
    assert.deepEqual(saved.map(p => [p.createdBy, p.createdByUserId, p.latitude]), [["agent", createdByUserId, position.latitude]]);
    assert.match(JSON.stringify(await run({ operation: "places.list", args: {} })), /Private venue/);
    assert.doesNotMatch(JSON.stringify(await logs(job.requestId)), /Private venue|37\.7812345/);

    await sleep(1050);
    for (const [kind, exchange] of [["h2_grpc", grpcRead], ["websocket", websocketRead]] as const) {
      await db.update(tables.transportSessionTable).set({ transportKind: kind });
      const reply = await exchangeData(shell, exchange, context);
      assert.equal(reply.code, "OK");
      assert.match(JSON.stringify(reply.result), /37\.7812345/);
    }
    const nearby: DataCommand = { operation: "places.nearby", args: { visit_id: visit, categories: ["catering.cafe"] } };
    const gateway = (provider: Geoapify) => new TerminalCliStore(db, undefined, provider);
    assert.equal((await run(nearby, gateway(new Geoapify("")))).code, "place_lookup_unavailable");
    let requests = 0;
    const response = { ok: true, status: 200, json: async () => ({ features: [{ properties: {
      name: "Coffee", place_id: "coffee", categories: ["catering.cafe"], lat: 37.781, lon: -122.401, distance: 26 } }] }) };
    const limited = gateway(new Geoapify("fixture", new DailyCredits(2), async () => { requests++; return response; }));
    assert.match(JSON.stringify(await run(nearby, limited)), /Coffee/);
    assert.equal((await run({ operation: "places.details", args: { place_id: "coffee" } }, limited)).code, "OK");
    assert.equal((await run(nearby, limited)).code, "place_lookup_failed");
    assert.equal(requests, 2);
    const failed = gateway(new Geoapify("fixture", new DailyCredits(1), async () => ({ ...response, ok: false, status: 503 })));
    const failedRequest = await prepare(nearby, failed);
    assert.equal((await failed.deliverRead(failedRequest, () => true)).code, "place_lookup_failed");
    assert.equal((await logs(failedRequest.requestId)).filter(e => e.actor_kind === "processor").length, 1);
    const interrupt = gateway(new Geoapify("fixture", new DailyCredits(2), async () => {
      requests++;
      await grant("location", false);
      return response;
    }));
    const pending = await prepare({ operation: "places.nearby", args: { visit_id: visit, text: "Private search" } }, interrupt);
    assert.equal((await interrupt.deliverRead(pending, () => true)).result, undefined);
    assert.equal(requests, 3, "revocation prevents sending the second group");
    const activity = await logs(pending.requestId);
    assert.equal(activity.filter(e => e.actor_kind === "processor").length, 1);
    assert.doesNotMatch(JSON.stringify(activity), /37\.7812345|Private search|fixture|Coffee/);
    await update({ status: "succeeded", reservesThread: false, workerId: null, leaseExpiresAt: null });
    await db.delete(tables.agentDataGrantTable);
  });

  await t.test("Health scopes, whole nights, attributable pages and revocation on both carriers", async () => {
    const shell = await open("wellness");
    const update = await start(shell);
    const key = { createdByUserId, budId: shell.budId, source: "health" };
    const [link] = await db.select().from(budMachineTable).where(eq(budMachineTable.budId, shell.budId));
    await db.insert(tables.dataSourceSettingTable).values({ createdByUserId, source: "health", enabled: true, changedBy: "web" });
    await db.insert(tables.agentDataGrantTable).values({ createdByUserId, updatedByUserId: createdByUserId,
      healthTypes: ["workouts"], scopes: ["health.read"], historyDays: 10, version: 1 });
    await db.insert(tables.budDataGrantTable).values({ ...key, version: 0, allowed: true });
    const grant = (healthTypes: string[]) => db.update(tables.agentDataGrantTable)
      .set({ healthTypes, version: sql`version + 1` }).where(eq(tables.agentDataGrantTable.createdByUserId, createdByUserId));
    const startAt = new Date();
    startAt.setUTCDate(startAt.getUTCDate() - 2);
    startAt.setUTCHours(23, 0, 0, 0);
    const sample = { createdByUserId, sourceName: "SensitiveDevice", sourceBundleId: "example.private", epochId: ulid(),
      startAt, endAt: new Date(+startAt + 3600000), receivedAt: new Date(), importMode: "incremental" };
    const ids = [ulid(), ulid()].sort();
    await db.insert(tables.healthWorkoutTable).values(ids.map(id => ({
      ...sample, id, hkUuid: id, durationS: 3600, rawEventId: ulid(), activityType: "running" })));
    await db.insert(tables.healthSleepSegmentTable).values({ ...sample, id: ulid(), hkUuid: ulid(),
      rawEventId: ulid(), stage: "asleep_core", value: 3 });
    const window = { from: new Date(+startAt - 86400000).toISOString(), to: startAt.toISOString(), limit: 1 };
    const workouts: DataCommand = { operation: "health.workouts", args: { ...window, activity_type: "running", order: "desc" } };
    const sleepQuery: DataCommand = { operation: "health.sleep", args: { ...window, timezone: "UTC" } };
    const admit = async (personalData: DataCommand) => store.admit({ ...await shell.input(),
      operation: personalData.operation, personalData }, () => true);
    const run = async (command: DataCommand) => {
      const job = await admit(command);
      assert.ok(typeof job !== "string", String(job));
      assert.ok(await worker.work(workerId));
      return { ...await store.deliverRead(job, () => true), requestId: job.requestId };
    };
    assert.equal(await admit(workouts), "data_permission_required");
    await db.update(tables.budDataGrantTable).set({ version: 1 }).where(eq(tables.budDataGrantTable.budId, shell.budId));
    assert.equal(await admit(workouts), "data_permission_required");
    await db.insert(tables.budDataMachineTable).values({ ...key, machineId, grantId: link.grantId });
    assert.equal(await admit(sleepQuery), "data_permission_required");
    const first = await run(workouts);
    assert.equal(first.code, "OK");
    const page = first.result!.data as { items: { id: string }[]; next_cursor: string };
    assert.equal(page.items[0].id, ids[1]);
    const more = { ...workouts, args: { ...workouts.args, cursor: page.next_cursor } };
    assert.equal(((await run(more)).result!.data as typeof page).items[0].id, ids[0]);
    assert.equal((await run({ ...more, args: { ...more.args, order: "asc" } })).code, "invalid_cursor");
    const receipt = await queued({ ...await shell.input(), operation: "receipt", targetRequestId: first.requestId });
    await worker.work(workerId);
    assert.deepEqual((await store.deliver(receipt))?.result, { request_id: first.requestId, operation: "health.workouts", state: "completed" });
    const [event] = await db.select().from(tables.dataAccessLogTable).where(eq(tables.dataAccessLogTable.requestId, first.requestId));
    assert.deepEqual([event.channel, event.source, event.operation, event.machineId, event.recordCount, event.outcome],
      ["cli", "health", "health_workouts", machineId, 1, "ok"]);
    const action = (await pool.query("select * from terminal_cli_action where request_id=$1", [first.requestId])).rows;
    // The model receives the terminal program's output. The CLI must never
    // append private fields to that command as it does with browser images.
    const writer = new AgentTranscriptWriter({ emit: () => "cursor", markThinking() {} } as never);
    const output = JSON.stringify({ count: page.items.length });
    await writer.recordToolResult({
      threadId: shell.threadId, turnId: event.turnId!, ownerUserId: createdByUserId, clientId: randomUUID(),
      terminalInvocation: { id: event.invocationId!, fence: 1, workerId },
      execution: { directive: { type: "tool_call", tool: "terminal.send", text: "python3 aggregate.py", callId: "aggregate" },
        result: { kind: "command" }, args: {}, summary: "script", outputTruncationReason: null,
        payload: { tool: "terminal.send", call_id: "aggregate", output } },
      timing: { startedAt: new Date(), finishedAt: new Date(), durationMs: 0 },
      modelSelection: { model: "fixture", reasoningEffort: "low", source: "explicit_request" },
    });
    const messages = (await pool.query("select content, metadata from message where thread_id=$1", [shell.threadId])).rows;
    assert.deepEqual(messages.map(m => JSON.parse(m.content).output), [output]);
    assert.doesNotMatch(JSON.stringify(messages), /SensitiveDevice|example\.private|running|activity_type|hk_uuid/);
    assert.doesNotMatch(JSON.stringify([event, action]), /SensitiveDevice|example\.private|running|duration_s|activity_type/);
    await grant(["sleep"]);
    assert.equal(await admit(workouts), "data_permission_required");
    const empty = (await run(sleepQuery)).result!.data as { items: { asleep_minutes: number }[]; nights_without_records: string[]; next_cursor: string };
    assert.deepEqual(empty.items, []);
    assert.deepEqual(empty.nights_without_records, [window.from.slice(0, 10)]);
    const next = { ...sleepQuery, args: { ...sleepQuery.args, cursor: empty.next_cursor } };
    const night = (await run(next)).result!.data as typeof empty;
    assert.equal(night.items[0].asleep_minutes, 60);
    assert.equal(night.next_cursor, null);
    assert.equal((await run({ ...next, args: { ...next.args, timezone: "Asia/Tokyo" } })).code, "invalid_cursor");
    await grant(["sleep", "workouts"]);
    assert.equal((await run(next)).code, "invalid_cursor");
    assert.equal((await run({ ...sleepQuery, args: { ...window, timezone: "Mars/Base" } })).code, "invalid_timezone");
    assert.equal((await run({ ...workouts, args: { ...window, from: new Date(+startAt - 12 * 86400000).toISOString() } })).code,
      "history_outside_grant");
    await sleep(1050);
    for (const [kind, exchange] of [["h2_grpc", grpcRead], ["websocket", websocketRead]] as const) {
      await db.update(tables.transportSessionTable).set({ transportKind: kind });
      const response = await exchangeData(shell, exchange, workouts);
      assert.equal(response.code, "OK");
      assert.match(JSON.stringify(response.result), /SensitiveDevice/);
      const original = HealthQueries.prototype.workouts;
      const revoke = t.mock.method(HealthQueries.prototype, "workouts", async function(this: HealthQueries, ...args: Parameters<typeof original>) {
        const records = await original.apply(this, args);
        if (kind === "h2_grpc") await grant(["sleep"]);
        else await pool.query("update data_source_setting set enabled=false, changed_at=clock_timestamp() where source='health'");
        return records;
      });
      try {
        const refused = await exchangeData(shell, exchange, workouts);
        assert.equal(refused.result, undefined);
        assert.equal(refused.code, kind === "h2_grpc" ? "data_permission_required" : "source_off");
        const [denial] = await db.select().from(tables.dataAccessLogTable).where(eq(tables.dataAccessLogTable.requestId, String(refused.request_id)));
        assert.equal(denial.outcome, refused.code);
      } finally {
        revoke.mock.restore();
        await grant(["sleep", "workouts"]);
        await pool.query("update data_source_setting set enabled=true, changed_at=clock_timestamp() where source='health'");
      }
    }
    await update({ status: "succeeded", reservesThread: false, workerId: null, leaseExpiresAt: null });
    await db.delete(tables.agentDataGrantTable);
  });

  await t.test("idle identity, scoped receipt, saturation, invalid frames and grant loss", async () => {
    const first = await open("first"), second = await open("second");
    const req = first.next();
    const { binding_id, session_id, request_id } = req;
    for (const changes of [{ operation: "web_view.open" }, { owner: "other" }, { thread_id: first.threadId },
      { binding_id: ulid() }, { shell_generation: "b".repeat(64) }, { deadline_ms: Date.now() - 1 }, { cli_version: 1 }]) {
      await cli.receive(channel, { ...req, ...changes });
    }
    await cli.receive({ ...channel, machineId: "other" }, req);
    await cli.receive({ ...channel, transportId: "other" }, req);
    assert.equal(replies.filter(row => row.type === "cli_result" && row.request_id === request_id).length, 0);
    assert.deepEqual((await send(req))?.result, { machine: "Test", terminal: "t1", available: true });
    assert.equal((await send(req))?.code, "DENIED");
    const receipt = { ...first.next(), operation: "receipt", target_request_id: request_id };
    assert.deepEqual((await send(receipt))?.result, { request_id, operation: "context", state: "completed" });
    assert.equal((await send({ ...receipt, request_id }))?.code, "DENIED");
    assert.equal((await send({ ...receipt, ...second.next(), operation: "receipt" }))?.code, "DENIED");
    for (const args of [{ target_port: 0 }, { target_port: 1, thread_id: first.threadId },
      { target_port: 3000, target_host: "outside.test", path: "/" }, { operation: "context" }]) {
      const request = { ...first.next(), operation: "web_view.open", args };
      assert.equal((await send(request))?.code, "invalid_web_view");
    }
    const batch = Array.from({ length: 8 }, first.next);
    const active = batch.map(input => cli.receive(channel, input));
    const stop = batch.map(({ operation: _operation, deadline_ms: _deadline, ...input }) => cli.receive(channel, { ...input, type: "cli_cancel" }));
    assert.equal((await send(first.next()))?.code, "UNAVAILABLE");
    await Promise.all([...active, ...stop]);
    assert.ok(!batch.some(x => replies.some(r => r.request_id === x.request_id)));
    const [audit] = await db.select().from(auditEventTable).where(eq(auditEventTable.eventType, "terminal_cli.context"));
    assert.equal(audit.createdByUserId, createdByUserId);
    assert.equal(audit.tenantId, tenantId);
    assert.deepEqual(audit.eventData, { session_id, thread_id: first.threadId, binding_id, request_id, invocation_id: null, state: "completed" });
    const where = eq(terminalSessionTable.sessionId, session_id);
    await db.update(terminalSessionTable).set({ createdByUserId: "another" }).where(where);
    assert.equal((await send(first.next()))?.code, "DENIED");
    await db.update(terminalSessionTable).set({ createdByUserId, state: "lost" }).where(where);
    await db.update(terminalSessionTable).set({ state: "ready" }).where(where);
    assert.equal((await send(first.next()))?.code, "DENIED");
    await db.delete(budMachineTable).where(eq(budMachineTable.budId, second.budId));
    assert.equal((await send(second.next()))?.code, "DENIED");
  });

  await t.test("a different worker cannot execute, startup scan recovers queued work, notifications rotate both terminals", async () => {
    const a = await open("shared"), b = await open("shared", "t2", a.threadId);
    const idle = a.next();
    const change = await start(a);
    const job = await queued(await a.input());
    assert.equal(await worker.work(randomUUID()), false);
    await runtime.start();
    try {
      for (let i = 0; i < 100 && await store.outcome(job) === "queued"; i++) await sleep(10);
      assert.equal(await store.outcome(job), "completed");
      await change({ fence: 2 });
      const expected = (await a.input()).generation;
      for (let i = 0; i < 100 && (a.generation() !== expected || b.generation() !== expected); i++) await sleep(10);
      assert.equal(a.generation(), expected);
      assert.equal(b.generation(), expected);
      assert.equal(await store.deliver(job), null);
      assert.deepEqual((await Promise.all([send(a.next()), send(b.next())])).map(r => r?.code), ["OK", "OK"]);
      await change({ status: "succeeded", reservesThread: false, workerId: null, leaseExpiresAt: null });
      assert.equal((await send(idle))?.code, "DENIED");
      assert.equal(await store.admit({ ...await a.input(), generation: idle.execution_generation }, () => true), "denied");
      assert.deepEqual(errors, []);
    } finally { await runtime.stop(); }
  });

  await t.test("cancellation, lease loss, handoff, worker takeover and pending wait cannot fall back to idle", async () => {
    const shell = await open("transition");
    const change = await start(shell);
    const job = await queued(await shell.input());
    const deny = async () => assert.equal(await store.admit(await shell.input(), () => true), "denied");
    await change({ workerId: "replacement", fence: 2 });
    assert.equal(await worker.work(workerId), true);
    assert.equal(await store.outcome(job), "denied");
    await change({ leaseExpiresAt: new Date(0) });
    await deny();
    await change({ leaseExpiresAt: new Date(Date.now() + 30_000), cancelRequestedAt: new Date() });
    await deny();
    await change({ status: "waiting_for_user", cancelRequestedAt: null, reservesThread: false, workerId: null, leaseExpiresAt: null });
    await deny();
    const [finished] = await change({ status: "succeeded" });
    await db.insert(tables.threadWaitTable).values({ id: ulid(), waitingThreadId: shell.threadId,
      waitingInvocationId: finished.id, callId: ulid(), toolClientId: randomUUID(), createdByUserId });
    await deny();
    await db.update(tables.threadWaitTable).set({ status: "canceled" });
    const fresh = await store.admit(await shell.input(), () => true);
    assert.ok(typeof fresh !== "string" && fresh.invocationId === null && fresh.state === "completed");
  });

  await t.test("automation authority is shared across existing terminals, and confined to the admitted thread", async () => {
    const a = await open("automated"), b = await open("automated", "t2", a.threadId), fresh = await open("automated");
    const existing = async () => (await terminals.openTerminal({ threadId: a.threadId, createdByUserId, mode: "default" })).session.sessionId;
    assert.notEqual(await existing(), fresh.ready.session_id);
    const change = await start(a, "automation");
    assert.equal(await existing(), a.ready.session_id);
    assert.equal(await store.admit(await a.input(), () => true), "denied");
    const [turn] = await change({ fence: 2 });
    const automationId = ulid(), scopes = ["contacts.read", "location.read"];
    const definition = { name: "Scheduled", instruction: "Summarize recent changes", event_type: "schedule",
      schedule: { local_time: "08:30", weekdays: [1], timezone: "America/Los_Angeles" },
      bud_id: a.budId, target: { mode: "existing_thread", thread_id: a.threadId }, model: "model", reasoning_effort: "low",
      data_access: { scopes, history_days: 7 }, latest_start_seconds: 86400, max_invocations_per_day: 100 };
    await db.insert(tables.agentDataGrantTable).values({ createdByUserId, updatedByUserId: createdByUserId, version: 1, scopes });
    await db.insert(tables.automationTable).values({ id: automationId, state: "enabled", draft: definition,
      activeRevision: 1, createdByUserId, updatedByUserId: createdByUserId });
    await db.insert(tables.automationRevisionTable).values({ automationId, revision: 1, definition, grantVersion: 1,
      publicationBoundary: 1, createdByUserId, activatedByUserId: createdByUserId });
    await db.insert(tables.automationDeliveryTable).values({ id: ulid(), automationId, revision: 1, scheduledFor: new Date(),
      invocationId: turn.id, status: "admitted", latestStartAt: new Date(), createdByUserId });
    assert.equal(await store.admit(await a.input(), () => true), "denied", "the schedule needs its own Bud's permission");
    await db.insert(tables.budDataGrantTable).values({ createdByUserId, budId: a.budId, source: "contacts", allowed: true, version: 1 });
    await db.insert(tables.dataSourceSettingTable).values({ createdByUserId, source: "contacts", enabled: true, changedBy: "web" }).onConflictDoNothing();
    await assert.rejects(checkAutomationPolicy(turn, true, db, () => true), /data_permission_changed/);
    const [link] = await db.select().from(budMachineTable).where(eq(budMachineTable.budId, a.budId));
    await db.insert(tables.budDataMachineTable).values({ createdByUserId, budId: a.budId, source: "contacts", machineId, grantId: link.grantId });
    await db.insert(tables.budDataGrantTable).values({ createdByUserId, budId: a.budId, source: "location", allowed: true, version: 1, canSavePlaces: true });
    await assert.rejects(checkAutomationPolicy(turn, true, db, () => true), /data_permission_changed/);
    await db.insert(tables.budDataMachineTable).values({ createdByUserId, budId: a.budId, source: "location", machineId, grantId: link.grantId });
    assert.equal(await checkAutomationPolicy(turn, true, db, id => id === "unselected"), "waiting_for_machine");
    assert.equal(await checkAutomationPolicy(turn, true, db, id => id === machineId), "ready");
    assert.equal(await store.admit({ ...await b.input(), operation: "places.save", personalData: {
      operation: "places.save", args: { name: "Forbidden", latitude: 10, longitude: 10 } } }, () => true), "denied");
    const read = await queued({ ...await b.input(), operation: "contacts.search",
      personalData: { operation: "contacts.search", args: { visibility: "hidden" } } });
    assert.ok(await worker.work(workerId));
    const page = await store.deliverRead(read, () => true);
    assert.equal(page.code, "OK");
    assert.equal((page.result?.permission as { history_days: number }).history_days, 7);
    const [event] = await db.select().from(tables.dataAccessLogTable).where(eq(tables.dataAccessLogTable.requestId, read.requestId));
    assert.equal(event.invocationId, turn.id);
    assert.equal(event.actorRef, automationId);
    const allowedRead = await release(contentInput(await b.input(), "content.read", {}));
    const automated = await store.deliverContent(allowedRead, () => true);
    assert.equal(automated.code, "OK");
    assert.equal(automated.result?.can_publish, false);
    for (const shell of [a, b]) {
      const write = contentInput(await shell.input(), "content.publish", publish(await contextFor(await shell.input()), null, "automated"));
      assert.equal(await store.admit(write, () => true), "denied");
    }
    const first = await queued(await a.input()), other = await queued(await b.input());
    const fixture = new TerminalCliStore(db, async (_tx, _action, { ceiling }) => {
      assert.deepEqual(ceiling?.scopes, scopes);
      assert.equal(ceiling?.historyDays, 7);
      assert.equal(ceiling?.grantVersion, 1);
      return { state: "completed" };
    });
    assert.equal(await fixture.work(workerId), true);
    assert.equal((await store.deliver(first))?.code, "OK");
    await db.update(tables.agentDataGrantTable).set({ version: 2 });
    assert.equal(await store.deliver(first), null);
    assert.equal(await worker.work(workerId), true);
    assert.equal(await store.outcome(other), "denied");
    for (const shell of [a, b]) assert.equal(await store.admit(await shell.input(), () => true), "denied");
    const independent = await store.admit(await fresh.input(), () => true);
    assert.ok(typeof independent !== "string" && independent.invocationId === null);
    await change({ status: "canceled", reservesThread: false, workerId: null, leaseExpiresAt: null });
    await start(a, "human");
    assert.equal(await existing(), a.ready.session_id);
    const human = await queued(await b.input());
    assert.notEqual(human.invocationId, turn.id);
    assert.equal(await worker.work(workerId), true);
    assert.equal((await worker.deliver(human))?.code, "OK");
  });

  await t.test("a CLI fork captures the published head even before a machine has mirrored it", async t => {
    t.mock.method(providerRegistry, "getProviderForModel", () => ({ name: "openai" }) as never);
    const shell = await open("published-fork");
    await start(shell);
    const context = await contextFor(await shell.input());
    const first = await release(contentInput(await shell.input(), "content.publish", publish(context, null, "B")));
    const head = (await store.deliverContent(first, () => true)).result?.commit;
    assert.equal(typeof head, "string");
    const result = await exchangeData(shell, grpcRead, { operation: "thread.start", args: { context: "fork", task: "Use B" } });
    assert.equal(result.code, "OK");
    const next = await release(contentInput(await shell.input(), "content.publish", publish(context, String(head), "C")));
    assert.equal((await store.deliverContent(next, () => true)).code, "OK");
    const child = (result.result as { thread_id: string }).thread_id;
    t.after(async () => { await new InvocationRepository(db).cancelStartedThreads(createdByUserId, shell.threadId); });
    const rows = await pool.query("select thread_id, forked_from_thread_id, bud_commit from thread where bud_id=$1", [shell.budId]);
    assert.deepEqual(rows.rows.find(row => row.thread_id === child),
      { thread_id: child, forked_from_thread_id: shell.threadId, bud_commit: head });
    assert.equal(rows.rows.find(row => row.thread_id === shell.threadId).bud_commit, null);
  });

  await t.test("delegation commits once, ends the step on registration and delivers one attributed result", async t => {
    t.mock.method(providerRegistry, "getProviderForModel", () => ({ name: "openai" }) as never);
    const shell = await open("delegator");
    const repo = new InvocationRepository(db);
    const interrupts: string[] = [];
    t.after(registerCliInterrupt(db, async id => { interrupts.push(id); }));
    const task = async (): Promise<CliInput> => ({ ...await shell.input(), operation: "thread.start",
      delegation: { task: "Review this change" } });
    assert.equal(await store.admit(await task(), () => true), "denied");
    const change = await start(shell, "automation");
    for (const operation of ["thread.list-buds", "thread.start", "thread.send", "thread.wait", "thread.stop"] as const)
      assert.equal(await store.admit({ ...await task(), operation }, () => true), "denied");
    const [turn] = await change({ origin: "agent" });
    const request = await task();
    const job = await queued(request);
    await worker.work(workerId);
    const started = await store.deliverLocal(job, () => true);
    assert.equal(started.code, "OK");
    const thread = String(started.result?.thread_id);
    assert.equal((await store.deliverLocal(job, () => true)).code, "DENIED");
    assert.equal(await store.admit(request, () => true), "denied");
    assert.deepEqual((await pool.query("select thread_id from thread where created_by_thread_id=$1", [shell.threadId])).rows,
      [{ thread_id: thread }]);
    assert.deepEqual((await pool.query("select source_invocation_id, source_thread_id, origin from agent_invocation where thread_id=$1", [thread])).rows,
      [{ source_invocation_id: turn.id, source_thread_id: shell.threadId, origin: "agent" }]);
    const { event_data: audit } = (await pool.query("select event_data from audit_event where event_type='terminal_cli.thread.start' and event_data->>'request_id'=$1",
      [request.requestId])).rows[0];
    assert.deepEqual([audit.origin, audit.bud_id, audit.thread_id, audit.invocation_id, audit.target_thread_id, audit.target_invocation_id],
      ["agent", shell.budId, shell.threadId, turn.id, thread, started.result?.invocation_id]);
    assert.doesNotMatch(JSON.stringify(audit), /Review this change/);
    const sent = await exchangeData(shell, grpcRead, { operation: "thread.send", args: { thread, text: "Follow up" } });
    assert.equal(sent.code, "OK");
    const wait = { operation: "thread.wait" as const, args: { threads: [{ thread }] } };
    assert.equal(await repo.hasDelegatedWait(turn), false);
    const pending = await exchangeData(shell, websocketRead, wait);
    assert.equal(pending.code, "PENDING");
    assert.equal(pending.result, undefined);
    assert.equal(await repo.hasDelegatedWait(turn), true);
    assert.equal((await exchangeData(shell, grpcRead, wait)).code, "PENDING");
    assert.equal((await pool.query("select count(*) from thread_wait where waiting_thread_id=$1", [shell.threadId])).rows[0].count, "1");
    const stop = await queued({ ...await shell.input(), operation: "thread.stop", delegation: { thread } });
    await worker.work(workerId);
    assert.equal((await store.deliverLocal(stop, () => true)).code, "OK");
    assert.deepEqual(interrupts, [thread]);
    assert.equal(await repo.hasDelegatedWait(turn), true, "delivery did not erase the step boundary");
    const delivered = await pool.query("select metadata from message where thread_id=$1 and metadata->>'kind'='thread_wait_delivery'", [shell.threadId]);
    assert.equal(delivered.rowCount, 1);
    assert.equal(delivered.rows[0].metadata.source_thread_id, thread);
    assert.equal(delivered.rows[0].metadata.source_invocation_id, (sent.result as Record<string, string>).invocation_id);
    const immediate = await exchangeData(shell, websocketRead, wait);
    assert.equal(immediate.code, "OK");
    assert.equal((immediate.result as Record<string, string>).status, "finished");
    const [human] = await change({ origin: "human", fence: 2 });
    assert.equal(await repo.hasDelegatedWait(human), false);
    assert.equal((await exchangeData(shell, grpcRead, { operation: "thread.list-buds", args: {} })).code, "OK");
    const invalid = { ...shell.next(), operation: "thread.start", args: { task: "x", owner: "stranger" } };
    assert.equal((await send(invalid))?.code, "invalid_thread");
    const rollback = await queued({ ...await task(), delegation: { task: "Rollback", bud: "new", name: "Rollback" } });
    await worker.work(workerId);
    await pool.query("alter table audit_event add constraint reject_delegation check (event_type <> 'terminal_cli.thread.start') not valid");
    try { await assert.rejects(store.deliverLocal(rollback, () => true), /audit_event/); }
    finally { await pool.query("alter table audit_event drop constraint reject_delegation"); }
    assert.equal((await pool.query("select 1 from bud where name='Rollback'")).rowCount, 0);
    await store.cancel(rollback);
    const late = await queued(await task());
    await worker.work(workerId);
    await change({ cancelRequestedAt: new Date() });
    assert.equal((await store.deliverLocal(late, () => true)).code, "DENIED");
    await change({ status: "canceled", workerId: null, reservesThread: false, leaseExpiresAt: null });
    await start(shell);
    const revoked = await queued(await task());
    await worker.work(workerId);
    await db.delete(budMachineTable).where(eq(budMachineTable.budId, shell.budId));
    await db.insert(budMachineTable).values({ budId: shell.budId, machineId, createdByUserId, isDefault: true });
    assert.equal((await store.deliverLocal(revoked, () => true)).code, "DENIED");
    assert.equal((await pool.query("select 1 from thread where created_by_thread_id=$1", [shell.threadId])).rowCount, 1);
  });

  await t.test("only the issuing human terminal can settle management work, including after a lost reply", async () => {
    const shell = await open("rules");
    const draft = { name: "Fixture", instruction: "Summarize new contacts" };
    const create = async () => ({ ...await shell.input(), operation: "automation.create-draft" as const, automation: draft });
    assert.equal(await store.admit(await create(), () => true), "denied");
    const change = await start(shell);
    for (const origin of ["automation", "agent"] as const) {
      await change({ origin });
      assert.equal(await store.admit(await create(), () => true), "denied");
    }
    const [turn] = await change({ origin: "human" });
    const req = await create();
    const job = await queued(req);
    assert.equal(job.invocationId, turn.id);
    assert.equal(job.budId, shell.budId);
    assert.equal(job.createdByUserId, createdByUserId);
    assert.equal(await worker.work(workerId), true);
    assert.equal((await worker.deliverLocal(job, () => true)).code, "DENIED");
    const saved = await store.deliverLocal(job, () => true);
    assert.equal(saved.code, "OK");
    assert.equal(saved.result?.active_revision, null);
    assert.deepEqual((saved.result?.draft as { target: unknown }).target, { mode: "existing_thread", thread_id: shell.threadId });
    assert.equal((await store.deliverLocal(job, () => true)).code, "DENIED");
    assert.equal(await store.admit(req, () => true), "denied");
    const receipt = await queued({ ...await shell.input(), operation: "receipt", targetRequestId: req.requestId });
    await worker.work(workerId);
    assert.equal((await store.deliver(receipt))?.result?.state, "completed");
    const automation_id = String(saved.result?.automation_id);
    const execute = async (operation: ManagementOperation, automation: Record<string, unknown>) => {
      const next = await queued({ ...await shell.input(), operation, automation });
      await worker.work(workerId);
      return store.deliverLocal(next, () => true);
    };
    const list = await exchangeData(shell, grpcRead, { operation: "automation.list", args: {} });
    assert.equal(list.code, "OK");
    const items = (list.result as { items: { machine_required: boolean }[] }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].machine_required, false);
    const read = await exchangeData(shell, websocketRead, { operation: "automation.get", args: { automation_id } });
    assert.equal(read.code, "OK");
    assert.equal((await execute("automation.get", { automation_id: "not-mine" })).code, "DENIED");
    assert.deepEqual((await execute("automation.history", { automation_id })).result?.items, []);
    const edit = { automation_id, expected_version: 0, definition: { ...saved.result?.draft as object, name: "Revision" } };
    assert.equal((await execute("automation.update-draft", edit)).result?.version, 1);
    assert.equal((await execute("automation.update-draft", edit)).code, "automation_conflict");
    assert.equal((await execute("automation.pause", { automation_id, expected_version: 1,
      cancel_pending: true, cancel_active: false })).result?.state, "paused");
    // An audit persistence failure after draft insertion must roll back both.
    await pool.query("alter table audit_event add constraint reject_fixture check (event_type <> 'terminal_cli.automation.create-draft') not valid");
    const rollback = await queued(await create());
    await worker.work(workerId);
    try { await assert.rejects(store.deliverLocal(rollback, () => true), /audit_event/); }
    finally { await pool.query("alter table audit_event drop constraint reject_fixture"); }
    await store.cancel(rollback);
    const canceled = await queued(await create());
    await worker.work(workerId);
    await store.cancel(canceled);
    assert.equal((await store.deliverLocal(canceled, () => true)).code, "DENIED");
    const delayed = await queued(await create());
    await worker.work(workerId);
    await change({ status: "succeeded", workerId: null, reservesThread: false, leaseExpiresAt: null });
    await start(shell);
    assert.equal((await store.deliverLocal(delayed, () => true)).code, "DENIED");
    const replaced = await queued(await create());
    await worker.work(workerId);
    await db.delete(budMachineTable).where(eq(budMachineTable.budId, shell.budId));
    const inventory = await new Automations(db).list(createdByUserId, { bud_id: shell.budId });
    assert.equal(inventory.items.length, 1);
    assert.equal(inventory.items[0].machine_required, true);
    await db.insert(budMachineTable).values({ budId: shell.budId, machineId, createdByUserId, isDefault: true });
    assert.equal((await store.deliverLocal(replaced, () => true)).code, "DENIED");
    assert.equal((await new Automations(db).list(createdByUserId, { bud_id: shell.budId })).items.length, 1);
  });

  await t.test("CLI reviews freeze exact drafts and only match contacts through permitted fields", async () => {
    const shell = await open("rule-review");
    const repo = new InvocationRepository(db);
    const owner = createdByUserId;
    await db.insert(tables.budDataGrantTable).values({ createdByUserId, budId: shell.budId, source: "contacts", allowed: true, version: 1 });
    const grant = { contactFields: ["organization"], version: 2, scopes: ["contacts.read"] };
    await db.insert(tables.agentDataGrantTable).values({ createdByUserId, updatedByUserId: owner, ...grant })
      .onConflictDoUpdate({ target: tables.agentDataGrantTable.createdByUserId, set: grant });
    await db.insert(tables.dataInstallationTable).values({ id: "installation", installationId: "phone", createdByUserId });
    await db.insert(tables.dataCollectionEpochTable).values({ id: "epoch", installationId: "installation", collectionEpoch: "epoch", createdByUserId });
    await db.insert(tables.contactSourceTable).values({ id: "source", epochId: "epoch", storeId: "store", createdByUserId });
    let automation_id = "";
    for (const operation of ["automation.request-activation", "automation.request-existing-contacts"] as const) {
      const change = await start(shell);
      const [turn] = await change({ fence: 2 });
      if (!automation_id) {
        const created = await exchangeData(shell, websocketRead, { operation: "automation.create-draft",
          args: { name: "Review contacts", instruction: "Summarize", target: { mode: "new_thread" } } });
        assert.equal(created.code, "OK");
        automation_id = (created.result as { automation_id: string }).automation_id;
      }
      const callId = ulid(), clientId = randomUUID(), llmCallId = randomUUID();
      await repo.recordAction(turn, callId, "terminal.send");
      await db.insert(tables.llmCallTable).values({ llmCallId, threadId: shell.threadId, turnId: turn.turnId,
        stepIndex: 0, provider: "openai", model: "fixture", requestMode: "openai_responses", createdByUserId });
      await db.insert(tables.llmCallItemTable).values({ llmCallId, llmCallItemId: ulid(), threadId: shell.threadId,
        direction: "output", kind: "tool_use", sequence: 0, toolCallId: callId, createdByUserId,
        canonicalPayload: { type: "tool_use", id: callId, name: "terminal_send", input: { text: "bud automation" } } });
      await cli.status(channel, shell.ready);
      const generation = (await shell.input()).generation;
      for (let i = 0; i < 100 && shell.generation() !== generation; i++) await sleep(10);
      const review = async (args: Record<string, unknown>) => {
        const frame = { ...shell.next(), operation, args };
        const response = send(frame);
        for (let i = 0; i < 100 && !(await worker.waitingInvocations(workerId)).includes(turn.id); i++) await sleep(10);
        const wait = await repo.parkTerminalCliWait(turn, { tool: "terminal.send", callId, clientId });
        return { wait, frame, reply: await response };
      };
      const activation = operation === "automation.request-activation";
      const args = activation ? { automation_id, expected_version: 0 } : { automation_id, expected_version: 1,
        sources: { source_ids: [] }, search: "Withheld", max_contacts: 10, mode: "batched", exclude_previously_delivered: true };
      const injected = { ...shell.next(), operation, args: { ...args, decision: "approve" } };
      assert.equal((await send(injected))?.code, "invalid_automation");
      if (activation) assert.equal((await review({ ...args, expected_version: 9 })).reply?.code, "DENIED");
      else {
        const empty = await review({ ...args, search: "Original" });
        assert.equal(empty.reply?.code, "NO_WORK");
        assert.equal(empty.wait, null);
      }
      const { wait, frame, reply } = await review(args);
      assert.equal(reply?.code, "PENDING");
      assert.ok(wait && "permission" in wait && wait.permission === operation);
      assert.equal(wait.request.automation_id, automation_id);
      assert.equal(wait.request.bud_id, shell.budId);
      if (!activation) assert.equal(wait.request.member_count, 1);
      assert.doesNotMatch(JSON.stringify(wait), /contact_revision_ids/);
      const id = String(wait.request.proposal_id);
      const decision = { decision: activation ? "approve" : "decline", expected_version: 0, idempotency_key: ulid() };
      const proposals = activation ? new AutomationProposals(db) : new AutomationBootstrapProposals(db);
      await assert.rejects(proposals.decide("other-owner", id, decision));
      await proposals.decide(owner, id, decision);
      const lease = await repo.claim("resumed", owner);
      assert.equal(lease?.id, turn.id);
      await repo.start(lease!);
      const messages = await repo.prepareQuestionContinuation(lease!);
      assert.equal(messages.length, 1);
      assert.equal(JSON.parse(messages[0].content!).cli_request_id, frame.request_id);
      assert.deepEqual(await repo.prepareQuestionContinuation(lease!), []);
      await change({ status: "succeeded", workerId: null, reservesThread: false, leaseExpiresAt: null });
    }
  });

  await t.test("CLI consent is a human-only wait and a decision resumes the original terminal call once", async () => {
    const public_key = generateKeyPairSync("rsa", { modulusLength: 3072 }).publicKey.export({ type: "spki", format: "pem" }).toString();
    const repo = new InvocationRepository(db);
    for (const operation of ["app.request", "source.request"] as const) {
      const shell = await open(operation);
      const permission = operation === "app.request"
        ? { app_label: "Report", purpose: "Weekly summary", destination: { installation: "report", public_key },
          data_access: { scopes: ["contacts.read"], contact_fields: ["names"], location_precision: "none", history_days: 7 } }
        : { source: "location", purpose: "Find my current location" };
      const input = async () => ({ ...await shell.input(), operation, permission });
      assert.equal(await store.admit(await input(), () => true), "denied");
      const change = await start(shell);
      for (const origin of ["agent", "automation"] as const) {
        await change({ origin });
        assert.equal(await store.admit(await input(), () => true), "denied");
      }
      const [turn] = await change({ origin: "human" });
      const callId = ulid(), clientId = randomUUID(), llmCallId = randomUUID();
      await repo.recordAction(turn, callId, "terminal.send");
      await db.insert(tables.llmCallTable).values({ llmCallId, threadId: shell.threadId, turnId: turn.turnId,
        stepIndex: 0, provider: "openai", model: "fixture", requestMode: "openai_responses", createdByUserId });
      await db.insert(tables.llmCallItemTable).values({ llmCallId, llmCallItemId: ulid(), threadId: shell.threadId,
        direction: "output", kind: "tool_use", sequence: 0, toolCallId: callId, createdByUserId,
        canonicalPayload: { type: "tool_use", id: callId, name: "terminal_send", input: { text: "bud" } } });
      await cli.status(channel, shell.ready);
      const generation = (await shell.input()).generation;
      for (let i = 0; i < 100 && shell.generation() !== generation; i++) await sleep(10);
      assert.equal(shell.generation(), generation);
      const bad = { ...shell.next(), operation, args: { ...permission, approve: true } };
      assert.equal((await send(bad))?.code, "DENIED");
      const frame = { ...shell.next(), operation, args: permission };
      const pending = send(frame);
      for (let i = 0; i < 100 && !(await worker.waitingInvocations(workerId)).includes(turn.id); i++) await sleep(10);
      const wait = await repo.parkTerminalCliWait(turn, { tool: "terminal.send", callId, clientId });
      const reply = await pending;
      assert.equal(reply?.code, "PENDING");
      assert.ok(wait && "permission" in wait && wait.permission === operation);
      assert.equal(wait.request.machine_id, machineId);
      assert.doesNotMatch(JSON.stringify([reply, wait]), /public_key|PRIVATE KEY|encrypted_envelope/);
      const [row] = await db.select().from(tables.terminalCliActionTable).where(eq(tables.terminalCliActionTable.requestId, frame.request_id));
      assert.equal(row.permissionInput, null);
      const id = String(wait.request.request_id);
      if (operation === "app.request") {
        const keys = new AppKeys(db);
        const decision = { decision: "decline", expected_version: 0, idempotency_key: ulid() };
        await keys.decide(createdByUserId, id, decision);
        await keys.decide(createdByUserId, id, decision);
      } else {
        const requests = new SourceRequests(db);
        await requests.respond(createdByUserId, id, { outcome: "declined" }, "web");
        await requests.respond(createdByUserId, id, { outcome: "declined" }, "web");
      }
      const restarted = new InvocationRepository(db);
      const lease = await restarted.claim("resumed", createdByUserId);
      assert.equal(lease?.id, turn.id);
      await restarted.start(lease!);
      const messages = await restarted.prepareQuestionContinuation(lease!);
      assert.equal(messages.length, 1);
      assert.equal(JSON.parse(messages[0].content!).cli_request_id, frame.request_id);
      assert.deepEqual(await restarted.prepareQuestionContinuation(lease!), []);
      await change({ status: "succeeded", workerId: null, reservesThread: false, leaseExpiresAt: null });
    }
  });

  await t.test("two scheduled admissions with new_thread select independent terminals across deferral", async () => {
    const budId = "new-per-run";
    const source = await open(budId);
    const repo = new InvocationRepository(db);
    const rules = new Automations(db);
    const rule = await rules.create(createdByUserId, { name: "Daily", instruction: "Report", event_type: "schedule",
      schedule: { local_time: "09:00", weekdays: [1], timezone: "UTC" }, bud_id: budId,
      model_mode: "inherit", origin_thread_id: source.threadId, target: { mode: "new_thread" },
      data_access: { scopes: [], history_days: 1 }, latest_start_seconds: 3600, max_invocations_per_day: 5 });
    await rules.activate(createdByUserId, rule.automation_id, { expected_version: 0, expected_grant_version: 2, acknowledge_standing_work: true });
    await db.delete(budMachineTable).where(eq(budMachineTable.budId, budId));
    const sessions = new Set([source.ready.session_id]);
    const update = async (text: string) => repository.commit(source.budId, {
      expectedParent: await repository.head(source.budId), summary: text, attribution: { actor: "user", userId: createdByUserId },
      changes: [{ path: "BUD.md", content: text }],
    });
    let head = await update("First run");
    for (const offset of [2, 1]) {
      const atCreation = head;
      const id = ulid();
      await db.insert(tables.automationDeliveryTable).values({ id, automationId: rule.automation_id, revision: 1,
        scheduledFor: new Date(Date.now() - offset * 60_000), latestStartAt: new Date(Date.now() + 3600_000),
        status: "pending", createdByUserId });
      assert.ok(await new AutomationAdmission(db).admitNext(createdByUserId));
      const [delivery] = await db.select().from(tables.automationDeliveryTable).where(eq(tables.automationDeliveryTable.id, id));
      let lease = await repo.claim(workerId, createdByUserId);
      assert.ok(lease && lease.id === delivery.invocationId);
      assert.equal(lease.origin, "automation");
      assert.equal(lease.budId, budId);
      if (offset === 2) {
        await repo.defer(lease, "waiting_for_machine");
        head = await update("Next run");
        await db.insert(budMachineTable).values({ createdByUserId, machineId, budId, isDefault: true });
        await db.update(tables.agentInvocationTable).set({ nextAttemptAt: new Date() }).where(eq(tables.agentInvocationTable.id, lease.id));
        const retry = await repo.claim(workerId, createdByUserId);
        assert.ok(retry && retry.id === lease.id);
        assert.equal(retry.threadId, lease.threadId);
        assert.deepEqual(retry.latestStartAt, lease.latestStartAt);
        lease = retry;
      }
      await repo.start(lease);
      const [snapshot] = await db.select().from(threadTable).where(eq(threadTable.threadId, lease.threadId));
      assert.equal(snapshot.budCommit, atCreation);
      const target = await open(budId, "t1", lease.threadId);
      sessions.add(target.ready.session_id);
      const context = await queued(await target.input());
      assert.equal(context.invocationId, lease.id);
      await worker.work(workerId);
      assert.equal((await store.deliver(context))?.code, "OK");
      await repo.finish(lease, "succeeded", "completed");
    }
    assert.equal(sessions.size, 3);
  });

  await t.test("browser handoff rejects untrusted fields, missing sessions and non-human turns", async () => {
    const shell = await open("handoff");
    for (const args of [{ reason: "" }, { reason: "  " }, { reason: "a".repeat(501) },
      { reason: "Help", session_id: "other" }, { reason: "Help", owner: null }, { reason: "Help", approve: true }]) {
      const request = { ...shell.next(), operation: "browser.handoff", args };
      assert.equal((await send(request))?.code, "browser_invalid_arguments");
    }
    const admit = async () => store.admit({ ...await shell.input(), operation: "browser.handoff",
      handoff: { reason: "Help", boot: "boot" } }, () => true);
    assert.equal(await admit(), "denied");
    const change = await start(shell);
    assert.equal(await admit(), "denied");
    await change({origin: "agent"});
    assert.equal(await admit(), "denied");
    await change({origin: "automation"});
    assert.equal(await admit(), "denied");
    assert.equal((await pool.query("select count(*)::int n from terminal_cli_action where thread_id=$1",[shell.threadId])).rows[0].n, 0);
  });

  await t.test("browser dispatch requires one worker approval and an unchanged default, binding and lease", async () => {
    const shell = await open("browser");
    const browser = { summary: "Inspect", code: "var secretSource = 1" };
    const input = async (): Promise<CliInput> => ({ ...await shell.input(), operation: "browser.exec", browser });
    for (const args of [{ ...browser, thread_id: shell.threadId }, { ...browser, code: "" },
      { ...browser, code: "é".repeat(32769) }, { ...browser, owner: null }]) {
      const request = { ...shell.next(), operation: "browser.exec", args };
      assert.equal((await send(request))?.code, "browser_invalid_arguments");
    }
    assert.equal(await store.admit(await input(), () => true), "denied");
    const change = await start(shell);
    const signal = new AbortController().signal;
    const source = await input();
    const action = await queued(source);
    assert.equal(await store.browserContext(action, browser, signal), null);
    assert.ok(await worker.work(workerId));
    assert.equal(await store.outcome(action), "ready");
    assert.equal(await store.browserContext(action, { ...browser, code: "2" }, signal), null);
    const context = await store.browserContext(action, browser, signal);
    assert.ok(context?.cli && context.invocation);
    context.callId = "cli_" + action.requestId;
    const repo = new BrowserRepository(pool);
    const prepare = () => repo.prepare(context, "boot", { action: "exec", code: browser.code });
    await assert.rejects(repo.prepare(context, "boot", { action: "exec", code: "altered()" }), /browser_cell_conflict/);
    const grant = eq(budMachineTable.budId, shell.budId);
    await db.update(budMachineTable).set({ isDefault: false }).where(grant);
    await assert.rejects(prepare(), /browser_authority_lost/);
    await db.update(budMachineTable).set({ isDefault: true }).where(grant);
    const request = await prepare();
    assert.equal(request.request_id, context.cli.dispatchId);
    assert.equal(await store.outcome(action), "unknown");
    await assert.rejects(prepare(), /browser_authority_lost/);
    assert.equal(await store.admit(source, () => true), "denied");
    const result = { ok: true, outcome: "completed" as const, data: { text: "protected response" } };
    await repo.complete(request, result, true);
    assert.equal(await store.finishBrowser(action, ulid(), result, [], () => true), false);
    assert.ok(await store.finishBrowser(action, request.request_id, result, ["image"], () => true));
    assert.equal(await store.finishBrowser(action, request.request_id, result, ["duplicate"], () => true), false);
    assert.doesNotMatch(JSON.stringify((await pool.query("select * from terminal_cli_action")).rows), /secretSource|protected response/);

    const writer = new AgentTranscriptWriter({ emit: () => "cursor", markThinking() {} } as never);
    const record = () => writer.recordToolResult({
      threadId: shell.threadId, turnId: context.turnId, terminalInvocation: context.invocation,
      ownerUserId: createdByUserId, clientId: randomUUID(),
      execution: { directive: { type: "tool_call", tool: "terminal.send", text: "script", callId: "outer" },
        result: { kind: "command" }, args: {}, summary: "script", outputTruncationReason: null,
        payload: { tool: "terminal.send", call_id: "outer", output: '{"browser_cli_images":[{"id":"fake"}]}' } },
      timing: { startedAt: new Date(), finishedAt: new Date(), durationMs: 0 },
      modelSelection: { model: "fixture", reasoningEffort: "low", source: "explicit_request" },
    });
    const { payload } = await record();
    assert.deepEqual(payload.browser_cli_images, [{ id: "image", request_id: action.requestId }]);
    const saved = (await pool.query("select content from message where thread_id=$1 and role='tool'", [shell.threadId])).rows[0];
    assert.deepEqual(JSON.parse(saved.content), payload);
    assert.deepEqual(hydratedImageIds([{ role: "user", content: [
      { type: "tool_result", tool_use_id: "outer", content: saved.content },
    ] }]), ["image"]);
    assert.equal((await record()).payload.browser_cli_images, undefined);

    const takeover = await queued(await input());
    await worker.work(workerId);
    const prior = await store.browserContext(takeover, browser, signal);
    assert.ok(prior);
    const inFlight = await repo.prepare({ ...prior, callId: "cli_" + takeover.requestId }, "boot",
      { action: "exec", code: browser.code });
    await repo.complete(inFlight, result, true);
    const blocked = await queued(await input());
    await worker.work(workerId);
    const blockedContext = await store.browserContext(blocked, browser, signal);
    assert.ok(blockedContext);
    await pool.query("update browser_resource set control_state='human_private',private_content=true,control_session_id=$2 where machine_id=$1",
      [machineId, request.session_id]);
    assert.equal(await store.finishBrowser(takeover, inFlight.request_id, result, ["private"], () => true), false);
    assert.equal(await store.outcome(takeover), "unknown");
    await assert.rejects(repo.prepare({ ...blockedContext, callId: "cli_" + blocked.requestId }, "boot",
      { action: "exec", code: browser.code }), /browser_private_or_paused/);
    await store.cancel(blocked);
    assert.equal(await store.outcome(blocked), "canceled");
    const revoked = await queued(await input());
    await worker.work(workerId);
    await change({ fence: 2 });
    assert.equal(await store.browserContext(revoked, browser, signal), null);
    assert.equal(await store.finishBrowser(revoked, ulid(), result, [], () => true), false);
  });

  await t.test("atomic effect, pending decision, ambiguous outcome and disconnect on either side of commit", async () => {
    const shell = await open("effects");
    await start(shell);
    await pool.query("create table fixture (id text primary key, exact_input text, expires_at timestamptz)");
    const fixture = new TerminalCliStore(db, async (tx, action) => {
      await tx.execute(sql`insert into fixture values (${action.requestId}, 'private', now() + interval '1 minute')`);
      return { state: "pending", reference: action.requestId };
    });
    const orphan = await queued(await shell.input());
    await db.update(tables.terminalCliActionTable).set({ deadline: new Date(0) })
      .where(eq(tables.terminalCliActionTable.requestId, orphan.requestId));
    await worker.expire();
    assert.equal(await store.outcome(orphan), "expired");
    const canceled = await queued(await shell.input());
    await store.cancel(canceled);
    assert.equal(await fixture.work(workerId), false);
    const action = await queued(await shell.input());
    assert.deepEqual((await Promise.all([fixture.work(workerId), fixture.work(workerId)])).sort(), [false, true]);
    await store.cancel(action);
    assert.equal(await store.outcome(action), "pending");
    assert.deepEqual(await store.deliver(action), { code: "PENDING" });
    assert.equal(await store.admit(action, () => true), "denied");
    assert.equal((await pool.query("select * from fixture")).rowCount, 1);
    const ambiguous = await queued(await shell.input());
    await new TerminalCliStore(db, async () => ({ state: "unknown" })).work(workerId);
    assert.deepEqual(await store.deliver(ambiguous), { code: "UNKNOWN" });
    assert.equal(await fixture.work(workerId), false);
    const disconnected = await queued(await shell.input());
    await db.update(tables.transportSessionTable).set({ status: "closed", closedAt: new Date() });
    assert.equal(await store.deliver(action), null);
    assert.equal(await fixture.work(workerId), true);
    assert.equal(await store.outcome(disconnected), "denied");
    assert.equal((await pool.query("select * from fixture")).rowCount, 1);
    assert.equal((await store.generations(transportId)).length, 0);
    // Reconnect with the same live shell. A new, scoped lookup can report
    // the durable decision without returning the protected input.
    await db.insert(tables.transportSessionTable).values({ machineId, transportSessionId: "new", transportKind: "h2_grpc" });
    const rebound = { ...action, transportId: "new", bindingId: ulid() };
    const epoch = await store.bind(rebound);
    assert.ok(epoch);
    assert.equal(await store.admit(rebound, () => true), "denied");
    const receipt = await queued({ ...rebound, generation: epoch.generation, requestId: ulid(),
      operation: "receipt", targetRequestId: action.requestId });
    await worker.work(workerId);
    assert.deepEqual(await store.deliver(receipt), { code: "OK",
      result: { request_id: action.requestId, operation: "context", state: "pending" } });
    assert.equal((await pool.query("delete from fixture where expires_at < now() + interval '2 minutes'")).rowCount, 1);
  });
});
