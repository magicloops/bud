import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { config } from "../../config.js";
import { pool as servicePool } from "../../db/client.js";
import { confirmPendingClose, listPendingCloses, notePendingCloseAttempt } from "./pending-close.js";
import { MAX_OPEN_TERMINALS_PER_THREAD, TerminalOpenError, TerminalSessionStore } from "./session-store.js";

function createLogger() {
  return { info() {}, warn() {}, error() {} } as never;
}

test("openTerminal: handles, default, cap, request keys and concurrent opens", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname));
  // The store uses the service pool, so point that pool at an isolated schema
  // (node runs each test file in its own process).
  const isolated = `terminal_store_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl, max: 2 });
  servicePool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  t.after(async () => {
    try { await admin.query(`drop schema if exists "${isolated}" cascade`); }
    finally { await admin.end(); await servicePool.end(); }
  });
  await admin.query(`create schema "${isolated}"`);
  for (const table of ["machine", "bud", "bud_machine", "thread", "terminal_session", "terminal_pending_close"]) {
    await admin.query(`create table "${isolated}"."${table}" (like public."${table}" including all)`);
  }
  const newMachine = async (owner = "owner") => {
    const id = `m_${randomUUID()}`;
    await admin.query(`insert into "${isolated}".machine (machine_id, name, os, arch, created_by_user_id) values ($1, 'Fixture', 'test', 'test', $2)`, [id, owner]);
    return id;
  };
  // A Bud for `owner`, granted `defaultMachine` as its default when one is given.
  const newBud = async (defaultMachine: string | null, owner = "owner") => {
    const id = `bud_${randomUUID()}`;
    await admin.query(`insert into "${isolated}".bud (bud_id, name, created_by_user_id) values ($1, 'Fixture Bud', $2)`, [id, owner]);
    if (defaultMachine) await grant(id, defaultMachine, true, owner);
    return id;
  };
  const grant = (bud: string, machine: string, isDefault: boolean, owner = "owner") => admin.query(
    `insert into "${isolated}".bud_machine (bud_id, machine_id, is_default, created_by_user_id) values ($1, $2, $3, $4)`,
    [bud, machine, isDefault, owner]);
  const newThread = async (bud = budId) => {
    const threadId = randomUUID();
    await admin.query(`insert into "${isolated}".thread (thread_id, bud_id, created_by_user_id, tenant_id) values ($1, $2, 'owner', 'fixture-tenant')`, [threadId, bud]);
    return threadId;
  };
  const machineId = await newMachine();
  const budId = await newBud(machineId);

  const store = new TerminalSessionStore(createLogger(), { isMachineOnline: () => false, sendFrameToMachine: () => false } as never);
  // No machine named: every open below lands on the Bud's default machine.
  const base = (threadId: string) => ({ threadId, createdByUserId: "owner" });

  // First use opens t1 as the default; asking again returns it.
  const threadId = await newThread();
  const first = await store.openTerminal({ ...base(threadId), mode: "default" });
  assert.deepEqual([first.created, first.session.handle, first.session.isDefault, first.session.tenantId], [true, "t1", true, "fixture-tenant"]);
  assert.equal(first.session.machineId, machineId, "with no machine named, the Bud's default machine is used");
  const again = await store.openTerminal({ ...base(threadId), mode: "default" });
  assert.deepEqual([again.created, again.session.sessionId], [false, first.session.sessionId]);

  // An explicit open adds another terminal with its own handle, cwd and label.
  const second = await store.openTerminal({ ...base(threadId), mode: "explicit", cwd: "/srv/app", label: "dev server", requestKey: "k1" });
  assert.deepEqual([second.created, second.session.handle, second.session.isDefault, second.session.cwd, second.session.label],
    [true, "t2", false, "/srv/app", "dev server"]);
  // A retry with the same key returns the same terminal instead of opening a third.
  const retry = await store.openTerminal({ ...base(threadId), mode: "explicit", requestKey: "k1" });
  assert.deepEqual([retry.created, retry.session.sessionId], [false, second.session.sessionId]);
  assert.deepEqual((await store.listSessionsForThread(threadId)).map((s) => s.handle), ["t1", "t2"]);
  assert.equal((await store.getSessionByHandle(threadId, "t2"))?.sessionId, second.session.sessionId);
  assert.equal((await store.getDefaultSessionForThread(threadId))?.sessionId, first.session.sessionId);

  // Closing the default promotes the oldest remaining terminal; its handle is never reused.
  await store.markClosed(first.session.sessionId);
  assert.equal(await store.getSessionByHandle(threadId, "t1"), null);
  assert.equal((await store.getDefaultSessionForThread(threadId))?.handle, "t2");
  const third = await store.openTerminal({ ...base(threadId), mode: "explicit" });
  assert.deepEqual([third.session.handle, third.session.isDefault], ["t3", false]);
  // A daemon-announced close goes through the same promotion.
  await store.updateStatus(second.session.sessionId, { state: "closed" });
  assert.equal((await store.getDefaultSessionForThread(threadId))?.handle, "t3");
  // Closing the last one leaves the thread with no terminal; the next first use opens t4.
  await store.markClosed(third.session.sessionId);
  assert.equal(await store.getDefaultSessionForThread(threadId), null);
  const reopened = await store.openTerminal({ ...base(threadId), mode: "default" });
  assert.deepEqual([reopened.session.handle, reopened.session.isDefault], ["t4", true]);

  // Two first uses at once produce exactly one terminal, which is the default.
  const racing = await newThread();
  const both = await Promise.all([store.openTerminal({ ...base(racing), mode: "default" }), store.openTerminal({ ...base(racing), mode: "default" })]);
  assert.equal(new Set(both.map((r) => r.session.sessionId)).size, 1);
  assert.equal(both.filter((r) => r.created).length, 1);
  assert.equal((await store.listSessionsForThread(racing)).filter((s) => s.isDefault).length, 1);

  // The cap: with one slot left, two opens race for it and exactly one wins.
  const capped = await newThread();
  for (let i = 0; i < MAX_OPEN_TERMINALS_PER_THREAD - 1; i += 1) {
    await store.openTerminal({ ...base(capped), mode: "explicit" });
  }
  const lastSlot = await Promise.allSettled([
    store.openTerminal({ ...base(capped), mode: "explicit", requestKey: "rest" }),
    store.openTerminal({ ...base(capped), mode: "explicit", requestKey: "tool" }),
  ]);
  const won = lastSlot.filter((r) => r.status === "fulfilled");
  const lost = lastSlot.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.deepEqual([won.length, lost.length], [1, 1]);
  assert.ok(lost[0].reason instanceof TerminalOpenError);
  assert.equal(lost[0].reason.code, "terminal_limit_reached");
  assert.equal(lost[0].reason.openHandles.length, MAX_OPEN_TERMINALS_PER_THREAD);
  const live = await store.listSessionsForThread(capped);
  assert.equal(live.length, MAX_OPEN_TERMINALS_PER_THREAD);
  assert.equal(new Set(live.map((s) => s.handle)).size, MAX_OPEN_TERMINALS_PER_THREAD, "handles are distinct");
  assert.equal(live.filter((s) => s.isDefault).length, 1);
  // At the cap, the winner's key still returns its terminal (a retry is not a new open).
  const wonKey = live.at(-1)!;
  const replay = await store.openTerminal({ ...base(capped), mode: "explicit", requestKey: (await admin.query(
    `select open_request_key from "${isolated}".terminal_session where session_id = $1`, [wonKey.sessionId])).rows[0].open_request_key });
  assert.deepEqual([replay.created, replay.session.sessionId], [false, wonKey.sessionId]);
  // First use still works at the cap: it returns the existing default.
  assert.equal((await store.openTerminal({ ...base(capped), mode: "default" })).created, false);

  await assert.rejects(store.openTerminal({ ...base(randomUUID()), mode: "default" }), /thread_not_found/);

  const rejectsWith = async (promise: Promise<unknown>, code: string) => {
    await assert.rejects(promise, (error: unknown) => error instanceof TerminalOpenError && error.code === code);
  };
  const sessionCount = async (thread: string) => Number((await admin.query(
    `select count(*) from "${isolated}".terminal_session where thread_id = $1`, [thread])).rows[0].count);

  // Two granted machines: the default is used unless the other is named.
  const otherMachine = await newMachine();
  await grant(budId, otherMachine, false);
  const twoMachines = await newThread();
  const onDefault = await store.openTerminal({ ...base(twoMachines), mode: "default" });
  assert.equal(onDefault.session.machineId, machineId);
  const onNamed = await store.openTerminal({ ...base(twoMachines), machineId: otherMachine, mode: "explicit" });
  assert.deepEqual([onNamed.session.machineId, onNamed.session.handle], [otherMachine, "t2"]);

  // Naming a machine the Bud holds no grant to is refused and opens nothing,
  // whether the machine is the owner's own or somebody else's.
  const ungranted = await newMachine();
  const foreign = await newMachine("intruder");
  const refused = await newThread();
  await rejectsWith(store.openTerminal({ ...base(refused), machineId: ungranted, mode: "default" }), "machine_not_granted");
  await rejectsWith(store.openTerminal({ ...base(refused), machineId: ungranted, mode: "explicit" }), "machine_not_granted");
  await rejectsWith(store.openTerminal({ ...base(refused), machineId: foreign, mode: "explicit" }), "machine_not_granted");
  assert.equal(await sessionCount(refused), 0);
  // A grant row pointing at another owner's machine does not hand it out.
  await grant(budId, foreign, false);
  await rejectsWith(store.openTerminal({ ...base(refused), machineId: foreign, mode: "explicit" }), "machine_not_granted");
  assert.equal(await sessionCount(refused), 0);

  // A Bud with no machine granted: nothing to default to.
  const bare = await newThread(await newBud(null));
  await rejectsWith(store.openTerminal({ ...base(bare), mode: "default" }), "no_machine");
  await rejectsWith(store.openTerminal({ ...base(bare), mode: "explicit" }), "no_machine");
  assert.equal(await sessionCount(bare), 0);
  // A Bud whose only grant is not marked default has no default machine either.
  const noDefaultBud = await newBud(null);
  await grant(noDefaultBud, machineId, false);
  const noDefault = await newThread(noDefaultBud);
  await rejectsWith(store.openTerminal({ ...base(noDefault), mode: "default" }), "no_machine");
  const named = await store.openTerminal({ ...base(noDefault), machineId, mode: "default" });
  assert.equal(named.session.machineId, machineId);

  // Closing a terminal withdraws access and, in the same transaction, records
  // that its holder still has to be killed on the machine.
  const pendingFor = async (session: string) => (await admin.query(
    `select machine_id, reason from "${isolated}".terminal_pending_close where session_id = $1`, [session])).rows;
  const owed = await newThread();
  const closing = await store.openTerminal({ ...base(owed), mode: "default" });
  assert.deepEqual(await pendingFor(closing.session.sessionId), []);
  await store.markClosed(closing.session.sessionId, { reason: "grant_removed" });
  assert.deepEqual(await pendingFor(closing.session.sessionId), [{ machine_id: closing.session.machineId, reason: "grant_removed" }]);
  assert.equal((await store.getSession(closing.session.sessionId))?.state, "closed");

  // The daemon's answer settles it. A bare `closed` proves nothing; `close_failed` keeps it.
  assert.equal((await listPendingCloses(closing.session.machineId as never)).some((row) => row.sessionId === closing.session.sessionId), true);
  await notePendingCloseAttempt(closing.session.machineId as never, closing.session.sessionId, "holder still running");
  assert.equal((await listPendingCloses(closing.session.machineId as never)).find((row) => row.sessionId === closing.session.sessionId)?.lastError, "holder still running");
  // Another machine cannot settle it.
  assert.equal(await confirmPendingClose(otherMachine as never, closing.session.sessionId), false);
  assert.equal((await pendingFor(closing.session.sessionId)).length, 1);
  assert.equal(await confirmPendingClose(closing.session.machineId as never, closing.session.sessionId), true);
  assert.deepEqual(await pendingFor(closing.session.sessionId), []);
  // Marking the already closed row again does not queue the close a second time.
  await store.markClosed(closing.session.sessionId, { reason: "again" });
  assert.deepEqual(await pendingFor(closing.session.sessionId), []);

  // A close the daemon reports with proof that the holder is gone owes nothing.
  const proven = await store.openTerminal({ ...base(owed), mode: "default" });
  await store.updateStatus(proven.session.sessionId, { state: "closed", info: { close_confirmed: true } });
  assert.deepEqual(await pendingFor(proven.session.sessionId), []);
  // One it merely announces (the shell exited) still does.
  const announced = await store.openTerminal({ ...base(owed), mode: "default" });
  await store.updateStatus(announced.session.sessionId, { state: "closed" });
  assert.equal((await pendingFor(announced.session.sessionId)).length, 1);

  // The pending close outlives the terminal row, its thread and its Bud.
  await admin.query(`delete from "${isolated}".terminal_session where session_id = $1`, [announced.session.sessionId]);
  await admin.query(`delete from "${isolated}".thread where thread_id = $1`, [owed]);
  assert.equal((await pendingFor(announced.session.sessionId)).length, 1);

  // --- Lost terminals: the holder is gone, the row stays open. ---
  const frames: Array<Record<string, unknown>> = [];
  let online = true;
  const lostStore = new TerminalSessionStore(createLogger(), {
    isMachineOnline: () => online,
    sendFrameToMachine: (_machine: string, frame: Record<string, unknown>) => { frames.push(frame); return online; },
  } as never);
  const lostThread = await newThread();
  const term = (await lostStore.openTerminal({ ...base(lostThread), mode: "default" })).session;

  // A terminal that has never had a shell is started; `started_at` says it has one.
  assert.deepEqual(await lostStore.ensureSession(term.sessionId), { ok: true, resumed: false, created: true });
  assert.equal(frames.at(-1)?.mode, "start");
  assert.deepEqual(await lostStore.listStartedSessionIdsForMachine(machineId as never).then((ids) => ids.includes(term.sessionId)), false);
  await lostStore.updateStatus(term.sessionId, { state: "ready", info: { cwd: "/srv/app" } });
  assert.equal((await lostStore.listStartedSessionIdsForMachine(machineId as never)).includes(term.sessionId), true);

  // After a disconnect it is only ever attached to, never started again.
  await lostStore.suspendSessionsForMachine(machineId as never);
  await lostStore.ensureSession(term.sessionId, { resumeFromOffset: 900 });
  assert.deepEqual([frames.at(-1)?.mode, frames.at(-1)?.resume_from_offset], ["attach", 900]);

  // Lost: open, same handle, still the default, still counted, not ensurable.
  assert.equal(await lostStore.markLost(term.sessionId, "machine_restarted"), true);
  assert.equal(await lostStore.markLost(term.sessionId, "holder_gone"), false, "already lost: nothing changes");
  const lostRow = (await lostStore.getSession(term.sessionId))!;
  assert.deepEqual([lostRow.state, lostRow.lostReason, lostRow.closedAt, lostRow.handle, lostRow.isDefault],
    ["lost", "machine_restarted", null, "t1", true]);
  assert.ok(lostRow.lostAt instanceof Date);
  assert.equal((await lostStore.getSessionByHandle(lostThread, "t1"))?.sessionId, term.sessionId);
  assert.equal((await lostStore.listSessionsForThread(lostThread)).length, 1);
  const sentBefore = frames.length;
  assert.deepEqual(await lostStore.ensureSession(term.sessionId), { ok: false, resumed: false, error: "terminal_lost" });
  assert.equal(frames.length, sentBefore, "nothing is sent for a lost terminal");
  // A reconnect does not ask about it again, and going offline does not un-lose it.
  assert.equal((await lostStore.listStartedSessionIdsForMachine(machineId as never)).includes(term.sessionId), false);
  await lostStore.suspendSessionsForMachine(machineId as never);
  assert.equal((await lostStore.getSession(term.sessionId))?.state, "lost");

  // Restart: only from lost, once; the next ensure is a start in the last directory.
  const restarting = (await lostStore.beginRestart(term.sessionId))!;
  assert.deepEqual([restarting.state, restarting.lostAt, restarting.lostReason, restarting.startedAt, restarting.cwd],
    ["pending", null, null, null, "/srv/app"]);
  assert.equal(await lostStore.beginRestart(term.sessionId), null, "a second restart finds it no longer lost");
  await lostStore.ensureSession(term.sessionId, { resumeFromOffset: 900 });
  assert.deepEqual([frames.at(-1)?.mode, (frames.at(-1)?.config as { cwd?: string }).cwd, frames.at(-1)?.resume_from_offset],
    ["start", "/srv/app", 900]);
  await lostStore.updateStatus(term.sessionId, { state: "ready" });
  assert.equal((await lostStore.getSession(term.sessionId))?.state, "ready");

  // A late `lost` that crosses the restart is undone by the shell reporting ready.
  await lostStore.markLost(term.sessionId, "holder_gone");
  await lostStore.updateStatus(term.sessionId, { state: "ready" });
  const recovered = (await lostStore.getSession(term.sessionId))!;
  assert.deepEqual([recovered.state, recovered.lostAt, recovered.lostReason], ["ready", null, null]);

  // A closed terminal is never marked lost; closing a lost one clears the mark.
  await lostStore.markLost(term.sessionId, "holder_gone");
  await lostStore.markClosed(term.sessionId, { reason: "user_closed" });
  const closedRow = (await lostStore.getSession(term.sessionId))!;
  assert.deepEqual([closedRow.state, closedRow.lostAt, closedRow.lostReason], ["closed", null, null]);
  assert.equal(await lostStore.markLost(term.sessionId, "holder_gone"), false);
  assert.equal(await lostStore.beginRestart(term.sessionId), null);
  online = false;
});
