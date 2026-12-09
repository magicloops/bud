import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { invocationTimingTransaction } from "../agent/invocation-timing.js";
import { getAuthorizedMachine } from "../auth/session.js";
import { config } from "../config.js";
import { db, pool as servicePool } from "../db/client.js";
import { resolveConnectedMachineName } from "../machine-name.js";
import { BudConnection } from "../ws/bud-connection.js";
import { listGrantedMachines, threadMayUseMachine } from "./grants.js";
import { deleteMachine } from "./revocation.js";

const viewer = { userId: "owner", sessionId: null, email: null, authType: "cookie" } as const;
const local = () => ["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname);

/**
 * Removing a machine is a soft delete. The machine here holds one of everything
 * the delete must end, and a terminal whose history must survive it.
 */
test("deleting a machine ends every way to reach it, keeps its history, and frees it to be added again", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(local());
  const isolated = `machine_delete_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl, max: 2 });
  servicePool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  t.after(async () => {
    try { await admin.query(`drop schema if exists "${isolated}" cascade`); }
    finally { await admin.end(); await servicePool.end(); }
  });
  await admin.query(`create schema "${isolated}"`);
  // Every table, so the turn cancel and thread-wait delivery find what they read.
  const tables = (await admin.query<{ tablename: string }>(`select tablename from pg_tables where schemaname = 'public'`)).rows;
  for (const { tablename } of tables) {
    await admin.query(`create table "${isolated}"."${tablename}" (like public."${tablename}" including all)`);
  }
  const q = (sql: string, params: unknown[] = []) => admin.query(sql.replaceAll("@", `"${isolated}".`), params);
  const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];

  const machine = "m_gone", bud = "bud_a", thread = randomUUID();
  await q(`insert into @machine (machine_id, installation_id, name, os, arch, status, device_secret, created_by_user_id)
    values ($1, 'inst_1', 'laptop', 'darwin', 'arm64', 'online', 'secret', 'owner')`, [machine]);
  await q(`insert into @bud (bud_id, name, created_by_user_id) values ($1, 'A', 'owner')`, [bud]);
  await q(`insert into @bud_machine (bud_id, machine_id, is_default, created_by_user_id) values ($1, $2, true, 'owner')`, [bud, machine]);
  await q(`insert into @thread (thread_id, bud_id, created_by_user_id) values ($1, $2, 'owner')`, [thread, bud]);
  // A terminal with output: the history the thread keeps.
  await q(`insert into @terminal_session (session_id, thread_id, machine_id, state, handle, is_default, created_by_user_id)
    values ('sess_1', $1, $2, 'ready', 't1', true, 'owner')`, [thread, machine]);
  await q(`insert into @terminal_session_output (session_id, byte_offset, data) values ('sess_1', 0, convert_to('hello', 'UTF8'))`);
  // A web view served from the machine, with a viewer session and an unused viewer grant.
  await q(`insert into @proxied_site (proxied_site_id, machine_id, display_name, slug, endpoint_host, target_host, target_port,
    audit_correlation_id, expires_at, created_by_user_id)
    values ('site', $1, 'Site', 'site', 'site.example', 'localhost', 3000, 'a', now() + interval '1 day', 'owner')`, [machine]);
  await q(`insert into @proxied_site_viewer_session (viewer_session_id, proxied_site_id, machine_id, user_id, token_hash, expires_at)
    values ('viewer', 'site', $1, 'owner', 'hash', now() + interval '1 hour')`, [machine]);
  await q(`insert into @proxied_site_viewer_grant (viewer_grant_id, proxied_site_id, machine_id, user_id, grant_hash, redirect_path, expires_at)
    values ('grant', 'site', $1, 'owner', 'hash', '/', now() + interval '1 minute')`, [machine]);
  // A file session the owner opened directly, which no grant covers.
  await q(`insert into @file_session (file_session_id, machine_id, root_key, relative_path, max_bytes, audit_correlation_id,
    expires_at, created_by_user_id) values ('file_direct', $1, 'workspace', 'a.txt', 1000, 'a', now() + interval '1 hour', 'owner')`, [machine]);
  // The machine's browser, with a turn parked on a handoff to the user.
  await q(`insert into @browser_resource (id, machine_id, created_by_user_id) values ('managed_1', $1, 'owner')`, [machine]);
  await q(`insert into @browser_session (id, thread_id, bud_id, machine_id, created_by_user_id, generation, boot_id, browser_id)
    values ('browser_1', $1, $2, $3, 'owner', 'g', 'b', 'managed_1')`, [thread, bud, machine]);
  await q(`insert into @agent_invocation (id, thread_id, bud_id, turn_id, created_by_user_id, idempotency_key, input_message_id,
    model, origin, reasoning_effort, status) values ('inv_1', $1, $2, 'turn_1', 'owner', 'key', $3, 'model', 'human', 'low', 'waiting_for_user')`,
  [thread, bud, randomUUID()]);
  await q(`insert into @browser_handoff (id, session_id, thread_id, bud_id, invocation_id, kind, reason, created_by_user_id)
    values ('handoff_1', 'browser_1', $1, $2, 'inv_1', 'agent', 'sign in', 'owner')`, [thread, bud]);
  // The enrollment that issued the machine's secret.
  await q(`insert into @device_auth_flow (flow_id, installation_id, poll_secret_hash, requested_name, requested_os, requested_arch,
    status, machine_id, issued_device_secret, expires_at)
    values ('flow_1', 'inst_1', 'hash', 'laptop', 'darwin', 'arm64', 'completed', $1, 'secret', now() + interval '1 hour')`, [machine]);

  assert.equal(await db.transaction((tx) => deleteMachine(tx, { owner: "intruder", machineId: machine as never })), null);
  const effects = await invocationTimingTransaction(db, (tx) => deleteMachine(tx, { owner: "owner", machineId: machine as never }));
  assert.ok(effects);
  assert.deepEqual(effects.terminals, [{ sessionId: "sess_1", machineId: machine }]);

  // The row stays, with nothing left to authenticate it or to find it by installation.
  assert.deepEqual({ ...(await one(`select device_secret, device_pubkey, installation_id, status, deleted_at is not null as deleted
    from @machine where machine_id = $1`, [machine])) }, { device_secret: null, device_pubkey: null, installation_id: null,
    status: "offline", deleted: true });
  assert.equal((await one(`select issued_device_secret from @device_auth_flow where flow_id = 'flow_1'`)).issued_device_secret, null);
  // The thread and its terminal history stay; the terminal is closed with nothing left to deliver.
  assert.equal((await one(`select deleted_at from @thread where thread_id = $1`, [thread])).deleted_at, null);
  assert.equal((await one(`select state from @terminal_session where session_id = 'sess_1'`)).state, "closed");
  assert.equal(Number((await one(`select count(*) from @terminal_session_output where session_id = 'sess_1'`)).count), 1);
  assert.equal(Number((await one(`select count(*) from @terminal_pending_close where machine_id = $1`, [machine])).count), 0);
  // Web views: the site is disabled, its viewer session revoked, its unused grant gone.
  assert.deepEqual({ ...(await one(`select enabled, disable_reason from @proxied_site where proxied_site_id = 'site'`)) },
    { enabled: false, disable_reason: "machine_deleted" });
  assert.ok((await one(`select revoked_at from @proxied_site_viewer_session where viewer_session_id = 'viewer'`)).revoked_at);
  assert.equal(Number((await one(`select count(*) from @proxied_site_viewer_grant`)).count), 0);
  assert.equal((await one(`select revoke_reason from @file_session where file_session_id = 'file_direct'`)).revoke_reason, "machine_deleted");
  // The browser: retired, its workspace closed, and the parked turn canceled rather than left waiting.
  assert.deepEqual({ ...(await one(`select desired_state, retired_at is not null as retired from @browser_resource where id = 'managed_1'`)) },
    { desired_state: "stopped", retired: true });
  assert.deepEqual({ ...(await one(`select state, closed_at is not null as closed from @browser_session where id = 'browser_1'`)) },
    { state: "closed", closed: true });
  assert.deepEqual({ ...(await one(`select status, resolution_reason from @browser_handoff where id = 'handoff_1'`)) },
    { status: "canceled", resolution_reason: "machine_deleted" });
  assert.deepEqual({ ...(await one(`select status, outcome_code from @agent_invocation where id = 'inv_1'`)) },
    { status: "canceled", outcome_code: "machine_deleted" });
  assert.equal(Number((await one(`select count(*) from @audit_event where machine_id = $1 and event_type = 'machine.deleted'`, [machine])).count), 1);

  // To the owner it is gone: not found, and not deletable again.
  assert.equal(await getAuthorizedMachine(viewer, machine), null);
  assert.equal(await db.transaction((tx) => deleteMachine(tx, { owner: "owner", machineId: machine as never })), null);
  // A grant row left pointing at it (none should be) still does not reach it.
  await q(`insert into @bud_machine (bud_id, machine_id, is_default, created_by_user_id) values ($1, $2, true, 'owner')`, [bud, machine]);
  assert.equal(await threadMayUseMachine(thread, machine as never), false);
  assert.deepEqual(await listGrantedMachines(bud as never), []);

  // Its daemon is refused at the challenge, as an unknown machine.
  const sent: string[] = [];
  const socket = { OPEN: 1, readyState: 1, on() {}, send(frame: string) { sent.push(frame); }, close() { socket.readyState = 3; } };
  const connection = new BudConnection({ log: { info() {}, warn() {}, error() {}, debug() {} } } as never, socket as never, {} as never);
  const issueChallenge = Reflect.get(connection, "issueChallenge") as (frame: unknown) => Promise<void>;
  await issueChallenge.call(connection, { machine_id: machine, installation_id: "inst_1" });
  assert.equal(socket.readyState, 3);
  assert.ok(sent.length > 0);

  // Adding the computer again makes a new machine: its installation id and its name are free.
  await q(`insert into @machine (machine_id, installation_id, name, os, arch, device_secret, created_by_user_id)
    values ('m_new', 'inst_1', 'laptop', 'darwin', 'arm64', 'secret2', 'owner')`);
  assert.equal(await resolveConnectedMachineName("m_new" as never, "laptop", "owner", "laptop"), "laptop");
  assert.equal((await getAuthorizedMachine(viewer, "m_new"))?.machineId, "m_new");
});

/**
 * Removing a machine never deletes its row, so nothing that references it may
 * depend on the row going away. This guards a return to a hard delete: every
 * foreign key reachable from `machine` through cascades is listed with its
 * action, and a `NO ACTION`/`RESTRICT` key on that path would have failed the
 * old delete (the 2026-12-09 incident: `browser_resource`, `data_access_request`).
 * The tables the soft delete itself deletes rows from must only cascade.
 */
test("rows the machine soft delete removes have no children that could block it", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(local());
  const admin = new Pool({ connectionString: config.databaseUrl, max: 1 });
  t.after(() => admin.end());
  const deleted = ["terminal_pending_close", "proxied_site_viewer_grant", "thread_web_view", "browser_viewer_visit"];
  const { rows } = await admin.query<{ parent: string; child: string; name: string; action: string }>(
    `select p.relname as parent, c.relname as child, k.conname as name, k.confdeltype as action
     from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_class p on p.oid = k.confrelid
     join pg_namespace n on n.oid = p.relnamespace
     where k.contype = 'f' and n.nspname = 'public' and p.relname = any($1::text[])`, [deleted]);
  const blocking = rows.filter((row) => row.action === "a" || row.action === "r");
  assert.deepEqual(blocking, []);
});
