import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { eq, sql } from "drizzle-orm";
import { Pool } from "pg";
import { registerHttpDataPlaneForTest } from "./web-view-fixtures.js";
import { config } from "../config.js";
import { db, pool as servicePool } from "../db/client.js";
import { dataOwnerStateTable } from "../db/schema.js";
import { deleteMachine } from "../machines/revocation.js";
import {
  ShareError,
  buildGuestCookie,
  acceptShare,
  confirmShare,
  createShare,
  guestSessionLive,
  listShares,
  otherSharedWebViews,
  peekShare,
  resolveGuestSession,
  revokeShares,
  sameKeys,
  shareExpiry,
  shareState,
  siteHasLiveShare,
  suspendSiteShares,
  userAgentFamily,
  type ShareRow,
} from "./proxied-site-share.js";
import {
  CreateProxiedSiteBodySchema, consumeViewerGrant, createOrReuseProxiedSite, createViewerGrant, disableAuthorizedProxiedSite,
  getAuthorizedProxiedSite, recordSiteStream, resolveViewerSession, updateAuthorizedProxiedSite, type ProxiedSiteRow,
} from "./proxied-site.js";

const HOUR = 3600_000;

test("share expiry defaults to 24 hours, stays within bounds, and can be never", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  assert.equal(shareExpiry({ now })?.getTime(), now.getTime() + 24 * HOUR);
  assert.equal(shareExpiry({ requestedSeconds: 60, now })?.getTime(), now.getTime() + HOUR);
  assert.equal(shareExpiry({ requestedSeconds: 30 * 86400, now })?.getTime(), now.getTime() + 30 * 24 * HOUR);
  assert.equal(shareExpiry({ requestedSeconds: 90 * 86400, now })?.getTime(), now.getTime() + 30 * 24 * HOUR);
  assert.equal(shareExpiry({ requestedSeconds: null, now }), null);
});

test("a guest cookie lasts until the share expires, or 400 days for one that never does", () => {
  const now = new Date("2026-12-10T00:00:00Z");
  assert.match(buildGuestCookie("t", new Date(now.getTime() + HOUR), now), /Max-Age=3600(;|$)/);
  assert.match(buildGuestCookie("t", null, now), /Max-Age=34560000(;|$)/);
});

test("the data acknowledgement must name exactly the app's current keys", () => {
  const item = (key_id: string) => ({ key_id, app_label: null, scopes: [], contact_fields: [], health_types: [], location_precision: "none", history_days: 1 });
  assert.equal(sameKeys([], []), true);
  assert.equal(sameKeys(["b", "a"], [item("a"), item("b")]), true);
  assert.equal(sameKeys(["a"], [item("a"), item("b")]), false);
  assert.equal(sameKeys(["a", "b", "c"], [item("a"), item("b")]), false);
  assert.equal(sameKeys(["a", "a"], [item("a"), item("b")]), false);
  assert.equal(sameKeys(["a"], []), false);
});

test("the owner sees a browser family, never the user agent", () => {
  assert.equal(userAgentFamily("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"), "Safari on iPhone");
  assert.equal(userAgentFamily("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"), "Chrome on Mac");
  assert.equal(userAgentFamily("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0 Safari/537.36 Edg/158.0"), "Edge on Windows");
  assert.equal(userAgentFamily("Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0 Mobile Safari/537.36"), "Chrome on Android");
  assert.equal(userAgentFamily("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"), "Firefox on Linux");
  assert.equal(userAgentFamily("curl/8.7.1"), "Unknown browser");
  assert.equal(userAgentFamily(undefined), null);
});

test("a share's state: revoked, expired, paused, used up, or usable", () => {
  const now = new Date();
  const site = { enabled: true, expiresAt: new Date(now.getTime() + HOUR) } as ProxiedSiteRow;
  const base = { revokedAt: null, suspendedAt: null, expiresAt: new Date(now.getTime() + HOUR), maxSessions: 1, sessionCount: 0 } as ShareRow;
  assert.equal(shareState(base, site, now), "active");
  assert.equal(shareState({ ...base, sessionCount: 1 }, site, now), "used_up");
  assert.equal(shareState({ ...base, maxSessions: null, sessionCount: 40 }, site, now), "active");
  assert.equal(shareState({ ...base, suspendedAt: now }, site, now), "suspended");
  assert.equal(shareState({ ...base, expiresAt: now }, site, now), "expired");
  assert.equal(shareState(base, { ...site, enabled: false }, now), "expired");
  assert.equal(shareState({ ...base, revokedAt: now, suspendedAt: now }, site, now), "revoked");
});

