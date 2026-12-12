import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { registerHttpDataPlaneForTest } from "./web-view-fixtures.js";
import { config } from "../config.js";
import { pool } from "../db/client.js";
import { decodeBudEnvelopePayloadCase, decodeBudFrame, encodeBudFrame } from "../proto/wire.js";
import { decodeGrpcLegacyJsonEnvelope, encodeGrpcLegacyJsonEnvelope } from "../grpc/envelope-codec.js";
import { acceptShare, createShare } from "./proxied-site-share.js";
import { getAuthorizedProxiedSite, serializeProxiedSite } from "./proxied-site.js";
import { listenerState, ListenerState, publishListenerState, RETIRE_MS, STALE_MS, stoppedTime } from "./listener-state.js";
import { receiveListeners, startListeners, stopListeners } from "./listener-watch.js";

const endpoint = { target_host: "127.0.0.1", target_port: 3000 } as const;
const second = { target_host: "::1", target_port: 3000 } as const;
const down = { ...endpoint, state: "stopped", ipv4: "stopped", ipv6: null };
const up = { ...second, state: "running", ipv4: null, ipv6: "running" };
const report = (sequence: number, listeners: unknown[], snapshot = false) =>
  ({ watch_id: "w", sequence, snapshot, listeners });

test("listener watch and status have dedicated payloads on both control transports", () => {
  for (const type of ["listener_watch", "listener_status"]) {
    const frame = { proto: "0.1", type, id: "msg_1", ts: Date.now(), ext: {},
      ...(type === "listener_watch" ? { watch_id: "w", endpoints: [endpoint] } : report(1, [down], true)) };
    const bytes = encodeBudFrame(frame);
    assert.equal(decodeBudEnvelopePayloadCase(bytes), type);
    assert.deepEqual(decodeBudFrame(bytes), frame);
    const grpc = encodeGrpcLegacyJsonEnvelope(frame);
    assert.ok(!grpc.legacyJson);
    assert.deepEqual(decodeGrpcLegacyJsonEnvelope(grpc), frame);
  }
});

test("reports cannot cross owners, sessions, watches, endpoints, sequence gaps or freshness limits", () => {
  const state = new ListenerState("w", [endpoint, second]);
  const now = Date.now();
  const site = { machineId: "m", createdByUserId: "o", targetHost: "::1", targetPort: 3000 };
  let current = true;
  const close = publishListenerState("m", { owner: "o", state, current: () => current });
  try {
    assert.equal(state.accept(report(1, [up, up], true), now), null);
    assert.equal(state.accept(report(1, [up, { ...down, target_port: 2 }], true), now), null);
    assert.equal(state.accept({ ...report(1, [up, down], true), watch_id: "old" }, now), null);
    assert.equal(state.accept(report(1, [{ ...up, ipv4: "running" }, down], true), now), null);
    assert.deepEqual(state.accept(report(1, [up, down], true), now), [up, down]);
    assert.equal(listenerState(site), "running");
    assert.equal(listenerState({ ...site, createdByUserId: "other" }), "unknown");
    current = false;
    assert.equal(listenerState(site), "unknown");
    assert.equal(state.accept(report(1, [down]), now), null);
    state.accept(report(2, [down]), now + 10_000);
    assert.equal(state.read(second, now + STALE_MS + 1), "unknown");
    assert.equal(state.read(endpoint, now + STALE_MS + 1), "stopped");
    assert.equal(state.accept(report(4, [up]), now + 50_000), "resync");
    assert.equal(state.read(endpoint, now + 50_000), "unknown");
  } finally { close(); }
});

test("confirmed downtime pauses on unknown or reconnect, resets on running", () => {
  const previous = { watchId: "w", state: "stopped" as const, reportedAt: new Date(0), stoppedMs: 20 };
  assert.equal(stoppedTime(previous, "w", "stopped", 5000), 5020);
  assert.equal(stoppedTime(previous, "w", "unknown", 5000), 20);
  assert.equal(stoppedTime(previous, "w", "stopped", STALE_MS + 1), 20);
  assert.equal(stoppedTime(previous, "old", "stopped", 5000), 20);
  assert.equal(stoppedTime(previous, "w", "running", 5000), 0);
  assert.equal(stoppedTime({ ...previous, state: "unknown" }, "w", "stopped", 5000), 20);
});

