import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { config } from "../config.js";
import { pool as servicePool } from "../db/client.js";
import {
  getDefaultMachine,
  getDefaultMachineForThread,
  getDefaultMachineId,
  getThreadMachine,
  listGrantedMachines,
  threadMayUseMachine,
} from "./grants.js";

test("grant helper: a thread reaches a machine only through its Bud's grant, within one owner", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname));
  // The helpers default to the service pool, so point that pool at an isolated
  // schema (node runs each test file in its own process).
  const isolated = `machine_grants_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl, max: 2 });
  servicePool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  t.after(async () => {
    try { await admin.query(`drop schema if exists "${isolated}" cascade`); }
    finally { await admin.end(); await servicePool.end(); }
  });
  await admin.query(`create schema "${isolated}"`);
  // `like … including all` copies no foreign keys, so the fixtures below can
  // hold grant rows the real constraints refuse; the helpers must not honour them.
  for (const table of ["machine", "bud", "bud_machine", "thread"]) {
    await admin.query(`create table "${isolated}"."${table}" (like public."${table}" including all)`);
  }
  const q = (sql: string, params: unknown[] = []) => admin.query(sql.replaceAll("$S", `"${isolated}"`), params);

  let clock = Date.parse("2026-01-01T00:00:00.000Z");
  const newMachine = async (owner: string, name: string) => {
    const id = `m_${randomUUID()}`;
    await q(`insert into $S.machine (machine_id, name, os, arch, created_by_user_id) values ($1, $2, 'test', 'test', $3)`, [id, name, owner]);
    return id;
  };
  const newBud = async (owner: string) => {
    const id = `bud_${randomUUID()}`;
    await q(`insert into $S.bud (bud_id, name, created_by_user_id) values ($1, 'Fixture', $2)`, [id, owner]);
    return id;
  };
  // Grants are stamped a second apart so "oldest first" is deterministic.
  const grant = async (bud: string, machine: string, isDefault: boolean, stampedOwner: string) => {
    clock += 1000;
    await q(`insert into $S.bud_machine (bud_id, machine_id, is_default, created_by_user_id, created_at) values ($1, $2, $3, $4, $5)`,
      [bud, machine, isDefault, stampedOwner, new Date(clock)]);
  };
  const newThread = async (bud: string, owner: string) => {
    const id = randomUUID();
    await q(`insert into $S.thread (thread_id, bud_id, created_by_user_id) values ($1, $2, $3)`, [id, bud, owner]);
    return id;
  };

  const [alice, bob] = ["user-alice", "user-bob"];
  const laptop = await newMachine(alice, "laptop");
  const server = await newMachine(alice, "server");
  const spare = await newMachine(alice, "spare");
  const bobs = await newMachine(bob, "bobs");
  const bud = await newBud(alice);
  await grant(bud, server, false, alice);
  await grant(bud, laptop, true, alice);
  const thread = await newThread(bud, alice);

  // Granted: the machine row comes back, default or not.
  const granted = await getThreadMachine(thread, laptop);
  assert.deepEqual([granted?.machineId, granted?.name, granted?.createdByUserId], [laptop, "laptop", alice]);
  assert.equal((await getThreadMachine(thread, server))?.machineId, server);
  assert.equal(await threadMayUseMachine(thread, laptop), true);
  assert.equal(await threadMayUseMachine(thread, server), true);

  // Not granted: the owner's own machine is still out of reach without a grant.
  assert.equal(await getThreadMachine(thread, spare), null);
  assert.equal(await threadMayUseMachine(thread, spare), false);
  // Unknown machine, unknown thread.
  assert.equal(await threadMayUseMachine(thread, "m_missing"), false);
  assert.equal(await threadMayUseMachine(randomUUID(), laptop), false);

  // The default is the grant marked default, not the oldest; the list puts it first.
  assert.deepEqual((await listGrantedMachines(bud)).map((machine) => [machine.machineId, machine.isDefault]),
    [[laptop, true], [server, false]]);
  assert.equal((await getDefaultMachine(bud))?.machineId, laptop);
  assert.equal(await getDefaultMachineId(bud), laptop);
  const fallback = await getDefaultMachineForThread(thread);
  assert.deepEqual([fallback?.machineId, fallback?.isDefault], [laptop, true]);

  // Another owner's machine: no grant, and then a grant row that should never
  // exist (the real table's composite foreign keys refuse it). Neither hands it out.
  assert.equal(await threadMayUseMachine(thread, bobs), false);
  await grant(bud, bobs, false, alice);
  assert.equal(await getThreadMachine(thread, bobs), null);
  assert.equal(await threadMayUseMachine(thread, bobs), false);
  assert.deepEqual((await listGrantedMachines(bud)).map((machine) => machine.machineId), [laptop, server]);
  // Even marked default, a foreign machine is never the Bud's default.
  const strayBud = await newBud(alice);
  await grant(strayBud, bobs, true, alice);
  const strayThread = await newThread(strayBud, alice);
  assert.equal(await getDefaultMachine(strayBud), null);
  assert.equal(await getDefaultMachineForThread(strayThread), null);
  assert.equal(await threadMayUseMachine(strayThread, bobs), false);

  // Another owner's thread on this Bud (a row that should not exist either)
  // cannot use the Bud's machines: thread, Bud and machine must share an owner.
  const bobsThread = await newThread(bud, bob);
  assert.equal(await getThreadMachine(bobsThread, laptop), null);
  // ...and Bob's own Bud and thread do not reach Alice's machines.
  const bobsBud = await newBud(bob);
  await grant(bobsBud, bobs, true, bob);
  const bobsOwnThread = await newThread(bobsBud, bob);
  assert.equal(await threadMayUseMachine(bobsOwnThread, bobs), true);
  assert.equal(await threadMayUseMachine(bobsOwnThread, laptop), false);
  assert.equal((await getDefaultMachineForThread(bobsOwnThread))?.machineId, bobs);

  // No default: a Bud with no machine, and a Bud whose only grant is not marked default.
  const bareBud = await newBud(alice);
  const bareThread = await newThread(bareBud, alice);
  assert.deepEqual(await listGrantedMachines(bareBud), []);
  assert.equal(await getDefaultMachine(bareBud), null);
  assert.equal(await getDefaultMachineId(bareBud), null);
  assert.equal(await getDefaultMachineForThread(bareThread), null);
  assert.equal(await threadMayUseMachine(bareThread, laptop), false);
  const noDefaultBud = await newBud(alice);
  await grant(noDefaultBud, spare, false, alice);
  const noDefaultThread = await newThread(noDefaultBud, alice);
  assert.equal(await getDefaultMachineForThread(noDefaultThread), null);
  assert.equal(await getDefaultMachineId(noDefaultBud), null);
  // It can still use that machine when one is named.
  assert.equal(await threadMayUseMachine(noDefaultThread, spare), true);
  // An unknown thread has no default machine.
  assert.equal(await getDefaultMachineForThread(randomUUID()), null);

  // Removing the grant removes the access, and the default with it.
  await q(`delete from $S.bud_machine where bud_id = $1 and machine_id = $2`, [bud, laptop]);
  assert.equal(await threadMayUseMachine(thread, laptop), false);
  assert.equal(await threadMayUseMachine(thread, server), true);
  assert.equal(await getDefaultMachineForThread(thread), null);
  await q(`update $S.bud_machine set is_default = true where bud_id = $1 and machine_id = $2`, [bud, server]);
  assert.equal((await getDefaultMachineForThread(thread))?.machineId, server);

  // A deleted thread may use no machine.
  await q(`update $S.thread set deleted_at = now() where thread_id = $1`, [thread]);
  assert.equal(await getThreadMachine(thread, server), null);
  assert.equal(await threadMayUseMachine(thread, server), false);
});
