import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { config } from "../../config.js";
import { pool as servicePool } from "../../db/client.js";
import { TerminalSessionManager } from "../terminal-session-manager.js";
import { listPendingCloses } from "./pending-close.js";

function createLogger() {
  return { info() {}, warn() {}, error() {} } as never;
}

/**
 * The offline case: a terminal closed while its machine is disconnected must
 * be refused at once, and its holder must still be killed once the machine is
 * back. This drives the real manager and store against PostgreSQL with a fake
 * transport standing in for the daemon connection.
 */
test("a terminal closed while its machine is offline is closed on the machine after it reconnects", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname));
  const isolated = `pending_close_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl, max: 2 });
  servicePool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  t.after(async () => {
    try { await admin.query(`drop schema if exists "${isolated}" cascade`); }
    finally { await admin.end(); await servicePool.end(); }
  });
  await admin.query(`create schema "${isolated}"`);
  for (const table of ["machine", "bud", "bud_machine", "thread", "terminal_session", "terminal_pending_close",
    "terminal_session_output", "terminal_command"]) {
    await admin.query(`create table "${isolated}"."${table}" (like public."${table}" including all)`);
  }
  const machine = `m_${randomUUID()}`;
  const otherMachine = `m_${randomUUID()}`;
  for (const id of [machine, otherMachine]) {
    await admin.query(`insert into "${isolated}".machine (machine_id, name, os, arch, created_by_user_id) values ($1, 'Fixture', 'test', 'test', 'owner')`, [id]);
  }
  const bud = `bud_${randomUUID()}`;
  await admin.query(`insert into "${isolated}".bud (bud_id, name, created_by_user_id) values ($1, 'Fixture Bud', 'owner')`, [bud]);
  await admin.query(`insert into "${isolated}".bud_machine (bud_id, machine_id, is_default, created_by_user_id) values ($1, $2, true, 'owner')`, [bud, machine]);
  const thread = randomUUID();
  await admin.query(`insert into "${isolated}".thread (thread_id, bud_id, created_by_user_id) values ($1, $2, 'owner')`, [thread, bud]);

  let online = false;
  const sent: Array<{ machineId: string; type: string; session_id: string; reason?: string }> = [];
  const manager = new TerminalSessionManager(createLogger(), { emit() {}, clearBuffer() {} } as never, {
    sendFrameToMachine(machineId: string, payload: Record<string, unknown>) {
      if (!online) return false;
      sent.push({ machineId, type: String(payload.type), session_id: String(payload.session_id), reason: payload.reason as string });
      return true;
    },
    isMachineOnline: () => online,
    getTransportStatus: () => ({ online }) as never,
  } as never);
  const closes = () => sent.filter((frame) => frame.type === "terminal_close");

  const opened = await manager.openTerminal({ threadId: thread, createdByUserId: "owner", mode: "default" });
  const sessionId = opened.session.sessionId;

  // The machine is offline. Closing still withdraws access immediately...
  await manager.closeSession(sessionId, "grant_removed");
  const closedRow = await manager.getSession(sessionId);
  // Thread routes and tools refuse a terminal whose row has `closedAt`.
  assert.equal(closedRow?.state, "closed");
  assert.ok(closedRow?.closedAt instanceof Date);
  assert.equal(await manager.getDefaultSessionForThread(thread), null);
  // ...nothing could be sent, and the close is owed.
  assert.deepEqual(closes(), []);
  const owed = await listPendingCloses(machine as never);
  assert.deepEqual(owed.map((row) => [row.sessionId, row.reason, row.attempts]), [[sessionId, "grant_removed", 0]]);

  // A new manager stands in for a restarted service: the debt is in the database, not in memory.
  const restarted = new TerminalSessionManager(createLogger(), { emit() {}, clearBuffer() {} } as never, {
    sendFrameToMachine(machineId: string, payload: Record<string, unknown>) {
      if (!online) return false;
      sent.push({ machineId, type: String(payload.type), session_id: String(payload.session_id), reason: payload.reason as string });
      return true;
    },
    isMachineOnline: () => online,
    getTransportStatus: () => ({ online }) as never,
  } as never);

  // The machine reconnects: the close is sent to it.
  online = true;
  await restarted.emitMachineOnlineForSessions(machine as never);
  assert.deepEqual(closes(), [{ machineId: machine, type: "terminal_close", session_id: sessionId, reason: "grant_removed" }]);
  assert.equal((await listPendingCloses(machine as never))[0]?.attempts, 1);

  // A daemon that cannot confirm says so; the close stays owed and is sent again next time.
  await restarted.handleTerminalStatus(machine as never, sessionId, { state: "close_failed", info: { error: "holder still running" } });
  assert.equal((await listPendingCloses(machine as never))[0]?.lastError, "holder still running");
  // A bare `closed` (a daemon without confirmed closes) proves nothing.
  await restarted.handleTerminalStatus(machine as never, sessionId, { state: "closed" });
  assert.equal((await listPendingCloses(machine as never)).length, 1);
  // Nor can another machine settle it.
  await restarted.handleTerminalStatus(otherMachine as never, sessionId, { state: "closed", info: { close_confirmed: true } });
  assert.equal((await listPendingCloses(machine as never)).length, 1);
  await restarted.emitMachineOnlineForSessions(machine as never);
  assert.equal(closes().length, 2);

  // Proof from the machine itself clears it, even though the terminal row is long closed.
  await restarted.handleTerminalStatus(machine as never, sessionId, { state: "closed", info: { close_confirmed: true } });
  assert.deepEqual(await listPendingCloses(machine as never), []);
  await restarted.emitMachineOnlineForSessions(machine as never);
  assert.equal(closes().length, 2, "a settled close is not sent again");

  // With the machine online, a close is sent at once and settled by the answer.
  const live = await restarted.openTerminal({ threadId: thread, createdByUserId: "owner", mode: "default" });
  await restarted.closeSession(live.session.sessionId, "user_closed");
  assert.equal(closes().at(-1)?.session_id, live.session.sessionId);
  // The row can vanish (its thread hard-deleted) before the answer arrives: the answer still settles the debt.
  await admin.query(`delete from "${isolated}".terminal_session where session_id = $1`, [live.session.sessionId]);
  await restarted.handleTerminalStatus(machine as never, live.session.sessionId, { state: "closed", info: { close_confirmed: true } });
  assert.deepEqual(await listPendingCloses(machine as never), []);
});
