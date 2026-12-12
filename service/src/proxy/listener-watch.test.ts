import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { config } from "../config.js";
import { pool } from "../db/client.js";
import { decodeBudEnvelopePayloadCase, decodeBudFrame, encodeBudFrame } from "../proto/wire.js";
import { decodeGrpcLegacyJsonEnvelope, encodeGrpcLegacyJsonEnvelope } from "../grpc/envelope-codec.js";
import { acceptShare, createShare } from "./proxied-site-share.js";
import { authorizeOpen } from "./app-identity.js";
import { registerHttpDataPlaneForTest } from "./web-view-fixtures.js";
import {
  AppReviewSchema,
  confirmAppSite,
  createOrReuseProxiedSite,
  CreateProxiedSiteBodySchema,
  createViewerGrant,
  consumeViewerGrant,
  disableAuthorizedProxiedSite,
  resolveViewerSession,
  updateAuthorizedProxiedSite,
  getAuthorizedProxiedSite,
  serializeProxiedSite,
} from "./proxied-site.js";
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
  registerHttpDataPlaneForTest(tracker.machineId);
  t.after(async () => {
    stopListeners(tracker);
    await pool.end();
    await admin.query(`drop schema if exists "${isolated}" cascade`);
    await admin.end();
  });
  await admin.query(`create schema "${isolated}"`);
  pool.on("connect", (client) => {
    void client.query(`set search_path to "${isolated}", public`);
  });
  for (const table of [
    "machine",
    "proxied_site",
    "proxied_site_share",
    "proxied_site_guest_session",
    "proxied_site_viewer_grant",
    "proxied_site_viewer_session",
    "machine_app",
    "audit_event",
    "data_owner_state",
    "data_access_request",
    "data_app_key",
    "web_view_listener",
  ]) {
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
  config.proxyUnverifiedShareOwners.clear();
  await assert.rejects(createShare({ owner: "owner", site, body: { label: "not enrolled" } }));
  config.proxyUnverifiedShareOwners.add("owner");
  const link = await createShare({ owner: "owner", site, body: { label: "Fixture" } });
  const first = await new Promise<Record<string, unknown>>((resolve, reject) => {
    startListeners(
      tracker,
      true,
      () => true,
      async (payload) => resolve(payload),
      reject,
    );
  });
  assert.deepEqual(first.endpoints, [endpoint]);
  const frame = { ...report(1, [down], true), watch_id: first.watch_id };
  await receiveListeners({ ...tracker }, frame);
  assert.equal(listenerState(site), "unknown");
  await receiveListeners(tracker, frame);
  assert.equal(serializeProxiedSite(site).listener_state, "stopped");
  assert.deepEqual(await acceptShare({ site, token: link.token }), { ok: false, offline: true });
  assert.equal((await pool.query("select session_count from proxied_site_share")).rows[0].session_count, 0);
  await pool.query("update web_view_listener set stopped_ms=$1, reported_at=now()-interval '10 seconds'", [
    RETIRE_MS - 5000,
  ]);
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
    const restart = receiveListeners(tracker, {
      ...frame,
      sequence: 3,
      listeners: [{ ...down, state: "running", ipv4: "running" }],
    });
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
  await pool.query("update web_view_listener set stopped_ms=$1, reported_at=now()-interval '10 seconds'", [
    RETIRE_MS - 5000,
  ]);
  await receiveListeners(tracker, { ...frame, sequence: 5 });
  assert.equal((await getAuthorizedProxiedSite(viewer, "s"))!.disableReason, "listener_stopped");
  assert.equal(
    (await pool.query("select revoked_reason from proxied_site_share")).rows[0].revoked_reason,
    "site_disabled",
  );
  assert.ok((await pool.query("select revoked_at from proxied_site_guest_session")).rows[0].revoked_at);
  stopListeners(tracker);
  assert.equal(listenerState(site), "unknown");

  // Switch this fixture to explicit registration. A proof is scoped to one
  // connection, endpoint, app and service generation.
  await pool.query("update proxied_site set enabled=true,disable_reason=null where proxied_site_id='s'");
  const registration = "a".repeat(64);
  const sample = { ...down, state: "running", ipv4: "running", registration, verified: true };
  const read = async (id: string) => (await getAuthorizedProxiedSite(viewer, id))!;
  const review = async (id: string) =>
    AppReviewSchema.parse((serializeProxiedSite(await read(id)).app_identity as { proposal: unknown }).proposal);
  const watch = async () => {
    const frame = await new Promise<Record<string, unknown>>((resolve, reject) => {
      startListeners(
        tracker,
        true,
        () => true,
        async (payload) => resolve(payload),
        reject,
        true,
      );
    });
    await receiveListeners(tracker, { ...report(1, [sample], true), watch_id: frame.watch_id });
    return frame.watch_id;
  };
  await watch();
  const consent = await review("s");
  assert.equal(await confirmAppSite({ ...viewer, userId: "intruder" }, "s", consent), null);
  await assert.rejects(confirmAppSite(viewer, "s", { ...consent, watch_id: "old" }));
  const approved = (await confirmAppSite(viewer, "s", consent))!;
  const id = approved.proxiedSiteId;
  assert.notEqual(approved.endpointHost, site.endpointHost);
  assert.equal(await authorizeOpen(approved), null);
  await watch();
  assert.ok((await authorizeOpen(approved))?.app_binding);
  await assert.rejects(confirmAppSite(viewer, "s", consent));
  const open = (path: string) =>
    createOrReuseProxiedSite({
      viewer,
      machineId: "m",
      body: CreateProxiedSiteBodySchema.parse({
        ...endpoint,
        reuse_existing: false,
        path,
        source: "agent",
      }),
    });
  const concurrent = await Promise.all([open("/one"), open("/two")]);
  assert.ok(concurrent.every((item) => item.reused && item.site.proxiedSiteId === id && item.site.defaultPath === "/"));
  const granted = await createViewerGrant({ viewer, site: approved });
  const exchange = () =>
    consumeViewerGrant({
      endpointHost: approved.endpointHost,
      grantToken: new URL(granted.bootstrapUrl).searchParams.get("grant")!,
    });
  const session = await exchange();
  assert.ok(session.ok);
  assert.equal((await exchange()).ok, false);
  config.proxyUnverifiedShareOwners.clear();
  const oldShare = await createShare({ owner: "owner", site: approved, body: { label: "friend" } });
  // Preserve the signed request and its decision but destroy any pending
  // delivery envelope and deny already installed authority before reopening.
  for (const status of ["installed", "handoff_pending"]) {
    await pool.query(`insert into data_access_request(id,invocation_id,thread_id,bud_id,machine_id,call_id,
        proxied_site_id,app_id,app_generation,definition,definition_hash,status,version,decision_request,
        decision_idempotency_key,decided_by_user_id,decided_at,expires_at,created_by_user_id)
      values ($1,'inv',$2,'bud','m',$1,$3,$4,1,'{}','original','approved',1,'{}',$1,'owner',now(),
        now()+interval '1 hour','owner')`, [status,randomUUID(),id,approved.appId]);
    await pool.query(`insert into data_app_key(id,request_id,status,verification_hash,encrypted_envelope,
        ciphertext_digest,setup_expires_at,installed_at,created_by_user_id)
      values ($1,$1,$1,'hash',case when $1='handoff_pending' then '{}'::jsonb end,
        'digest',now()+interval '1 hour',case when $1='installed' then now() end,'owner')`, [status]);
  }
  await disableAuthorizedProxiedSite({ viewer, proxiedSiteId: id });
  assert.equal((await open("/")).site.enabled, false);
  await assert.rejects(updateAuthorizedProxiedSite({ viewer, proxiedSiteId: id, body: { enabled: true } }));
  await watch();
  const reopened = (await confirmAppSite(viewer, id, await review(id)))!;
  assert.equal(reopened.endpointHost, approved.endpointHost);
  assert.equal(reopened.appGeneration, 2);
  const retiredKeys = await pool.query(`select k.id from data_app_key k join data_access_request r on r.id=k.request_id
    where k.status='revoked' and k.encrypted_envelope is null and r.definition_hash='original'
    and r.app_generation=1 and r.status='approved'`);
  assert.equal(retiredKeys.rowCount, 2);
  assert.equal(await authorizeOpen(approved), null);
  assert.equal(await resolveViewerSession({ site: reopened, sessionToken: session.sessionToken }), null);
  assert.equal((await acceptShare({ site: reopened, token: oldShare.token })).ok, false);
  const active = await createShare({ owner: "owner", site: reopened, body: { label: "new", expires_in_seconds: null } });
  assert.equal(active.share.expiresAt, null);
  assert.ok((await acceptShare({ site: reopened, token: active.token })).ok);
  stopListeners(tracker);
  assert.equal(await authorizeOpen(reopened), null);
  const fresh = await watch();
  await receiveListeners(tracker, { ...report(2, [{ ...sample, verified: false }]), watch_id: fresh });
  assert.equal(await authorizeOpen(reopened), null);
  assert.equal((await read(id)).enabled, true);
  await receiveListeners(tracker, { ...report(3, [sample]), watch_id: fresh });
  assert.ok((await authorizeOpen(reopened))?.app_binding);
  const held = await pool.connect();
  try {
    await held.query("begin");
    await held.query("select 1 from data_owner_state where created_by_user_id = 'owner' for update");
    const changing = receiveListeners(tracker, { ...report(4, [{ ...sample, registration: "b".repeat(64) }]), watch_id: fresh });
    stopListeners(tracker);
    const nextWatch = await new Promise<Record<string, unknown>>((resolve, reject) => {
      startListeners(tracker, true, () => true, async (payload) => resolve(payload), reject, true);
    });
    const restored = receiveListeners(tracker, { ...report(1, [sample], true), watch_id: nextWatch.watch_id });
    assert.equal((await read(id)).enabled, true, "the suspension is still waiting for its lock");
    assert.equal(await authorizeOpen(reopened), null, "even a fresh matching watch cannot restore access");
    await held.query("commit");
    await Promise.all([changing, restored]);
  } finally {
    await held.query("rollback");
    held.release();
  }
  assert.equal((await read(id)).disableReason, "identity_changed");
  assert.equal(await authorizeOpen(reopened), null);
  const paused = await pool.query(
    "select suspended_at, g.revoked_at from proxied_site_share s join proxied_site_guest_session g using(share_id) where s.share_id=$1",
    [active.share.shareId],
  );
  assert.ok(paused.rows[0].suspended_at && paused.rows[0].revoked_at);
  const replacementWatch = await watch();
  const stale = await review(id);
  await receiveListeners(tracker, {
    ...report(2, [{ ...sample, registration: "c".repeat(64) }]),
    watch_id: replacementWatch,
  });
  await assert.rejects(confirmAppSite(viewer, id, stale));
  const replacement = await confirmAppSite(viewer, id, await review(id));
  assert.ok(replacement && replacement.endpointHost !== approved.endpointHost);
  const downgraded = new Promise<unknown>((_, reject) => {
    startListeners(tracker, false, () => true, async () => assert.fail("no watch on downgrade"), reject);
  });
  await Promise.race([downgraded, (async () => {
    for (let i = 0; i < 100; i++) {
      if ((await read(replacement.proxiedSiteId)).disableReason === "identity_changed") return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("downgrade must retire the app");
  })()]);
  stopListeners(tracker);

  // Membership is endpoint bounded even when aliases and more sites exist.
  await pool.query(`insert into proxied_site(proxied_site_id,machine_id,display_name,slug,endpoint_host,
    target_host,target_port,audit_correlation_id,expires_at,created_by_user_id)
    select 'n'||n,'m','Test','n'||n,'n'||n||'.example','127.0.0.1',4000+n,'a'||n,
      now()+interval '1 day','owner' from generate_series(1,33) n`);
  const next = await new Promise<Record<string, unknown>>((resolve, reject) => {
    startListeners(
      tracker,
      true,
      () => true,
      async (payload) => resolve(payload),
      reject,
    );
  });
  assert.equal((next.endpoints as unknown[]).length, 32);
  assert.notEqual(first.watch_id, next.watch_id);
  await receiveListeners(tracker, frame);
  assert.equal(listenerState(site), "unknown");
  startListeners(
    tracker,
    false,
    () => true,
    async () => assert.fail("missing capability"),
    (error) => {
      throw error;
    },
  );
});
