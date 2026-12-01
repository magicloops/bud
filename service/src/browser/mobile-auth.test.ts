import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { config } from "../config.js";
import { BrowserControlRepository } from "./control-repository.js";
import { BrowserResourceRepository } from "./resource-repository.js";
import { BrowserMobileAuth, scopedBrowserOperation } from "./mobile-auth.js";
import { budOfMachine, createPreSplitSchema } from "./pre-split-fixture.test-helper.js";

test("mobile control scope excludes destructive and host-window operations", () => {
  for (const op of ["acquire", "renew", "release", "return"]) assert.ok(scopedBrowserOperation(op));
  for (const op of ["recover", "reopen", "close", "reset", "stop", "show_window", "hide_window", "unknown"]) assert.equal(scopedBrowserOperation(op), false);
});

test("mobile visit: one-use grant, persistent identity, owner/secret checks, expiry and revocation", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1"].includes(new URL(config.databaseUrl).hostname));
  const schema = `mobile_visit_test_${randomUUID().replaceAll("-", "")}`;
  const database = new Pool({ connectionString: config.databaseUrl, max: 4, options: `-c search_path=${schema}` });
  t.after(async () => { await database.query(`drop schema ${schema} cascade`); await database.end(); });
  await createPreSplitSchema(database, schema, [{ id: "machine", owner: "alice", tenant: "tenant" }]);
  const bud = await budOfMachine(database, "machine");
  const resource = await new BrowserResourceRepository(database).ensure("alice", "machine");
  const thread = randomUUID(), viewer = randomUUID();
  await database.query("insert into thread(thread_id,bud_id,created_by_user_id) values($1,$2,'alice')", [thread,bud]);
  await database.query(`insert into browser_session(id,thread_id,bud_id,machine_id,created_by_user_id,browser_id,generation,boot_id,state)
    values('session',$1,$3,'machine','alice',$2,'generation','boot','ready')`, [thread,resource.id,bud]);
  const session = await new BrowserControlRepository(database).get("alice", "session");
  const auth = new BrowserMobileAuth(database);
  const grant = await auth.mint(session, viewer);
  const raced = await Promise.all([auth.redeem(grant.grant), auth.redeem(grant.grant)]);
  assert.equal(raced.filter(Boolean).length, 1);
  const redeemed = raced.find(Boolean)!;
  assert.equal((await auth.resolve(redeemed.token))?.viewer_id, viewer);
  const restarted = new BrowserMobileAuth(database);
  assert.equal((await restarted.resolve(redeemed.token))?.id, grant.visit_id);
  assert.equal(await restarted.refresh("bob", grant.visit_id, grant.grant), false);
  assert.equal(await restarted.refresh("alice", grant.visit_id, "wrong"), false);
  assert.equal(await restarted.refresh("alice", grant.visit_id, grant.grant), true);
  await auth.revoke("bob", grant.visit_id);
  assert.ok(await auth.resolve(redeemed.token));
  await database.query("update browser_resource set retired_at=now() where id=$1", [resource.id]);
  assert.equal(await auth.resolve(redeemed.token), null);
  await database.query("update browser_resource set retired_at=null where id=$1", [resource.id]);
  await database.query("update browser_viewer_visit set expires_at=now()-interval '1 second' where id=$1", [grant.visit_id]);
  assert.equal(await auth.resolve(redeemed.token), null);
  assert.equal(await auth.refresh("alice", grant.visit_id, grant.grant), false, "expired visits cannot revive");
  const second = await auth.mint(session, viewer);
  const secondToken = (await auth.redeem(second.grant))!.token;
  await auth.revoke("alice", second.visit_id);
  assert.equal(await auth.resolve(secondToken), null);
  const capped = await auth.mint(session, viewer);
  const cappedToken = (await auth.redeem(capped.grant))!.token;
  await database.query("update browser_viewer_visit set absolute_expires_at=now()-interval '1 second' where id=$1", [capped.visit_id]);
  assert.equal(await auth.refresh("alice", capped.visit_id, capped.grant), false, "eight-hour cap cannot renew");
  assert.equal(await auth.resolve(cappedToken), null);
  const expired = await auth.mint(session, viewer);
  await database.query("update browser_viewer_visit set grant_expires_at=now()-interval '1 second' where id=$1", [expired.visit_id]);
  assert.equal(await auth.redeem(expired.grant), null);
  await auth.mint(session, viewer);
  assert.equal((await database.query("select id from browser_viewer_visit where id=$1", [expired.visit_id])).rowCount, 0,
    "mint cleans expired abandoned grants before their eight-hour cap");
  assert.equal((await database.query("select id from browser_viewer_visit where id=$1", [grant.visit_id])).rowCount, 0,
    "mint also cleans expired consumed visits");
});

test("a removed grant hides that Bud's workspace and voids its visit; another Bud on the machine keeps both", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1"].includes(new URL(config.databaseUrl).hostname));
  const schema = `browser_grant_test_${randomUUID().replaceAll("-", "")}`;
  const database = new Pool({ connectionString: config.databaseUrl, max: 4, options: `-c search_path=${schema}` });
  t.after(async () => { await database.query(`drop schema ${schema} cascade`); await database.end(); });
  await createPreSplitSchema(database, schema, [{ id: "machine", owner: "alice" }]);
  // Two Buds of one owner share the machine, and so its one browser.
  const revoked = await budOfMachine(database, "machine"), kept = "bud_kept";
  await database.query("insert into bud(bud_id,name,created_by_user_id) values($1,'Kept','alice')", [kept]);
  await database.query("insert into bud_machine(bud_id,machine_id,is_default,created_by_user_id) values($1,'machine',true,'alice')", [kept]);
  const resource = await new BrowserResourceRepository(database).ensure("alice", "machine");
  const controls = new BrowserControlRepository(database), auth = new BrowserMobileAuth(database);
  const open = async (id: string, bud: string) => {
    const thread = randomUUID();
    await database.query("insert into thread(thread_id,bud_id,created_by_user_id) values($1,$2,'alice')", [thread,bud]);
    await database.query(`insert into browser_session(id,thread_id,bud_id,machine_id,created_by_user_id,browser_id,generation,boot_id,state)
      values($1,$2,$3,'machine','alice',$4,'generation','boot','ready')`, [id,thread,bud,resource.id]);
    const grant = await auth.mint(await controls.get("alice", id), randomUUID());
    return { id, thread, token: (await auth.redeem(grant.grant))!.token };
  };
  const a = await open("revoked-session", revoked), b = await open("kept-session", kept);
  for (const workspace of [a, b]) {
    assert.deepEqual((await controls.list("alice", workspace.thread)).map(s => s.id), [workspace.id]);
    assert.equal((await auth.resolve(workspace.token))?.session_id, workspace.id);
  }
  await database.query("delete from bud_machine where bud_id=$1 and machine_id='machine'", [revoked]);
  assert.deepEqual(await controls.list("alice", a.thread), []);
  await assert.rejects(controls.get("alice", a.id), /browser_not_found/);
  assert.equal(await auth.resolve(a.token), null);
  assert.deepEqual((await controls.list("alice", b.thread)).map(s => s.id), [b.id]);
  assert.equal((await controls.get("alice", b.id)).bud_id, kept);
  assert.equal((await auth.resolve(b.token))?.session_id, b.id);
});
