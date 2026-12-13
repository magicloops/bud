import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { config, PROTO_VERSION } from "../config.js";
import { db, pool } from "../db/client.js";
import { auditEventTable, budMachineTable, budTable, machineTable, terminalSessionTable, threadTable } from "../db/schema.js";
import { decodeGrpcLegacyJsonEnvelope, encodeGrpcLegacyJsonEnvelope } from "../grpc/envelope-codec.js";
import { decodeBudEnvelopePayloadCase, decodeBudFrame, encodeBudFrame } from "../proto/wire.js";
import { TerminalCli } from "./terminal-cli.js";

const frame = (type: string) => ({
  type, id: ulid(), ts: Date.now(), proto: PROTO_VERSION, ext: {}, cli_version: 1,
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

test("CLI context checks connection, attachment, machine, owner and grant on every request", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(config.databaseUrl).hostname));
  const schema = "cli_" + randomUUID().replaceAll("-", "");
  pool.on("connect", client => { void client.query(`set search_path to "${schema}"`); });
  await pool.query(`create schema "${schema}"`);
  t.after(async () => {
    try { await pool.query(`drop schema "${schema}" cascade`); }
    finally { await pool.end(); }
  });
  for (const name of ["machine", "bud", "bud_machine", "thread", "terminal_session", "audit_event"]) {
    await pool.query(`create table "${name}" (like public."${name}" including all)`);
  }

  const createdByUserId = "owner", machineId = "machine", tenantId = "tenant";
  await db.insert(machineTable).values({ machineId, createdByUserId, name: "Test", os: "test", arch: "test" });
  const cli = new TerminalCli();
  const replies: Record<string, unknown>[] = [];
  let connected = true;
  const channel = { machineId, current: () => connected,
    send: async (type: string, body: Record<string, unknown>) => { replies.push({ type, ...body }); } };
  for (const budId of ["first", "second"]) {
    const threadId = randomUUID();
    await db.insert(budTable).values({ budId, createdByUserId, name: budId, originMachineId: machineId });
    await db.insert(budMachineTable).values({ budId, machineId, createdByUserId, isDefault: true });
    await db.insert(threadTable).values({ threadId, budId, createdByUserId });
    const req = { ...frame("cli_request"), operation: "context", deadline_ms: Date.now() + 5000 };
    const { session_id, binding_id } = req;
    await db.insert(terminalSessionTable).values({
      sessionId: session_id, machineId, threadId, handle: "t1", state: "active", createdByUserId, tenantId,
    });
    const ready = { session_id, state: "ready", info: { cli_binding_id: binding_id } };
    await cli.receive(channel, req);
    assert.equal(replies.length, 0);
    await cli.status(channel, ready);
    assert.equal(replies.pop()?.type, "cli_bound");
    for (const changes of [{ operation: "web_view.open" }, { owner: "other" }, { thread_id: threadId },
      { binding_id: ulid() }, { deadline_ms: Date.now() - 1 }, { cli_version: 2 }]) {
      await cli.receive(channel, { ...req, ...changes });
    }
    assert.equal(replies.length, 0);
    await cli.receive(channel, req);
    assert.deepEqual(replies.pop()?.result, { machine: "Test", terminal: "t1", available: true });
    await cli.receive(channel, req);
    assert.equal(replies.pop()?.code, "DENIED");
    const next = () => ({ ...req, request_id: ulid() });
    const batch = Array.from({ length: 8 }, next);
    const active = batch.map(input => cli.receive(channel, input));
    const stop = batch.map(input => cli.receive(channel, {
      ...frame("cli_cancel"), session_id, binding_id, request_id: input.request_id,
    }));
    await cli.receive(channel, next());
    assert.equal(replies.pop()?.code, "UNAVAILABLE");
    await Promise.all([...active, ...stop]);
    assert.equal(replies.length, 0);
    const canceled = next();
    const running = cli.receive(channel, canceled);
    await cli.receive(channel, { ...frame("cli_cancel"), session_id, binding_id, request_id: canceled.request_id });
    await running;
    const disconnected = cli.receive(channel, next());
    connected = false;
    await disconnected;
    connected = true;
    assert.equal(replies.length, 0);
    await cli.receive({ ...channel, machineId: "other" }, next());
    assert.equal(replies.pop()?.code, "DENIED");
    const where = eq(terminalSessionTable.sessionId, session_id);
    for (const changes of [{ createdByUserId: "another" }, { createdByUserId, state: "lost" },
      { state: "closed", closedAt: new Date() }]) {
      await db.update(terminalSessionTable).set(changes).where(where);
      await cli.receive(channel, next());
      assert.equal(replies.pop()?.code, "DENIED");
    }
    await db.update(terminalSessionTable).set({ state: "ready", closedAt: null }).where(where);
    await db.delete(budMachineTable).where(eq(budMachineTable.budId, budId));
    await cli.receive(channel, next());
    assert.equal(replies.pop()?.code, "DENIED");
    await cli.status(channel, { ...ready, state: "lost" });
    await cli.receive(channel, next());
    assert.equal(replies.length, 0);
    const audits = await db.select().from(auditEventTable);
    const audit = audits.find(row => row.eventData.request_id === req.request_id);
    assert.equal(audit?.createdByUserId, createdByUserId);
    assert.equal(audit?.tenantId, tenantId);
    assert.deepEqual(audit?.eventData, { session_id, thread_id: threadId, binding_id, request_id: req.request_id });
  }
  assert.equal((await db.select().from(auditEventTable)).length, 2);
});
