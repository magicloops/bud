import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { config } from "../config.js";
import { db, pool as servicePool } from "../db/client.js";
import { getAuthorizedFileSession } from "../files/file-session.js";
import { FileRuntimeStream, registerFileRuntimeStream } from "../files/file-runtime.js";
import { getAuthorizedProxySession } from "../proxy/proxy-session.js";
import { getThreadWebViewForThread } from "../proxy/proxied-site.js";
import { threadMayUseMachine } from "./grants.js";
import { deleteBud, deleteMachine, removeGrant, resetRevokedStreams } from "./revocation.js";

const viewer = { userId: "owner", sessionId: null, email: null, authType: "cookie" } as const;

/**
 * One user, two Buds, one machine. Owning the machine does not change when a
 * Bud loses its grant, so a second-user 404 test would not cover this: the
 * viewer owns everything involved throughout.
 */
test("removing a grant ends what that Bud's threads hold on the machine, and nothing else", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname));
  const isolated = `revocation_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl, max: 2 });
  servicePool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  t.after(async () => {
    try { await admin.query(`drop schema if exists "${isolated}" cascade`); }
    finally { await admin.end(); await servicePool.end(); }
  });
  await admin.query(`create schema "${isolated}"`);
  for (const table of ["machine", "bud", "bud_machine", "thread", "terminal_session", "terminal_pending_close", "file_session",
    "proxy_session", "proxied_site", "proxied_site_viewer_session", "proxied_site_viewer_grant", "thread_web_view",
    "browser_resource", "browser_session", "browser_handoff", "browser_viewer_visit", "agent_invocation", "device_auth_flow",
    "audit_event"]) {
    await admin.query(`create table "${isolated}"."${table}" (like public."${table}" including all)`);
  }
  const q = (sql: string, params: unknown[] = []) => admin.query(sql.replaceAll("@", `"${isolated}".`), params);
  const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];

  const machine = "m_shared", spare = "m_spare";
  for (const id of [machine, spare]) {
    await q(`insert into @machine (machine_id, name, os, arch, created_by_user_id) values ($1, $1, 'test', 'test', 'owner')`, [id]);
  }
  await q(`insert into @proxied_site (proxied_site_id, machine_id, display_name, slug, endpoint_host, target_host, target_port,
    audit_correlation_id, expires_at, created_by_user_id) values ('site', $1, 'Site', 'site', 'site.example', 'localhost', 3000, 'a', now() + interval '1 day', 'owner')`, [machine]);

  /** A Bud granted the shared machine, with one thread holding one of everything on it. */
  const setup = async (name: string, isDefault = true) => {
    const bud = `bud_${name}`, thread = randomUUID();
    await q(`insert into @bud (bud_id, name, created_by_user_id) values ($1, $2, 'owner')`, [bud, name]);
    await q(`insert into @bud_machine (bud_id, machine_id, is_default, created_by_user_id) values ($1, $2, $3, 'owner')`, [bud, machine, isDefault]);
    await q(`insert into @thread (thread_id, bud_id, created_by_user_id) values ($1, $2, 'owner')`, [thread, bud]);
    await q(`insert into @terminal_session (session_id, thread_id, machine_id, state, handle, is_default, created_by_user_id)
      values ($1, $2, $3, 'ready', 't1', true, 'owner')`, [`sess_${name}`, thread, machine]);
    await q(`insert into @file_session (file_session_id, machine_id, thread_id, root_key, relative_path, max_bytes,
      audit_correlation_id, expires_at, created_by_user_id, active_stream_id)
      values ($1, $2, $3, 'workspace', 'a.txt', 1000, 'a', now() + interval '1 hour', 'owner', $4)`, [`file_${name}`, machine, thread, `stream_${name}`]);
    await q(`insert into @proxy_session (proxy_session_id, machine_id, thread_id, target_host, target_port,
      audit_correlation_id, expires_at, created_by_user_id) values ($1, $2, $3, 'localhost', 3000, 'a', now() + interval '1 hour', 'owner')`, [`proxy_${name}`, machine, thread]);
    await q(`insert into @thread_web_view (thread_id, machine_id, proxied_site_id, created_by_user_id) values ($1, $2, 'site', 'owner')`, [thread, machine]);
    await q(`insert into @browser_session (id, thread_id, bud_id, machine_id, created_by_user_id, generation, boot_id, browser_id)
      values ($1, $2, $3, $4, 'owner', 'g', 'b', 'managed')`, [`browser_${name}`, thread, bud, machine]);
    await q(`insert into @browser_viewer_visit (id, session_id, thread_id, bud_id, viewer_id, created_by_user_id, grant_hash,
      grant_expires_at, expires_at, absolute_expires_at) values ($1, $2, $3, $4, gen_random_uuid(), 'owner', $1,
      now() + interval '1 minute', now() + interval '1 minute', now() + interval '1 hour')`, [`visit_${name}`, `browser_${name}`, thread, bud]);
    return { bud, thread };
  };
  const a = await setup("a"), b = await setup("b");
  // A file session the owner opened on the machine directly, with no thread.
  await q(`insert into @file_session (file_session_id, machine_id, root_key, relative_path, max_bytes, audit_correlation_id,
    expires_at, created_by_user_id) values ('file_direct', $1, 'workspace', 'a.txt', 1000, 'a', now() + interval '1 hour', 'owner')`, [machine]);
  // A second machine on Bud A, to become its default when the first grant goes.
  await q(`insert into @bud_machine (bud_id, machine_id, is_default, created_by_user_id, created_at) values ($1, $2, false, 'owner', now() + interval '1 second')`, [a.bud, spare]);

  // A's file stream is attached: revocation must end it with an error, not let it drain.
  let cleaned = false;
  const stream = new FileRuntimeStream("stream_a", "op_a", () => { cleaned = true; });
  registerFileRuntimeStream(stream);
  let streamError: Error | null = null;
  stream.body.on("error", (error) => { streamError = error; });

  const state = async (name: string) => ({
    terminal: (await one(`select state, closed_at is not null as closed from @terminal_session where session_id = $1`, [`sess_${name}`])),
    pending: Number((await one(`select count(*) from @terminal_pending_close where session_id = $1`, [`sess_${name}`])).count),
    file: (await one(`select state, revoke_reason from @file_session where file_session_id = $1`, [`file_${name}`])),
    proxy: (await one(`select state, revoke_reason from @proxy_session where proxy_session_id = $1`, [`proxy_${name}`])),
    webViews: Number((await one(`select count(*) from @thread_web_view where thread_id = $1`, [name === "a" ? a.thread : b.thread])).count),
    browser: (await one(`select desired_state from @browser_session where id = $1`, [`browser_${name}`])).desired_state,
    visits: Number((await one(`select count(*) from @browser_viewer_visit where id = $1`, [`visit_${name}`])).count),
  });
  const untouched = { terminal: { state: "ready", closed: false }, pending: 0, file: { state: "ready", revoke_reason: null },
    proxy: { state: "ready", revoke_reason: null }, webViews: 1, browser: "open", visits: 1 };
  assert.deepEqual(await state("a"), untouched);

  // Another user cannot remove it; a grant that does not exist is reported as such.
  assert.equal(await db.transaction((tx) => removeGrant(tx, { owner: "intruder", budId: a.bud as never, machineId: machine as never })), null);
  assert.equal(await db.transaction((tx) => removeGrant(tx, { owner: "owner", budId: b.bud as never, machineId: spare as never })), null);
  assert.deepEqual(await state("a"), untouched);

  const effects = await db.transaction((tx) => removeGrant(tx, { owner: "owner", budId: a.bud as never, machineId: machine as never }));
  assert.ok(effects);
  assert.deepEqual(effects.terminals, [{ sessionId: "sess_a", machineId: machine }]);
  assert.deepEqual(effects.fileStreams, ["stream_a"]);

  // Everything A's thread held on the machine is ended, with the reason recorded...
  assert.deepEqual(await state("a"), { terminal: { state: "closed", closed: true }, pending: 1,
    file: { state: "revoked", revoke_reason: "grant_removed" }, proxy: { state: "revoked", revoke_reason: "grant_removed" },
    webViews: 0, browser: "closed", visits: 0 });
  // ...B's is exactly as it was...
  assert.deepEqual(await state("b"), untouched);
  // ...and so is what the owner opened on the machine without a thread.
  assert.equal((await one(`select state from @file_session where file_session_id = 'file_direct'`)).state, "ready");
  assert.equal((await getAuthorizedFileSession(viewer, "file_direct"))?.fileSessionId, "file_direct");

  // The grant is gone and the Bud's remaining machine became its default.
  assert.equal(await threadMayUseMachine(a.thread, machine as never), false);
  assert.deepEqual((await q(`select machine_id, is_default from @bud_machine where bud_id = $1`, [a.bud])).rows, [{ machine_id: spare, is_default: true }]);
  assert.equal(await threadMayUseMachine(b.thread, machine as never), true);

  // The attached stream ends with an explicit error once the caller finishes the revocation.
  assert.equal(streamError, null);
  resetRevokedStreams(effects);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(String((streamError as Error | null)?.message), /no longer has access/);
  assert.equal(cleaned, true);

  // The per-request recheck: even a session the sweep never touched fails once the grant is gone.
  await q(`update @file_session set state = 'ready', revoked_at = null where file_session_id = 'file_a'`);
  await q(`update @proxy_session set state = 'ready', revoked_at = null where proxy_session_id = 'proxy_a'`);
  assert.equal(await getAuthorizedFileSession(viewer, "file_a"), null);
  assert.equal(await getAuthorizedProxySession(viewer, "proxy_a"), null);
  assert.equal((await getAuthorizedFileSession(viewer, "file_b"))?.fileSessionId, "file_b");
  assert.equal((await getAuthorizedProxySession(viewer, "proxy_b"))?.proxySessionId, "proxy_b");
  assert.equal((await getThreadWebViewForThread({ viewer, threadId: b.thread }))?.site.proxiedSiteId, "site");

  // Adding the grant back revives nothing.
  await q(`insert into @bud_machine (bud_id, machine_id, is_default, created_by_user_id) values ($1, $2, false, 'owner')`, [a.bud, machine]);
  await q(`update @file_session set state = 'revoked', revoked_at = now() where file_session_id = 'file_a'`);
  const again = await state("a");
  assert.deepEqual([again.terminal.state, again.file.state, again.webViews, again.browser, again.visits], ["closed", "revoked", 0, "closed", 0]);

  // Deleting a machine removes every grant to it and ends what was held there. No Bud or thread is deleted,
  // and the row stays (a soft delete), so the threads keep their terminals' history.
  const machineEffects = await db.transaction((tx) => deleteMachine(tx, { owner: "owner", machineId: machine as never }));
  assert.ok(machineEffects);
  assert.deepEqual(machineEffects.terminals, [{ sessionId: "sess_b", machineId: machine }]);
  assert.equal((await state("b")).file.revoke_reason, "machine_deleted");
  assert.equal(Number((await one(`select count(*) from @bud_machine where machine_id = $1`, [machine])).count), 0);
  assert.ok((await one(`select deleted_at from @machine where machine_id = $1`, [machine])).deleted_at);
  assert.equal(Number((await one(`select count(*) from @terminal_session where machine_id = $1`, [machine])).count), 2);
  // What the owner opened with no thread ends too, and nothing is left to deliver to the machine.
  assert.equal((await one(`select revoke_reason from @file_session where file_session_id = 'file_direct'`)).revoke_reason, "machine_deleted");
  assert.equal(Number((await one(`select count(*) from @terminal_pending_close where machine_id = $1`, [machine])).count), 0);
  // A deleted machine cannot be deleted again.
  assert.equal(await db.transaction((tx) => deleteMachine(tx, { owner: "owner", machineId: machine as never })), null);
  assert.equal(Number((await one(`select count(*) from @bud where deleted_at is null`)).count), 2);
  assert.equal(Number((await one(`select count(*) from @thread where deleted_at is null`)).count), 2);
  assert.equal(await db.transaction((tx) => deleteMachine(tx, { owner: "intruder", machineId: spare as never })), null);

  // Deleting a Bud deletes its threads and its grants; the machine stays.
  await q(`insert into @terminal_session (session_id, thread_id, machine_id, state, handle, is_default, created_by_user_id)
    values ('sess_a2', $1, $2, 'ready', 't2', true, 'owner')`, [a.thread, spare]);
  assert.equal(await db.transaction((tx) => deleteBud(tx, { owner: "intruder", budId: a.bud as never })), null);
  const budEffects = await db.transaction((tx) => deleteBud(tx, { owner: "owner", budId: a.bud as never }));
  assert.ok(budEffects);
  assert.deepEqual(budEffects.terminals, [{ sessionId: "sess_a2", machineId: spare }]);
  assert.equal(Number((await one(`select count(*) from @terminal_pending_close where session_id = 'sess_a2'`)).count), 1);
  assert.ok((await one(`select deleted_at from @bud where bud_id = $1`, [a.bud])).deleted_at);
  assert.ok((await one(`select deleted_at from @thread where thread_id = $1`, [a.thread])).deleted_at);
  assert.equal(Number((await one(`select count(*) from @bud_machine where bud_id = $1`, [a.bud])).count), 0);
  assert.equal(Number((await one(`select count(*) from @machine where machine_id = $1`, [spare])).count), 1);
  assert.equal((await one(`select deleted_at from @bud where bud_id = $1`, [b.bud])).deleted_at, null);
  // A deleted Bud cannot be deleted again.
  assert.equal(await db.transaction((tx) => deleteBud(tx, { owner: "owner", budId: a.bud as never })), null);
});
