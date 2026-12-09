import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { config } from "../config.js";
import { BrowserControlRepository } from "./control-repository.js";
import { BrowserResourceRepository } from "./resource-repository.js";
import { budOfMachine, createPreSplitSchema } from "./pre-split-fixture.test-helper.js";

// Exercise the migrations against pre-change tables and use real row locks/CAS.
test("shared browser resource: owner, concurrent admission, private recovery, return and reset", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1"].includes(new URL(config.databaseUrl).hostname));
  const schema = `browser_resource_test_${randomUUID().replaceAll("-", "")}`;
  const database = new Pool({ connectionString: config.databaseUrl, max: 4, options: `-c search_path=${schema}` });
  t.after(async () => { await database.query(`drop schema ${schema} cascade`); await database.end(); });
  await createPreSplitSchema(database, schema, [
    { id: "machine", owner: "alice", tenant: "tenant" }, { id: "other", owner: "bob" },
  ]);
  const bud = await budOfMachine(database, "machine"), foreignBud = await budOfMachine(database, "other");
  const repo = new BrowserResourceRepository(database);
  await assert.rejects(repo.ensure("bob", "machine"), /not_found/);
  assert.equal(await repo.get("bob", "machine"), null);
  const opened = await Promise.all(Array.from({length:8}, () => repo.ensure("alice", "machine")));
  assert.equal(new Set(opened.map(r => r.id)).size, 1, "concurrent threads minted multiple profiles");
  let resource = opened[0];
  assert.equal(resource.tenant_id, "tenant");
  assert.equal(resource.created_by_user_id, "alice");
  const threadA = randomUUID(), threadB = randomUUID(), foreignThread = randomUUID();
  await database.query(`insert into thread(thread_id,bud_id,created_by_user_id) values($1,$4,'alice'),($2,$4,'alice'),($3,$5,'bob')`,
    [threadA,threadB,foreignThread,bud,foreignBud]);
  const foreignResource = await repo.ensure("bob", "other");
  await database.query(`insert into browser_session(id,thread_id,bud_id,machine_id,created_by_user_id,browser_id,generation,boot_id,state) values
    ('a',$1,$6,'machine','alice',$4,'gen','boot','ready'),('b',$2,$6,'machine','alice',$4,'gen','boot','ready'),
    ('foreign',$3,$7,'other','bob',$5,'gen','boot','ready')`, [threadA,threadB,foreignThread,resource.id,foreignResource.id,bud,foreignBud]);
  await assert.rejects(database.query("update browser_session set browser_id=$1 where id='foreign'", [resource.id]), /foreign key/);
  const control = new BrowserControlRepository(database);
  const prepare = async (owner: string, machine: string, session: string, revision: number,
    operation: "pause" | "acquire") => {
    await control.prepare(owner, session, "boot", revision, randomUUID(), {action:"control",operation},
      operation === "pause" ? "paused" : operation === "acquire" ? "human_private" : "resume_pending");
    return (await repo.get(owner,machine))!;
  };

  resource = await prepare("alice", "machine", "a", resource.revision, "pause");
  const racing = await Promise.allSettled([
    prepare("alice", "machine", "a", resource.revision, "acquire"),
    prepare("alice", "machine", "b", resource.revision, "acquire"),
  ]);
  assert.equal(racing.filter(r => r.status === "fulfilled").length, 1);
  resource = (await repo.get("alice", "machine"))!;
  assert.equal(resource.control_state, "human_private");
  assert.equal(resource.private_content, true);
  const controller = resource.control_session_id!;
  await control.grantOverride("alice",controller,resource.revision,"override","viewer","carrier",Date.now()+6000);
  await assert.rejects(control.renewOverride("bob",controller,"override","viewer","carrier"),/not_found/);
  await assert.rejects(control.renewOverride("alice",controller,"old","viewer","carrier"),/expired/);
  await assert.rejects(control.renewOverride("alice",controller,"override","other-viewer","carrier"),/expired/);
  await assert.rejects(control.renewOverride("alice",controller,"override","viewer","other-carrier"),/expired/);
  // Service-clock offsets cannot reject or enlarge a persisted renewal.
  const realNow = Date.now;
  for (const skew of [-30_000, 2, 30_000]) {
    const mockedNow = t.mock.method(Date, "now", () => realNow() + skew);
    try {
      await control.renewOverride("alice",controller,"override","viewer","carrier");
    } finally { mockedNow.mock.restore(); }
    const remaining = (await database.query(`select extract(epoch from (override_expires_at-clock_timestamp()))*1000 as ms
      from browser_resource where id=$1`, [resource.id])).rows[0].ms;
    assert.ok(Number(remaining)>0 && Number(remaining)<=6000);
  }
  await database.query("update browser_resource set override_expires_at=now()-interval '1 second' where id=$1", [resource.id]);
  await assert.rejects(control.renewOverride("alice",controller,"override","viewer","carrier"),/expired/);
  assert.equal((await repo.get("alice", "machine"))!.override_id,"override", "expired renewal must not replace the controller");
  const beforeRestart = resource;
  await new BrowserResourceRepository(database).recover();
  resource = (await repo.ensure("alice", "machine"));
  assert.equal(resource.id, beforeRestart.id);
  assert.equal(resource.control_state, "paused");
  assert.equal(resource.private_content, true, "restart cleared private intent");
  assert.equal(await repo.failControl(beforeRestart), false, "late failure changed recovered authority");
  assert.ok(resource.control_epoch > beforeRestart.control_epoch);
  await assert.rejects(repo.acknowledgeReturn(resource), /control_conflict/, "pause acknowledgement unlocked browser");
  const endingAfterRestart = await control.prepareEnd(await control.get("alice", controller), "boot");
  resource = endingAfterRestart.resource;
  await database.query(`insert into agent_invocation(id,thread_id,bud_id,created_by_user_id,status,cancel_requested_at) values
    ('ia',$1,$3,'alice','waiting_for_user',null),('ib',$2,$3,'alice','waiting_for_user',null),
    ('cancel',$2,$3,'alice','waiting_for_user',now()),('done',$1,$3,'alice','succeeded',null)`, [threadA,threadB,bud]);
  await database.query(`insert into browser_handoff(id,session_id,thread_id,bud_id,invocation_id,reason,kind,created_by_user_id) values
    ('ha','a',$1,$3,'ia','wait','agent','alice'),('hb','b',$2,$3,'ib','wait','agent','alice'),
    ('hc','b',$2,$3,'cancel','wait','agent','alice'),('hd','a',$1,$3,'done','wait','agent','alice')`, [threadA,threadB,bud]);
  // Associate only the help the human actually accepted. Untaken prompts remain pending.
  await database.query("update browser_handoff set override_id='override' where id<>'hb'");
  const returnReceipt = resource;
  resource = await repo.acknowledgeReturn(resource);
  assert.equal(resource.private_content, false);
  assert.equal(resource.control_state, "agent");
  const waits = (await database.query("select id,status,returned_by_user_id from browser_handoff order by id")).rows;
  assert.deepEqual(waits.map(r => [r.id,r.status]), [["ha","returned"],["hb","pending"],["hc","canceled"],["hd","canceled"]]);
  assert.ok(waits.every(r => r.returned_by_user_id === null));
  await assert.rejects(repo.acknowledgeReturn(returnReceipt), /revision_conflict/);

  // Confirmed runtime replacement uses the existing continuation rows, but
  // cannot impersonate a human return or revive canceled/completed work.
  resource=await prepare("alice", "machine","a",resource.revision,"pause");
  resource=await prepare("alice", "machine","a",resource.revision,"acquire");
  await control.grantOverride("alice","a",resource.revision,"override","viewer","carrier",Date.now()+6000);
  await database.query("update browser_handoff set status='pending',returned_by_user_id=null,resolved_at=null");
  await database.query("update browser_session set state='interrupted' where id='a'");
  await database.query("update browser_session set invocation_id='ia',invocation_fence=7 where id='a'");
  const recovery=await control.prepareEnsure("alice","a","new-boot",false);
  const binding=(await database.query("select invocation_id,invocation_fence from browser_session where id='a'")).rows[0];
  assert.equal(binding.invocation_id,null);
  assert.equal(binding.invocation_fence,null);
  assert.equal(recovery.session.boot_id,"new-boot");
  assert.notEqual(recovery.session.generation,"gen");
  await assert.rejects(control.prepareEnsure("bob","a","new-boot",false),/not_found/);
  await assert.rejects(repo.acknowledgeRecovery({...recovery.resource,profile_generation:99},recovery.session),/stale_acknowledgement/);
  resource=await repo.acknowledgeRecovery(recovery.resource,recovery.session);
  assert.equal(resource.private_content,false);
  assert.equal(resource.control_epoch,recovery.resource.control_epoch+1);
  assert.equal((await control.get("alice","a")).state,"ready");
  const resumed=(await database.query("select id,status,returned_by_user_id from browser_handoff order by id")).rows;
  assert.deepEqual(resumed.map(r=>[r.id,r.status]),[["ha","returned"],["hb","pending"],["hc","canceled"],["hd","canceled"]]);
  assert.ok(resumed.every(r=>r.returned_by_user_id===null));
  await assert.rejects(repo.acknowledgeRecovery(recovery.resource,recovery.session),/revision_conflict/);

  resource=await prepare("alice", "machine","a",resource.revision,"pause");
  resource=await prepare("alice", "machine","a",resource.revision,"acquire");
  await control.grantOverride("alice","a",resource.revision,"new-override","viewer","carrier",Date.now()+6000);
  assert.equal(await control.endOverride("alice","a","override","closed"),false);
  assert.equal((await repo.get("alice","machine"))!.override_id,"new-override");
  await control.endOverride("alice","a","new-override","closed");
  await database.query("update thread set deleted_at=now() where thread_id=$1",[threadA]);
  await database.query("update browser_session set closed_at=now(),desired_state='closed' where id='a'");
  const candidate=(await control.reconciliationCandidates())[0];
  assert.ok(candidate);
  const ending=await control.prepareEnd(candidate,"new-boot");
  const retry=await control.prepareEnd(candidate,"new-boot");
  assert.ok(retry.request.sequence>ending.request.sequence,"retries advance ordering");
  await assert.rejects(control.acknowledgeEnd(ending.resource),/revision_conflict/);
  await control.acknowledgeEnd(retry.resource);
  resource=(await repo.get("alice","machine"))!;
  assert.equal(resource.control_state,"agent");
  await database.query("update thread set deleted_at=null where thread_id=$1",[threadA]);
  await database.query("update browser_session set closed_at=null,desired_state='open' where id='a'");

  await assert.rejects(async () => repo.requestLifecycle("alice", "machine", resource.revision, "reset"), /confirmation_required/);
  const reset = await repo.requestLifecycle("alice", "machine", resource.revision, "reset", true);
  assert.equal(reset.desired_state, "reset_pending");
  await repo.recover();
  assert.equal((await repo.get("alice", "machine"))!.desired_state, "reset_pending", "offline reset reported complete");
  await assert.rejects(prepare("alice", "machine", "a", reset.revision, "pause"), /not_found/);
  await assert.rejects(repo.acknowledgeLifecycle({...reset,lifecycle_request_id:"wrong"}), /stale_acknowledgement/);
  resource = await repo.acknowledgeLifecycle(reset);
  assert.equal(resource.desired_state, "stopped");
  assert.equal(resource.profile_generation, reset.profile_generation + 1);
  assert.equal((await database.query("select count(*)::int n from browser_session where browser_id=$1 and closed_at is null", [resource.id])).rows[0].n, 0);
  await assert.rejects(repo.acknowledgeLifecycle(reset), /revision_conflict/);
  assert.equal((await database.query("select closed_at from browser_session where id='foreign'")).rows[0].closed_at, null);

  // A re-claim must retire before identity reuse; restoring the same owner later
  // gets a new opaque profile identity rather than another account's old data.
  // A grant ties a machine to its owner, so the machine cannot change hands
  // while a Bud still holds one.
  await assert.rejects(database.query("update machine set created_by_user_id='bob' where machine_id='machine'"), /bud_machine_machine_owner_fk/);
  assert.ok(await repo.get("alice", "machine"), "a refused owner change must not retire the profile");
  await database.query("delete from bud_machine where machine_id='machine'");
  await database.query("update machine set created_by_user_id='bob' where machine_id='machine'");
  assert.equal(await repo.get("alice", "machine"), null);
  const bob = await repo.ensure("bob", "machine");
  assert.notEqual(bob.id, resource.id);
  await database.query("update machine set created_by_user_id='alice' where machine_id='machine'");
  const alice = await repo.ensure("alice", "machine");
  assert.notEqual(alice.id, resource.id);
  assert.notEqual(alice.id, bob.id);
  assert.equal((await database.query("select count(*)::int n from browser_resource where machine_id='machine' and retired_at is null")).rows[0].n, 1);
});
