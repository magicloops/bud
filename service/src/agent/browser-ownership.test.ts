import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db, pool } from "../db/client.js";
import { config } from "../config.js";
import { BrowserCellExecutor, type BrowserAgentContext } from "./browser-tool-executor.js";

test("browser SQL authority rejects foreign scope, deletion and unclaim, including late reads", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(config.databaseUrl).hostname));
  t.after(() => pool.end());
  await db.transaction(async tx => {
    // Connection-private tables shadow the real names and disappear on commit.
    // No existing user, thread or browser record is touched.
    await tx.execute(sql`create temporary table bud (bud_id text primary key, created_by_user_id text) on commit drop`);
    await tx.execute(sql`create temporary table thread (thread_id uuid primary key, bud_id text, created_by_user_id text, deleted_at timestamptz) on commit drop`);
    const id = randomUUID();
    // The grant check reads whole machine rows, so these two copy the real columns.
    await tx.execute(sql`create temporary table machine (like public.machine including defaults) on commit drop`);
    await tx.execute(sql`create temporary table bud_machine (like public.bud_machine including defaults) on commit drop`);
    await tx.execute(sql`insert into bud values ('bud', 'alice'), ('other-bud', 'bob')`);
    await tx.execute(sql`insert into machine (machine_id, name, os, arch, created_by_user_id) values
      ('machine', 'Fixture', 'test', 'test', 'alice'), ('ungranted', 'Fixture', 'test', 'test', 'alice'), ('other-machine', 'Fixture', 'test', 'test', 'bob')`);
    await tx.execute(sql`insert into bud_machine (bud_id, machine_id, is_default, created_by_user_id) values
      ('bud', 'machine', true, 'alice'), ('other-bud', 'other-machine', true, 'bob')`);
    await tx.execute(sql`insert into thread values (${id}, 'bud', 'alice', null)`);
    // Keep the production authorization implementation, binding only its SQL
    // connection to this isolated transaction (no mocked query/results).
    const select = t.mock.method(db, "select", tx.select.bind(tx));
    try {
      const context: BrowserAgentContext = { threadId: id, budId: "bud", machineId: "machine", ownerUserId: "alice", turnId: "turn", signal: new AbortController().signal,
        cli: {requestId:"r",fingerprint:"f",dispatchId:"d",transportId:"t",codeHash:"h"} };
      let dispatched = 0;
      let removeDuringRead = false;
      const executor = new BrowserCellExecutor({
        available: async () => true,
        executeCell: async () => {
          dispatched++;
          if (removeDuringRead) await tx.execute(sql`update thread set deleted_at = now()`);
          return { ok: true, outcome: "completed", data: { evidence: "fixture" } };
        },
      });
      const observe = "await browser.tabs.list()";
      await assert.rejects(executor.execute({ ...context, cli: undefined }, observe), /browser_cli_required/);
      assert.equal((await executor.execute(context, observe)).ok, true);
      for (const invalid of [{ ownerUserId: "bob" }, { budId: "other-bud" }, { threadId: randomUUID() },
        // Alice's own machine without a grant, another user's machine, and a Bud with no machine.
        { machineId: "ungranted" }, { machineId: "other-machine" }, { machineId: null }]) {
        await assert.rejects(executor.execute({ ...context, ...invalid }, observe), /browser_not_found/);
      }
      assert.equal(dispatched, 1);
      await tx.execute(sql`update bud set created_by_user_id = null where bud_id = 'bud'`);
      await assert.rejects(executor.execute(context, observe), /browser_not_found/);
      await tx.execute(sql`update bud set created_by_user_id = 'alice' where bud_id = 'bud'`);
      // Revoking the grant withdraws the machine's browser; restoring it brings it back.
      await tx.execute(sql`delete from bud_machine where bud_id = 'bud'`);
      await assert.rejects(executor.execute(context, observe), /browser_not_found/);
      assert.equal(dispatched, 1);
      await tx.execute(sql`insert into bud_machine (bud_id, machine_id, is_default, created_by_user_id) values ('bud', 'machine', true, 'alice')`);
      removeDuringRead = true;
      await assert.rejects(executor.execute(context, observe), /browser_not_found/);
      assert.equal(dispatched, 2, "late evidence was withheld after dispatch");
      await assert.rejects(executor.available(context), /browser_not_found/);
      await assert.rejects(executor.execute(context, observe), /browser_not_found/);
      assert.equal(dispatched, 2, "deleted thread never dispatches another read");
    } finally { select.mock.restore(); }
  });
});
