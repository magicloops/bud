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
import { TerminalSessionStore } from "../runtime/terminal/session-store.js";
import { BrowserRepository } from "../browser/repository.js";
import { hydratedImageIds } from "../browser/image-references.js";
import { AgentTranscriptWriter } from "./transcript-writer.js";
import { TerminalCli } from "./terminal-cli.js";
import { TerminalCliRuntime } from "./terminal-cli-runtime.js";
import { TerminalCliStore, type CliInput } from "./terminal-cli-store.js";

const frame = (type: string) => ({
  type, id: ulid(), ts: Date.now(), proto: PROTO_VERSION, ext: {}, cli_version: 5,
  shell_generation: 'a'.repeat(64), execution_generation: randomUUID(),
  session_id: "sess_" + ulid(), binding_id: ulid(), request_id: ulid(),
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
  const store = new TerminalCliStore();
  const cli = new TerminalCli(store);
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
  for (const name of ["machine", "bud", "bud_machine", "thread", "terminal_session", "audit_event",
    "transport_session", "browser_session", "browser_resource", "browser_handoff", "agent_invocation_action", "llm_call", "llm_call_item", "agent_invocation", "thread_wait", "message", "automation", "automation_revision",
    "automation_delivery", "data_source_setting", "bud_data_grant", "bud_data_machine", "agent_data_grant", "data_domain_event", "automation_bootstrap_group", "automation_bootstrap"]) {
    await pool.query(`create table "${name}" (like public."${name}" including all)`);
  }
  const migration = await readFile(new URL("../../drizzle/migrations/0091_terminal_cli.sql", import.meta.url), "utf8");
  await pool.query(migration.replaceAll('"public".', ""));
  await pool.query(await readFile(new URL("../../drizzle/migrations/0092_terminal_web_views.sql", import.meta.url), "utf8"));

  await pool.query(await readFile(new URL("../../drizzle/migrations/0093_terminal_browser_exec.sql", import.meta.url), "utf8"));
  await pool.query(await readFile(new URL("../../drizzle/migrations/0094_terminal_browser_handoff.sql", import.meta.url), "utf8"));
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

  await t.test("personal data requires the active turn and a reviewed grant for this terminal", async () => {
    const shell = await open("data");
    const read = async () => store.dataAuthority(await shell.input(), "contacts_search");
    assert.equal(await read(), null);
    const update = await start(shell);
    const [link] = await db.select().from(budMachineTable).where(eq(budMachineTable.budId, shell.budId));
    const key = { createdByUserId, budId: shell.budId, source: "contacts" };
    await db.insert(tables.dataSourceSettingTable).values({ createdByUserId, source: "contacts", enabled: true, changedBy: "web" });
    await db.insert(tables.agentDataGrantTable).values({ createdByUserId, updatedByUserId: createdByUserId, scopes: ["contacts.read"] });
    await db.insert(tables.budDataGrantTable).values({ ...key, version: 0, allowed: true });
    await assert.rejects(read(), { code: "data_permission_required" });
    await db.update(tables.budDataGrantTable).set({ version: 1 });
    await assert.rejects(read(), { code: "data_permission_required" });
    await db.insert(tables.budDataMachineTable).values({ ...key, machineId, grantId: link.grantId });
    assert.equal((await read())?.budId, shell.budId);
    await update({ status: "succeeded", reservesThread: false, workerId: null, leaseExpiresAt: null });
    assert.equal(await read(), null);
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
    assert.equal(replies.filter(row => row.type === "cli_result").length, 0);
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
    const automationId = ulid(), scopes = ["contacts.read"];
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
    await db.insert(tables.budDataGrantTable).values({ createdByUserId, budId: a.budId, source: "contacts", allowed: true, version: 0 });
    await db.insert(tables.dataSourceSettingTable).values({ createdByUserId, source: "contacts", enabled: true, changedBy: "web" }).onConflictDoNothing();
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