/** A value as a SQL literal, for the one statement run inside a transaction of the service's own. */
const literal = (value: unknown) => `'${String(value).replaceAll("'", "''")}'`;

const local = () => ["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname);

test("share links: one browser per use, revocable, paused by new app data, and ended with the site and machine", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(local());
  const isolated = `share_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl, max: 2 });
  servicePool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  t.after(async () => {
    try { await admin.query(`drop schema if exists "${isolated}" cascade`); }
    finally { await admin.end(); await servicePool.end(); }
  });
  await admin.query(`create schema "${isolated}"`);
  const tables = (await admin.query<{ tablename: string }>(`select tablename from pg_tables where schemaname = 'public'`)).rows;
  for (const { tablename } of tables) {
    await admin.query(`create table "${isolated}"."${tablename}" (like public."${tablename}" including all)`);
  }
  const q = (sql: string, params: unknown[] = []) => admin.query(sql.replaceAll("@", `"${isolated}".`), params);
  const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0];

  const owner = { userId: "owner", sessionId: null, email: null, authType: "cookie" } as const;
  await q(`insert into @machine (machine_id, installation_id, name, os, arch, status, device_secret, created_by_user_id)
    values ('m1', 'inst_1', 'laptop', 'darwin', 'arm64', 'online', 'secret', 'owner')`);
  // Four apps, and site_d: a second web view of site_b's app, by another name for the same port.
  for (const [id, host, port] of [["site_a", "localhost", 3000], ["site_b", "localhost", 3001], ["site_c", "localhost", 3002],
    ["site_d", "127.0.0.1", 3001], ["site_e", "localhost", 3004],
    // One more app with two web views.
    ["site_f", "localhost", 3005], ["site_g", "127.0.0.1", 3005]] as const) {
    await q(`insert into @proxied_site (proxied_site_id, machine_id, display_name, slug, endpoint_host, target_host, target_port,
      audit_correlation_id, expires_at, created_by_user_id)
      values ($1, 'm1', 'Site', $1, $1 || '.' || $4, $2, $3, 'a', now() + interval '90 days', 'owner')`,
    [id, host, port, config.proxyBaseDomain.trim().toLowerCase()]);
  }
  const open = (port: number, host?: string, separate = false) => createOrReuseProxiedSite({
    viewer: owner, machineId: "m1" as never,
    body: CreateProxiedSiteBodySchema.parse({
      target_port: port, target_host: host, allow_distinct_host: separate, path: "/details",
    }),
  });
  await t.test("same-host opens racing on an empty port create one origin", async () => {
    const results = await Promise.all(Array.from({ length: 6 }, () => open(3100, "localhost")));
    assert.equal(results.filter((result) => !result.reused).length, 1);
    assert.equal(new Set(results.map((result) => result.site.proxiedSiteId)).size, 1);
    assert.equal((await open(3001, "localhost")).site.proxiedSiteId, "site_b");
    assert.equal((await open(3001, "127.0.0.1")).site.proxiedSiteId, "site_d");
  });

  await t.test("a port alone reuses one live view, explicit hosts require a choice", async () => {
    assert.equal((await open(3101)).site.targetHost, "localhost");
    for (const [port, first, other] of [
      [3102, "127.0.0.1", "localhost"], [3103, "localhost", "127.0.0.1"], [3104, "::1", "localhost"],
    ] as const) {
      const original = (await open(port, first)).site;
      await assert.rejects(open(port, other), { code: "proxied_site_overlap", existingHost: first });
      const reused = await open(port);
      assert.equal(reused.site.endpointHost, original.endpointHost);
      assert.equal(reused.site.targetHost, first);
      const distinct = await open(port, other, true);
      assert.notEqual(distinct.site.proxiedSiteId, original.proxiedSiteId);
      assert.equal((await open(port, other, true)).site.proxiedSiteId, distinct.site.proxiedSiteId);
      assert.equal((await open(port, first)).site.proxiedSiteId, original.proxiedSiteId);
      await assert.rejects(open(port), { code: "proxied_site_host_required" });
    }
  });
  await t.test("racing aliases never create a second view by default", async () => {
    const results = await Promise.allSettled([open(3105, "localhost"), open(3105, "127.0.0.1")]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(results.find((r) => r.status === "rejected")?.reason.code, "proxied_site_overlap");
    assert.equal((await open(3105)).reused, true);
  });
  await t.test("only live aliases in the same owner, machine and proxy domain qualify", async () => {
    for (const [index, change] of [
      "enabled = false", "expires_at = now() - interval '1 hour'", "created_by_user_id = 'another'",
      "machine_id = 'm2'", "endpoint_host = 'old.invalid'",
    ].entries()) {
      const port = 3110 + index;
      await open(port, "127.0.0.1");
      await q(`update @proxied_site set ${change} where target_port = $1`, [port]);
      assert.equal((await open(port)).site.targetHost, "localhost");
    }
    await open(3115, "::1");
    assert.equal((await open(3115, "127.0.0.1")).reused, false);
  });

  const approveKey = (run: (text: string, params: unknown[]) => Promise<unknown>, n: string, siteId: string) => Promise.all([
    run(`insert into @data_access_request (id, invocation_id, thread_id, bud_id, machine_id, call_id, proxied_site_id, definition,
      definition_hash, status, version, decision_request, decision_idempotency_key, decided_by_user_id, decided_at, expires_at, created_by_user_id)
      values ($1, 'inv', $2, 'bud', 'm1', $1, $3, $4, 'h', 'approved', 1, '{}', $1, 'owner', now(), now() + interval '1 hour', 'owner')`,
    [`dar_${n}`, randomUUID(), siteId, JSON.stringify({ destination: { proxied_site_id: siteId }, app_label: "Workouts", data_access: { scopes: ["health.read"], contact_fields: [],
      health_types: ["workouts"], location_precision: "none", history_days: 90 } })]),
  ]).then(() => run(`insert into @data_app_key (id, request_id, verification_hash, status, version, ciphertext_digest, setup_expires_at, installed_at, created_by_user_id)
    values ($1, $2, 'v', 'installed', 1, 'd', now(), now(), 'owner')`, [`dak_${n}`, `dar_${n}`]));
  const site = async (id: string) => (await getAuthorizedProxiedSite(owner, id))!;
  const siteA = await site("site_a");
  const siteB = await site("site_b");
  registerHttpDataPlaneForTest(siteA.machineId);

  // Works once: two browsers racing on Continue, exactly one gets in.
  const once = await createShare({ owner: "owner", site: siteA, body: { label: "Sam" } });
  assert.equal(once.share.maxSessions, 1);
  assert.match(once.link, /\/__bud\/share#[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(await peekShare({ site: siteA, token: once.token }), { state: "available", label: "Sam", once: true });
  assert.deepEqual(await peekShare({ site: siteB, token: once.token }), { state: "unavailable" });
  const raced = await Promise.all([1, 2, 3].map(() => acceptShare({ site: siteA, token: once.token, userAgent: "Mozilla/5.0 (iPhone) Safari/604.1" })));
  const admitted = raced.filter((result) => result.ok);
  assert.equal(admitted.length, 1);
  const afterOne = await listShares("owner", siteA);
  const used = afterOne.shares[0];
  assert.equal(afterOne.liveCount, 1); // Used up, and still the owner's to revoke: its guest is in.
  assert.equal(used.sessionCount, 1);
  assert.equal(used.firstUsedBy, "Safari on iPhone");
  assert.equal(shareState(used, siteA), "used_up");
  assert.deepEqual(await peekShare({ site: siteA, token: once.token }), { state: "unavailable" });

  // The guest's cookie lets it in to this site only.
  const guestToken = admitted[0].ok ? admitted[0].guestToken : "";
  const guest = await resolveGuestSession({ site: siteA, token: guestToken });
  assert.equal(guest?.shareId, once.share.shareId);
  assert.equal(guest?.ownerUserId, "owner");
  assert.equal(guest?.expiresAt?.getTime(), once.share.expiresAt?.getTime());
  assert.equal(await guestSessionLive({ siteId: "site_a", guestSessionId: guest!.guestSessionId }), true);
  assert.equal(await guestSessionLive({ siteId: "site_b", guestSessionId: guest!.guestSessionId }), false);
  assert.equal(await resolveGuestSession({ site: siteB, token: guestToken }), null);
  assert.equal(await resolveGuestSession({ site: siteA, token: "not-a-token" }), null);
  assert.equal((await one(`select count(*)::int as n from @audit_event where event_type = 'proxied_site.share_session_created'`)).n, 1);
  const audit = await one(`select user_id, created_by_user_id, event_data from @audit_event where event_type = 'proxied_site.share_session_created'`);
  assert.equal(audit.user_id, null);
  assert.equal(audit.created_by_user_id, "owner");
  assert.equal(JSON.stringify(audit.event_data).includes(guestToken), false);

  // Using a link takes the site's lock before it touches the share, as disabling and
  // renewing the site do. While the site is held here, the use waits, and the share's
  // row is free to lock: had the use taken the share first, NOWAIT would be refused.
  // (Reading the count would not show it: an uncommitted use is invisible to a read.)
  const ordered = await createShare({ owner: "owner", site: siteB, body: { label: "Order" } });
  let waiting: Promise<{ ok: boolean }> = Promise.resolve({ ok: false });
  await db.transaction(async (tx) => {
    await tx.execute(sql`select 1 from proxied_site where proxied_site_id = 'site_b' for update`);
    waiting = acceptShare({ site: siteB, token: ordered.token });
    let settledEarly = false;
    void waiting.then(() => { settledEarly = true; });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(settledEarly, false, "the use waits for the site");
    const locked = await tx.execute(sql.raw(
      `select session_count from proxied_site_share where share_id = ${literal(ordered.share.shareId)} for update nowait`));
    assert.equal((locked.rows[0] as { session_count: number }).session_count, 0);
  });
  assert.equal((await waiting).ok, true);
  await revokeShares({ owner: "owner", site: siteB, shareId: ordered.share.shareId });

  // More uses when the owner chooses them.
  const three = await createShare({ owner: "owner", site: siteA, body: { label: "Family", max_sessions: 3 } });
  const results = [];
  for (let i = 0; i < 4; i += 1) results.push((await acceptShare({ site: siteA, token: three.token })).ok);
  assert.deepEqual(results, [true, true, true, false]);

  // Revoking ends the guest's session at once.
  assert.deepEqual(await revokeShares({ owner: "owner", site: siteA, shareId: once.share.shareId }), [once.share.shareId]);
  assert.equal(await resolveGuestSession({ site: siteA, token: guestToken }), null);
  // What a stream being set up asks, once it is tracked: no longer.
  assert.equal(await guestSessionLive({ siteId: "site_a", guestSessionId: guest!.guestSessionId }), false);
  assert.deepEqual(await revokeShares({ owner: "intruder", site: siteA, shareId: three.share.shareId }), []);

  // An expired link is refused like a revoked one.
  const late = await createShare({ owner: "owner", site: siteA, body: { label: "Late" } });
  await q(`update @proxied_site_share set expires_at = now() - interval '1 second' where share_id = $1`, [late.share.shareId]);
  assert.deepEqual(await acceptShare({ site: siteA, token: late.token }), { ok: false });
  // The list: what can still be revoked first, and counted; then what has ended.
  const listed = await listShares("owner", siteA);
  assert.equal(listed.liveCount, 1);
  assert.equal(listed.shares[0].shareId, three.share.shareId);
  assert.equal(listed.shares.length, 3);

  // A link that never expires, and whose guest keeps the web view open.
  await q(`update @proxied_site set expires_at = now() + interval '10 days' where proxied_site_id = 'site_a'`);
  const fading = await site("site_a");
  const never = await createShare({ owner: "owner", site: fading, body: { label: "Studio", expires_in_seconds: null } });
  assert.equal(never.share.expiresAt, null);
  assert.equal((await listShares("owner", fading)).shares.find((row) => row.shareId === never.share.shareId)?.expiresAt, null);
  const neverGuest = await acceptShare({ site: fading, token: never.token });
  assert.ok(neverGuest.ok && neverGuest.expiresAt === null);
  assert.equal((await resolveGuestSession({ site: fading, token: neverGuest.ok ? neverGuest.guestToken : "" }))?.shareId, never.share.shareId);
  let renewedDays = 0;
  for (let i = 0; i < 50 && renewedDays < 80; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    renewedDays = (await one(`select extract(epoch from expires_at - now()) / 86400 as d from @proxied_site where proxied_site_id = 'site_a'`)).d;
  }
  assert.ok(renewedDays > 80, `site renewed by guest use (${renewedDays} days left)`);

  const afterMonth = new Date(Date.now() + 31 * 24 * HOUR);
  const renewedSite = await site("site_a");
  assert.equal(shareState(once.share, renewedSite, afterMonth), "expired");
  assert.equal(shareState(never.share, renewedSite, afterMonth), "active");
  assert.equal((await resolveGuestSession({ site: renewedSite, token: neverGuest.guestToken, now: afterMonth }))?.shareId,
    never.share.shareId);

  // A key approved while a share is being made. Approval holds the owner's lock;
  // the share waits for it, then is refused for the key it did not acknowledge.
  const siteC = await site("site_c");
  let racing: Promise<unknown> = Promise.resolve();
  await db.transaction(async (tx) => {
    await tx.insert(dataOwnerStateTable).values({ createdByUserId: "owner" }).onConflictDoNothing();
    await tx.select().from(dataOwnerStateTable).where(eq(dataOwnerStateTable.createdByUserId, "owner")).for("update");
    racing = createShare({ owner: "owner", site: siteC, body: { label: "Race" } }).then(() => "made", (error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal((await one(`select count(*)::int as n from @proxied_site_share where proxied_site_id = 'site_c'`)).n, 0);
    await approveKey((text, params) => tx.execute(sql.raw(text.replaceAll("@", "").replace(/\$(\d+)/g, (_, i) => literal(params[Number(i) - 1])))), "c", "site_c");
  });
  const beside = await racing;
  assert.ok(beside instanceof ShareError && beside.code === "share_data_access_changed", `share made beside an approval: ${String(beside)}`);
  assert.equal((await one(`select count(*)::int as n from @proxied_site_share where proxied_site_id = 'site_c'`)).n, 0);

  // Where a link takes a guest is fixed when it is made: a path, with no query or
  // fragment. Not the site's default path, which can change afterwards.
  const siteF = await site("site_f");
  const siteG = await site("site_g");
  const landing = await createShare({ owner: "owner", site: siteF,
    body: { label: "Landing", landing_path: "/reports/q3?invite=secret-code#top", max_sessions: null } });
  assert.equal(landing.share.landingPath, "/reports/q3");
  await q(`update @proxied_site set default_path = '/admin?token=owner-secret' where proxied_site_id = 'site_f'`);
  const landed = await acceptShare({ site: await site("site_f"), token: landing.token });
  assert.ok(landed.ok);
  assert.equal(landed.redirectPath, "/reports/q3");
  const plain = await createShare({ owner: "owner", site: siteF, body: { label: "Plain" } });
  assert.equal(plain.share.landingPath, "/");
  const plainGuest = await acceptShare({ site: await site("site_f"), token: plain.token });
  assert.ok(plainGuest.ok);
  assert.equal(plainGuest.redirectPath, "/");
  for (const path of ["/__bud/share", "/__bud", "//elsewhere.example", "relative"]) {
    await assert.rejects(createShare({ owner: "owner", site: siteF, body: { label: "Bad", landing_path: path } }),
      (error: unknown) => error instanceof ShareError && error.code === "invalid_share_request", path);
  }

  // Another web view of the same app with a link that works: the owner is told of
  // it, "revoke all" on one web view leaves it, and revoking for the app ends it.
  const other = await createShare({ owner: "owner", site: siteG, body: { label: "Other view" } });
  const hostOf = (id: string) => `${id}.${config.proxyBaseDomain.trim().toLowerCase()}`;
  assert.deepEqual(await otherSharedWebViews("owner", siteF),
    [{ proxied_site_id: "site_g", display_name: "Site", endpoint_host: hostOf("site_g"), live_count: 1 }]);
  assert.deepEqual(await otherSharedWebViews("owner", siteG),
    [{ proxied_site_id: "site_f", display_name: "Site", endpoint_host: hostOf("site_f"), live_count: 2 }]);
  assert.deepEqual(await otherSharedWebViews("owner", siteA), []);
  assert.deepEqual(await otherSharedWebViews("intruder", siteF), []);
  assert.equal((await revokeShares({ owner: "owner", site: siteF })).length, 2);
  assert.equal(await siteHasLiveShare(db, "owner", "site_f"), true); // Still shared, through site_g.
  assert.equal((await otherSharedWebViews("owner", siteF))[0].live_count, 1);
  const elsewhere = (await listShares("owner", siteA)).liveCount + (await listShares("owner", siteB)).liveCount;
  assert.deepEqual(await revokeShares({ owner: "intruder", site: siteF, everyWebView: true }), []);
  assert.deepEqual(await revokeShares({ owner: "owner", site: siteF, everyWebView: true }), [other.share.shareId]);
  assert.equal(await siteHasLiveShare(db, "owner", "site_f"), false);
  assert.deepEqual(await otherSharedWebViews("owner", siteF), []);
  // No other app's links.
  assert.equal((await listShares("owner", siteA)).liveCount + (await listShares("owner", siteB)).liveCount, elsewhere);
  const appRevoke = await one(`select event_data from @audit_event where event_type = 'proxied_site.share_revoked'
    and event_data->>'share_id' = $1`, [other.share.shareId]);
  assert.deepEqual([appRevoke.event_data.proxied_site_id, appRevoke.event_data.scope, appRevoke.event_data.from_proxied_site_id],
    ["site_g", "app", "site_f"]);

  // An app with personal data: the owner must acknowledge exactly what it can read.
  await approveKey((text, params) => q(text, params), "1", "site_b");

  // A second web view of the same app (same machine and port) reaches the same
  // backend: sharing it needs the same acknowledgement, and the app counts as shared.
  const siteD = await site("site_d");
  assert.equal(await siteHasLiveShare(db, "owner", "site_b"), false);
  await assert.rejects(createShare({ owner: "owner", site: siteD, body: { label: "Twin" } }),
    (error: unknown) => error instanceof ShareError && error.code === "share_data_access_changed"
      && (error.details.data_access as Array<{ key_id: string }>)[0].key_id === "dak_1");
  const twin = await createShare({ owner: "owner", site: siteD, body: { label: "Twin", data_access_ack: ["dak_1"] } });
  assert.equal(await siteHasLiveShare(db, "owner", "site_b"), true); // Through site_d.
  await assert.rejects(createShare({ owner: "owner", site: siteB, body: { label: "Partner" } }),
    (error: unknown) => error instanceof ShareError && error.code === "share_data_access_changed"
      && (error.details.data_access as Array<{ key_id: string }>)[0].key_id === "dak_1");
  const data = await createShare({ owner: "owner", site: siteB, body: { label: "Partner", data_access_ack: ["dak_1"] } });
  // Personal data does not change the default: 24 hours.
  assert.equal(Math.round((data.share.expiresAt!.getTime() - data.share.createdAt.getTime()) / HOUR), 24);
  const partner = await acceptShare({ site: siteB, token: data.token });
  assert.ok(partner.ok);
  assert.equal(await siteHasLiveShare(db, "owner", "site_b"), true);
  assert.equal(await siteHasLiveShare(db, "owner", "site_c"), false); // Another app on the machine.

  // A key approved after sharing pauses the link until the owner confirms again.
  const suspended = await db.transaction((tx) => suspendSiteShares(tx, { owner: "owner", siteId: "site_b", reason: "app_key_approved" }));
  assert.deepEqual([...suspended].sort(), [data.share.shareId, twin.share.shareId].sort()); // Both web views of the app.
  assert.equal(await resolveGuestSession({ site: siteB, token: partner.guestToken }), null);
  assert.equal(await siteHasLiveShare(db, "owner", "site_b"), false);
  assert.equal(await siteHasLiveShare(db, "owner", "site_d"), false);
  await assert.rejects(confirmShare({ owner: "owner", site: siteB, shareId: data.share.shareId, dataAccessAck: [] }), ShareError);
  const confirmed = await confirmShare({ owner: "owner", site: siteB, shareId: data.share.shareId, dataAccessAck: ["dak_1"] });
  assert.equal(confirmed?.suspendedAt, null);
  assert.ok(await resolveGuestSession({ site: siteB, token: partner.guestToken }));
  assert.equal(await confirmShare({ owner: "intruder", site: siteB, shareId: data.share.shareId, dataAccessAck: ["dak_1"] }), null);

  // An expired site that is opened again does not get its old guests back.
  const siteE = await site("site_e");
  const grant = async () => new URL((await createViewerGrant({ viewer: owner, site: siteE })).bootstrapUrl)
    .searchParams.get("grant")!;
  const grantToken = await grant();
  const resultsForGrant = await Promise.all([1, 2].map(() => consumeViewerGrant({ endpointHost: siteE.endpointHost, grantToken })));
  assert.equal(resultsForGrant.filter((result) => result.ok).length, 1);
  const viewerSession = resultsForGrant.find((result) => result.ok);
  assert.ok(viewerSession?.ok);
  const unused = await grant();
  const old = await createShare({ owner: "owner", site: siteE, body: { label: "Old", expires_in_seconds: null, max_sessions: null } });
  const oldGuest = await acceptShare({ site: siteE, token: old.token });
  assert.ok(oldGuest.ok);
  const reopen = () => createOrReuseProxiedSite({ viewer: owner, machineId: "m1" as never, body: { target_host: "localhost", target_port: 3004,
    path: "/", reuse_existing: true, source: "agent", access_policy: "private_owner", display_metadata: {} } });
  assert.equal((await reopen()).site.proxiedSiteId, "site_e"); // Renewed while open: its links stay.
  assert.ok(await resolveGuestSession({ site: siteE, token: oldGuest.guestToken }));
  await q(`update @proxied_site set expires_at = now() - interval '1 minute' where proxied_site_id = 'site_e'`);
  assert.equal(await recordSiteStream(siteE, "owner", "op_test", "st_test"), false);
  const reopened = await reopen();
  assert.equal(reopened.site.proxiedSiteId, "site_e");
  assert.equal(reopened.site.endpointHost, siteE.endpointHost);
  assert.equal(await resolveViewerSession({ site: reopened.site, sessionToken: viewerSession.sessionToken }), null);
  assert.equal((await consumeViewerGrant({ endpointHost: siteE.endpointHost, grantToken: unused })).ok, false);
  assert.ok(reopened.site.expiresAt.getTime() > Date.now());
  assert.equal((await one(`select revoked_reason from @proxied_site_share where share_id = $1`, [old.share.shareId])).revoked_reason, "site_expired");
  assert.equal(await resolveGuestSession({ site: reopened.site, token: oldGuest.guestToken }), null);
  assert.deepEqual(await acceptShare({ site: reopened.site, token: old.token }), { ok: false });

  // Disabling the site revokes its links.
  const record = (row: ProxiedSiteRow) => recordSiteStream(row, "owner", "op_test", "st_test");
  assert.equal(await record(siteA), true);
  assert.equal(await record({ ...siteA, targetPort: 3001 }), false);
  await disableAuthorizedProxiedSite({ viewer: owner, proxiedSiteId: "site_a", reason: "agent_requested" });
  assert.equal((await site("site_a")).disableReason, "agent_requested");
  assert.equal(await record(siteA), false, "a stale site cannot start a stream after disable");
  const afterDisable = await one(`select count(*) filter (where revoked_reason = 'site_disabled')::int as n,
    count(*) filter (where revoked_at is null)::int as live from @proxied_site_share where proxied_site_id = 'site_a'`);
  assert.equal(afterDisable.live, 0);
  assert.equal(afterDisable.n, 3); // Family, Late and Studio: a link that never expires ends too.
  await assert.rejects(createShare({ owner: "owner", site: siteA, body: { label: "Too late" } }),
    (error: unknown) => error instanceof ShareError && error.code === "proxied_site_unavailable");

  const enabled = await updateAuthorizedProxiedSite({ viewer: owner, proxiedSiteId: "site_a", body: { enabled: true } });
  assert.ok(enabled?.enabled);
  assert.equal(enabled.endpointHost, siteA.endpointHost);
  assert.equal(await resolveGuestSession({ site: enabled, token: neverGuest.guestToken }), null);

  // Removing the machine revokes the rest, and their guests' sessions.
  await createShare({ owner: "owner", site: siteC, body: { label: "C", data_access_ack: ["dak_c"] } });
  await db.transaction((tx) => deleteMachine(tx, { owner: "owner", machineId: "m1" as never }));
  const afterDelete = await one(`select count(*) filter (where revoked_at is null)::int as live,
    count(*) filter (where revoked_reason = 'machine_deleted')::int as n from @proxied_site_share`);
  assert.equal(afterDelete.live, 0);
  assert.equal(afterDelete.n, 3); // Partner, Twin and C.
  assert.equal(await resolveGuestSession({ site: siteB, token: partner.guestToken }), null);
  assert.equal((await one(`select count(*)::int as n from @proxied_site_guest_session where revoked_at is null`)).n, 0);
});