test("only the current machine watch can block a one-use guest and retire a stopped site", {
  skip: process.env.BUD_DATA_DB_TEST !== "1", timeout: 15000,
}, async (t) => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(config.databaseUrl).hostname));
  const isolated = "watch_" + randomUUID().replaceAll("-", "");
  const admin = new Pool({ connectionString: config.databaseUrl });
  const tracker = { machineId: "m" };
  t.after(async () => {
    stopListeners(tracker);
    await pool.end();
    await admin.query(`drop schema if exists "${isolated}" cascade`);
    await admin.end();
  });
  await admin.query(`create schema "${isolated}"`);
  pool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  for (const table of ["machine", "proxied_site", "proxied_site_share", "proxied_site_guest_session",
    "proxied_site_viewer_session", "proxied_site_viewer_grant", "audit_event", "data_owner_state", "data_access_request", "data_app_key", "web_view_listener"]) {
    await admin.query(`create table "${isolated}"."${table}" (like public."${table}" including all)`);
  }
  await pool.query(`insert into machine(machine_id,name,os,arch,created_by_user_id)
    values ('m','local','test','test','owner')`);
  await pool.query(`insert into proxied_site(proxied_site_id,machine_id,display_name,slug,endpoint_host,
    target_host,target_port,audit_correlation_id,expires_at,created_by_user_id,created_at)
    values ('s','m','Test','test','test.example','127.0.0.1',3000,'a',now()+interval '90 days','owner',now()-interval '32 days'),
    ('other','m','Other','other','other.example','localhost',3001,'b',now()+interval '90 days','other',now())`);
  const viewer = { userId: "owner", authType: "cookie", sessionId: null, email: null } as const;
  const site = (await getAuthorizedProxiedSite(viewer, "s"))!;
  registerHttpDataPlaneForTest(tracker.machineId);
  const link = await createShare({ owner: "owner", site, body: { label: "Fixture" } });
  const first = await new Promise<Record<string, unknown>>((resolve, reject) => {
    startListeners(tracker, true, () => true, async (payload) => resolve(payload), reject);
  });
  assert.deepEqual(first.endpoints, [endpoint]);
  const frame = { ...report(1, [down], true), watch_id: first.watch_id };
  await receiveListeners({ ...tracker }, frame);
  assert.equal(listenerState(site), "unknown");
  await receiveListeners(tracker, frame);
  assert.equal(serializeProxiedSite(site).listener_state, "stopped");
  assert.deepEqual(await acceptShare({ site, token: link.token }), { ok: false, offline: true });
  assert.equal((await pool.query("select session_count from proxied_site_share")).rows[0].session_count, 0);
  await pool.query("update web_view_listener set stopped_ms=$1, reported_at=now()-interval '10 seconds'", [RETIRE_MS - 5000]);
  // A new running report invalidates retirement even if the previous write
  // was waiting behind a concurrent site update.
  const lock = await admin.connect();
  try {
    await lock.query("begin");
    await lock.query(`set local search_path to "${isolated}", public`);
    await lock.query("select 1 from proxied_site where proxied_site_id='s' for update");
    const waiting = receiveListeners(tracker, { ...frame, sequence: 2 });
    const pid = (await lock.query("select pg_backend_pid() as pid")).rows[0].pid;
    const deadline = Date.now() + 2500;
    while (true) {
      const blockers = await admin.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [pid]);
      if (blockers.rowCount) break;
      assert.ok(Date.now() < deadline, "the stopped report must be waiting for the site lock");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const restart = receiveListeners(tracker, { ...frame, sequence: 3,
      listeners: [{ ...down, state: "running", ipv4: "running" }] });
    await lock.query("commit");
    await Promise.all([waiting, restart]);
  } finally {
    await lock.query("rollback");
    lock.release();
  }
  assert.equal((await getAuthorizedProxiedSite(viewer, "s"))!.enabled, true);
  assert.equal((await pool.query("select stopped_ms::int from web_view_listener")).rows[0].stopped_ms, 0);
  const entered = await acceptShare({ site, token: link.token });
  assert.ok(entered.ok);
  await receiveListeners(tracker, { ...frame, sequence: 4 });
  await pool.query("update web_view_listener set stopped_ms=$1, reported_at=now()-interval '10 seconds'", [RETIRE_MS - 5000]);
  await receiveListeners(tracker, { ...frame, sequence: 5 });
  assert.equal((await getAuthorizedProxiedSite(viewer, "s"))!.disableReason, "listener_stopped");
  assert.equal((await pool.query("select revoked_reason from proxied_site_share")).rows[0].revoked_reason, "site_disabled");
  assert.ok((await pool.query("select revoked_at from proxied_site_guest_session")).rows[0].revoked_at);
  stopListeners(tracker);
  assert.equal(listenerState(site), "unknown");

  // Membership is endpoint bounded even when aliases and more sites exist.
  await pool.query(`insert into proxied_site(proxied_site_id,machine_id,display_name,slug,endpoint_host,
    target_host,target_port,audit_correlation_id,expires_at,created_by_user_id)
    select 'n'||n,'m','Test','n'||n,'n'||n||'.example','127.0.0.1',4000+n,'a'||n,
      now()+interval '1 day','owner' from generate_series(1,33) n`);
  const next = await new Promise<Record<string, unknown>>((resolve, reject) => {
    startListeners(tracker, true, () => true, async (payload) => resolve(payload), reject);
  });
  assert.equal((next.endpoints as unknown[]).length, 32);
  assert.notEqual(first.watch_id, next.watch_id);
  await receiveListeners(tracker, frame);
  assert.equal(listenerState(site), "unknown");
  startListeners(tracker, false, () => true, async () => assert.fail("missing capability"), (error) => { throw error; });
});
