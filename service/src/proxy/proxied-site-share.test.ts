import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Pool } from "pg";
import { config } from "../config.js";
import { db, pool as servicePool } from "../db/client.js";
import { deleteMachine } from "../machines/revocation.js";
import {
  ShareError,
  buildGuestCookie,
  acceptShare,
  confirmShare,
  createShare,
  listShares,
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
import { disableAuthorizedProxiedSite, getAuthorizedProxiedSite, type ProxiedSiteRow } from "./proxied-site.js";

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
  for (const id of ["site_a", "site_b", "site_c"]) {
    await q(`insert into @proxied_site (proxied_site_id, machine_id, display_name, slug, endpoint_host, target_host, target_port,
      audit_correlation_id, expires_at, created_by_user_id)
      values ($1, 'm1', 'Site', $1, $1 || '.example', 'localhost', 3000, 'a', now() + interval '90 days', 'owner')`, [id]);
  }
  const site = async (id: string) => (await getAuthorizedProxiedSite(owner, id))!;
  const siteA = await site("site_a");
  const siteB = await site("site_b");

  // Works once: two browsers racing on Continue, exactly one gets in.
  const once = await createShare({ owner: "owner", site: siteA, body: { label: "Sam" } });
  assert.equal(once.share.maxSessions, 1);
  assert.match(once.link, /\/__bud\/share#[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(await peekShare({ site: siteA, token: once.token }), { state: "available", label: "Sam", once: true });
  assert.deepEqual(await peekShare({ site: siteB, token: once.token }), { state: "unavailable" });
  const raced = await Promise.all([1, 2, 3].map(() => acceptShare({ site: siteA, token: once.token, userAgent: "Mozilla/5.0 (iPhone) Safari/604.1" })));
  const admitted = raced.filter((result) => result.ok);
  assert.equal(admitted.length, 1);
  const used = (await listShares("owner", siteA))[0];
  assert.equal(used.sessionCount, 1);
  assert.equal(used.firstUsedBy, "Safari on iPhone");
  assert.equal(shareState(used, siteA), "used_up");
  assert.deepEqual(await peekShare({ site: siteA, token: once.token }), { state: "unavailable" });

  // The guest's cookie lets it in to this site only.
  const guestToken = admitted[0].ok ? admitted[0].guestToken : "";
  const guest = await resolveGuestSession({ site: siteA, token: guestToken });
  assert.equal(guest?.shareId, once.share.shareId);
  assert.equal(guest?.ownerUserId, "owner");
  assert.equal(await resolveGuestSession({ site: siteB, token: guestToken }), null);
  assert.equal(await resolveGuestSession({ site: siteA, token: "not-a-token" }), null);
  assert.equal((await one(`select count(*)::int as n from @audit_event where event_type = 'proxied_site.share_session_created'`)).n, 1);
  const audit = await one(`select user_id, created_by_user_id, event_data from @audit_event where event_type = 'proxied_site.share_session_created'`);
  assert.equal(audit.user_id, null);
  assert.equal(audit.created_by_user_id, "owner");
  assert.equal(JSON.stringify(audit.event_data).includes(guestToken), false);

  // More uses when the owner chooses them.
  const three = await createShare({ owner: "owner", site: siteA, body: { label: "Family", max_sessions: 3 } });
  const results = [];
  for (let i = 0; i < 4; i += 1) results.push((await acceptShare({ site: siteA, token: three.token })).ok);
  assert.deepEqual(results, [true, true, true, false]);

  // Revoking ends the guest's session at once.
  assert.deepEqual(await revokeShares({ owner: "owner", site: siteA, shareId: once.share.shareId }), [once.share.shareId]);
  assert.equal(await resolveGuestSession({ site: siteA, token: guestToken }), null);
  assert.deepEqual(await revokeShares({ owner: "intruder", site: siteA, shareId: three.share.shareId }), []);

  // An expired link is refused like a revoked one.
  const late = await createShare({ owner: "owner", site: siteA, body: { label: "Late" } });
  await q(`update @proxied_site_share set expires_at = now() - interval '1 second' where share_id = $1`, [late.share.shareId]);
  assert.deepEqual(await acceptShare({ site: siteA, token: late.token }), { ok: false });

  // A link that never expires, and whose guest keeps the web view open.
  await q(`update @proxied_site set expires_at = now() + interval '10 days' where proxied_site_id = 'site_a'`);
  const fading = await site("site_a");
  const never = await createShare({ owner: "owner", site: fading, body: { label: "Studio", expires_in_seconds: null } });
  assert.equal(never.share.expiresAt, null);
  assert.equal((await listShares("owner", fading)).find((row) => row.shareId === never.share.shareId)?.expiresAt, null);
  const neverGuest = await acceptShare({ site: fading, token: never.token });
  assert.ok(neverGuest.ok && neverGuest.expiresAt === null);
  assert.equal((await resolveGuestSession({ site: fading, token: neverGuest.ok ? neverGuest.guestToken : "" }))?.shareId, never.share.shareId);
  let renewedDays = 0;
  for (let i = 0; i < 50 && renewedDays < 80; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    renewedDays = (await one(`select extract(epoch from expires_at - now()) / 86400 as d from @proxied_site where proxied_site_id = 'site_a'`)).d;
  }
  assert.ok(renewedDays > 80, `site renewed by guest use (${renewedDays} days left)`);

  // An app with personal data: the owner must acknowledge exactly what it can read.
  await q(`insert into @data_access_request (id, invocation_id, thread_id, bud_id, machine_id, call_id, proxied_site_id, definition,
    definition_hash, status, version, decision_request, decision_idempotency_key, decided_by_user_id, decided_at, expires_at, created_by_user_id)
    values ('dar_1', 'inv', $1, 'bud', 'm1', 'call', 'site_b', $2, 'h', 'approved', 1, '{}', 'k', 'owner', now(), now() + interval '1 hour', 'owner')`,
  [randomUUID(), JSON.stringify({ app_label: "Workouts", data_access: { scopes: ["health.read"], contact_fields: [], health_types: ["workouts"],
    location_precision: "none", history_days: 90 } })]);
  await q(`insert into @data_app_key (id, request_id, verification_hash, status, version, ciphertext_digest, setup_expires_at, installed_at, created_by_user_id)
    values ('dak_1', 'dar_1', 'v', 'installed', 1, 'd', now(), now(), 'owner')`);
  await assert.rejects(createShare({ owner: "owner", site: siteB, body: { label: "Partner" } }),
    (error: unknown) => error instanceof ShareError && error.code === "share_data_access_changed"
      && (error.details.data_access as Array<{ key_id: string }>)[0].key_id === "dak_1");
  const data = await createShare({ owner: "owner", site: siteB, body: { label: "Partner", data_access_ack: ["dak_1"] } });
  // Personal data does not change the default: 24 hours.
  assert.equal(Math.round((data.share.expiresAt!.getTime() - data.share.createdAt.getTime()) / HOUR), 24);
  const partner = await acceptShare({ site: siteB, token: data.token });
  assert.ok(partner.ok);
  assert.equal(await siteHasLiveShare(db, "owner", "site_b"), true);

  // A key approved after sharing pauses the link until the owner confirms again.
  const suspended = await db.transaction((tx) => suspendSiteShares(tx, { owner: "owner", siteId: "site_b", reason: "app_key_approved" }));
  assert.deepEqual(suspended, [data.share.shareId]);
  assert.equal(await resolveGuestSession({ site: siteB, token: partner.guestToken }), null);
  assert.equal(await siteHasLiveShare(db, "owner", "site_b"), false);
  await assert.rejects(confirmShare({ owner: "owner", site: siteB, shareId: data.share.shareId, dataAccessAck: [] }), ShareError);
  const confirmed = await confirmShare({ owner: "owner", site: siteB, shareId: data.share.shareId, dataAccessAck: ["dak_1"] });
  assert.equal(confirmed?.suspendedAt, null);
  assert.ok(await resolveGuestSession({ site: siteB, token: partner.guestToken }));
  assert.equal(await confirmShare({ owner: "intruder", site: siteB, shareId: data.share.shareId, dataAccessAck: ["dak_1"] }), null);

  // Disabling the site revokes its links.
  await disableAuthorizedProxiedSite({ viewer: owner, proxiedSiteId: "site_a" });
  const afterDisable = await one(`select count(*) filter (where revoked_reason = 'site_disabled')::int as n,
    count(*) filter (where revoked_at is null)::int as live from @proxied_site_share where proxied_site_id = 'site_a'`);
  assert.equal(afterDisable.live, 0);
  assert.equal(afterDisable.n, 3); // Family, Late and Studio: a link that never expires ends too.
  await assert.rejects(createShare({ owner: "owner", site: siteA, body: { label: "Too late" } }),
    (error: unknown) => error instanceof ShareError && error.code === "proxied_site_unavailable");

  // Removing the machine revokes the rest, and their guests' sessions.
  const siteC = await site("site_c");
  await createShare({ owner: "owner", site: siteC, body: { label: "C" } });
  await db.transaction((tx) => deleteMachine(tx, { owner: "owner", machineId: "m1" as never }));
  const afterDelete = await one(`select count(*) filter (where revoked_at is null)::int as live,
    count(*) filter (where revoked_reason = 'machine_deleted')::int as n from @proxied_site_share`);
  assert.equal(afterDelete.live, 0);
  assert.equal(afterDelete.n, 2);
  assert.equal(await resolveGuestSession({ site: siteB, token: partner.guestToken }), null);
  assert.equal((await one(`select count(*)::int as n from @proxied_site_guest_session where revoked_at is null`)).n, 0);
});
