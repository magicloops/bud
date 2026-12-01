import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { config } from "../../config.js";
import { pool as servicePool } from "../../db/client.js";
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
  for (const table of ["bud", "thread", "terminal_session"]) {
    await admin.query(`create table "${isolated}"."${table}" (like public."${table}" including all)`);
  }
  const budId = `bud-${randomUUID()}`;
  await admin.query(`insert into "${isolated}".bud (bud_id, name, os, arch, created_by_user_id) values ($1, 'Fixture', 'test', 'test', 'owner')`, [budId]);
  const newThread = async () => {
    const threadId = randomUUID();
    await admin.query(`insert into "${isolated}".thread (thread_id, bud_id, created_by_user_id, tenant_id) values ($1, $2, 'owner', 'fixture-tenant')`, [threadId, budId]);
    return threadId;
  };

  const store = new TerminalSessionStore(createLogger(), { isBudOnline: () => false, sendFrameToBud: () => false } as never);
  const base = (threadId: string) => ({ threadId, budId, createdByUserId: "owner" });

  // First use opens t1 as the default; asking again returns it.
  const threadId = await newThread();
  const first = await store.openTerminal({ ...base(threadId), mode: "default" });
  assert.deepEqual([first.created, first.session.handle, first.session.isDefault, first.session.tenantId], [true, "t1", true, "fixture-tenant"]);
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
});
