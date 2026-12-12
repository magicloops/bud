import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import test, { mock } from "node:test";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { auth } from "../auth/auth.js";
import { config } from "../config.js";
import { pool as servicePool } from "../db/client.js";
import { gatewayOrigin, hashToken } from "../proxy/proxied-site.js";
import { registerHttpDataPlaneForTest } from "../proxy/web-view-fixtures.js";
import {
  ProxyWebSocketRuntimeSession,
  clearProxyWebSocketRuntimeSessionsForTests,
  registerProxyWebSocketRuntimeSession,
} from "../proxy/proxy-ws-runtime.js";
import { endGuestStreams, openGuestStreamCount, trackGuestStream } from "../proxy/guest-streams.js";
import { privateCacheControl } from "../proxy/proxy-edge.js";
import { DaemonStateStore } from "../runtime/daemon-state.js";
import { GuestLimits } from "../proxy/guest-limits.js";
import { holdGuestStreamSlot, isReservedGatewayPath, registerProxiedSiteRoutes } from "./proxied-sites.js";

type Handler = (request: Record<string, unknown>, reply: Reply) => Promise<unknown> | unknown;
type WsHandler = (socket: Socket, request: Record<string, unknown>) => Promise<void>;

class Reply {
  statusCode = 200;
  payload: unknown;
  sent = false;
  headers: Record<string, string> = {};
  raw = new EventEmitter();
  status(code: number) { this.statusCode = code; return this; }
  code(code: number) { this.statusCode = code; return this; }
  header(name: string, value: string) { this.headers[name] = value; return this; }
  type(value: string) { this.headers["Content-Type"] = value; return this; }
  redirect(value: string) { this.statusCode = 302; this.headers.Location = value; this.sent = true; return this; }
  send(payload?: unknown) { this.payload = payload; this.sent = true; return this; }
}

class Socket {
  readonly OPEN = 1;
  readonly CONNECTING = 0;
  readyState = 1;
  closed: Array<{ code: number; reason: string }> = [];
  on() { return this; }
  once() { return this; }
  off() { return this; }
  sent = 0;
  send() { this.sent += 1; }
  close(code: number, reason: string) { this.closed.push({ code, reason }); this.readyState = 3; }
}

function createServer() {
  const handlers = new Map<string, Handler>();
  let wsHandler: WsHandler | undefined;
  const add = (method: string) => (path: string, handler: Handler) => { handlers.set(`${method} ${path}`, handler); };
  const server = {
    get: add("GET"), post: add("POST"), patch: add("PATCH"), delete: add("DELETE"),
    route(options: { method: string | string[]; url: string; handler: Handler; wsHandler?: WsHandler }) {
      const methods = Array.isArray(options.method) ? options.method : [options.method];
      for (const method of methods) handlers.set(`${method} ${options.url}`, options.handler);
      if (options.wsHandler) wsHandler = options.wsHandler;
    },
  } as unknown as FastifyInstance;
  return { server, handlers, ws: () => wsHandler! };
}

async function call(handler: Handler | undefined, request: Record<string, unknown>) {
  assert.ok(handler);
  const reply = new Reply();
  const result = await handler({ headers: {}, ip: "198.51.100.7", method: "GET", raw: new EventEmitter(), ...request }, reply);
  return { status: reply.statusCode, body: reply.sent ? reply.payload : result, headers: reply.headers };
}

const SESSION = {
  user: { id: "user-1", email: "owner@example.com", emailVerified: true, name: "Owner", image: null },
  session: { id: "session-1", expiresAt: new Date(Date.now() + 3600_000) },
};

test("reserved gateway paths are all of /__bud/", () => {
  assert.equal(isReservedGatewayPath("/__bud"), true);
  assert.equal(isReservedGatewayPath("/__bud/share"), true);
  assert.equal(isReservedGatewayPath("/__bud/anything/else"), true);
  assert.equal(isReservedGatewayPath("/__budget"), false);
  assert.equal(isReservedGatewayPath("/app/__bud/x"), false);
});

test("ending a share's streams leaves other shares' open, and a WebSocket over its daily bytes closes", (t) => {
  t.after(() => clearProxyWebSocketRuntimeSessionsForTests());
  const ended: string[] = [];
  const forget = trackGuestStream("pss_1", (reason) => ended.push(`one:${reason}`));
  trackGuestStream("pss_1", () => { throw new Error("already closed"); });
  trackGuestStream("pss_1", (reason) => ended.push(`two:${reason}`));
  trackGuestStream("pss_2", (reason) => ended.push(`other:${reason}`));
  assert.equal(openGuestStreamCount("pss_1"), 3);
  forget();
  forget();
  assert.equal(endGuestStreams(["pss_1", "pss_missing"], "share_revoked"), 2);
  assert.deepEqual(ended, ["two:share_revoked"]);

  // The message that takes the share over its cap is delivered; then the socket closes.
  const socket = new Socket();
  const frames: string[] = [];
  // Where the edge settles the operation and stream rows: every close the service makes, this one included.
  const settledFor: string[] = [];
  const session = new ProxyWebSocketRuntimeSession("ws_1", "op_1", "m1" as never, "site", socket as never,
    (frame) => { frames.push(String(frame.type)); return true; }, () => undefined,
    { onServiceClose: (reason) => settledFor.push(reason) });
  registerProxyWebSocketRuntimeSession(session);
  let left = 2;
  session.countBytes = () => (left -= 1) > 0;
  const message = { proto: "0.3", type: "proxy_ws_message" as const, id: "m", ts: 0, ext: {}, ws_session_id: "ws_1", message_type: "text" as const, data: "hello" };
  session.handleDaemonMessage(message as never);
  assert.equal(socket.closed.length, 0);
  session.handleDaemonMessage(message as never);
  assert.equal(socket.sent, 2);
  assert.equal(socket.closed[0]?.code, 1013);
  assert.equal(session.isComplete(), true);
  assert.ok(frames.includes("proxy_ws_close"));
  assert.deepEqual(settledFor, ["share_daily_bytes"]);
});

test("a guest whose browser left during admission takes no stream slot; one that stays gives it back on close", () => {
  const max = config.proxyShareMaxConcurrentStreams;
  const limits = new GuestLimits(Date.now, { load: async () => 0, add: async () => 0 });
  const request = (socketDestroyed = false) => ({ raw: { socket: { destroyed: socketDestroyed } } }) as never;
  const held = () => {
    // How many of the share's slots are taken: fill the rest and count.
    const taken: Array<() => void> = [];
    for (let slot = limits.acquireStream("s", max); slot; slot = limits.acquireStream("s", max)) taken.push(slot);
    taken.forEach((release) => release());
    return max - taken.length;
  };

  // The connection closed while the limits were being checked: its close was
  // emitted before anything listened, and will not be again.
  const gone = new Reply();
  Object.assign(gone.raw, { destroyed: true });
  assert.equal(holdGuestStreamSlot("s", request(), gone as never, limits), "gone");
  assert.equal(holdGuestStreamSlot("s", request(true), new Reply() as never, limits), "gone");
  assert.equal(held(), 0);
  assert.equal(gone.raw.listenerCount("close"), 0);

  // Still connected: a slot, given back when the connection closes, once.
  const open = new Reply();
  const release = holdGuestStreamSlot("s", request(), open as never, limits);
  assert.equal(typeof release, "function");
  assert.equal(held(), 1);
  open.raw.emit("close");
  assert.equal(held(), 0);
  (release as () => void)();
  assert.equal(held(), 0);

  // Every slot taken: refused, and nothing left listening.
  const all = Array.from({ length: max }, () => holdGuestStreamSlot("s", request(), new Reply() as never, limits));
  const refused = new Reply();
  assert.equal(holdGuestStreamSlot("s", request(), refused as never, limits), "full");
  assert.equal(refused.raw.listenerCount("close"), 0);
  all.forEach((slot) => (slot as () => void)());
  assert.equal(held(), 0);
});

test("a proxied response is cached privately and checked before reuse, whatever the app sent", () => {
  assert.equal(privateCacheControl(undefined), "private, no-cache");
  assert.equal(privateCacheControl("public, max-age=31536000, immutable"), "private, no-cache");
  assert.equal(privateCacheControl("no-store"), "private, no-store");
  assert.equal(privateCacheControl("max-age=0, No-Store"), "private, no-store");
});

const local = () => ["localhost", "127.0.0.1", "::1"].includes(new URL(config.databaseUrl).hostname);

test("guests reach only their site, get Bud's own pages, and never cause daemon work when refused", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async (t) => {
  assert.ok(local());
  const isolated = `share_routes_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: config.databaseUrl, max: 2 });
  servicePool.on("connect", (client) => { void client.query(`set search_path to "${isolated}", public`); });
  config.proxyUnverifiedShareOwners.add("user-1");
  const sharing = config.proxySharingEnabled;
  const perGuest = config.proxyGuestRequestsPerMinute;
  t.after(async () => {
    config.proxySharingEnabled = sharing;
    config.proxyGuestRequestsPerMinute = perGuest;
    mock.restoreAll();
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

  const host = (slug: string) => `${slug}.${config.proxyBaseDomain}`;
  await q(`insert into @machine (machine_id, installation_id, name, os, arch, status, device_secret, created_by_user_id)
    values ('m1', 'inst_1', 'laptop', 'darwin', 'arm64', 'offline', 'secret', 'user-1')`);
  for (const [id, owner] of [["site_a", "user-1"], ["site_b", "user-1"], ["site_x", "user-2"]]) {
    await q(`insert into @proxied_site (proxied_site_id, machine_id, display_name, slug, endpoint_host, target_host, target_port,
      audit_correlation_id, expires_at, created_by_user_id)
      values ($1, 'm1', 'Secret project', $1, $2, 'localhost', 3000, 'a', now() + interval '90 days', $3)`, [id, host(id), owner]);
  }
  await q(`insert into @proxied_site_viewer_session (viewer_session_id, proxied_site_id, machine_id, user_id, token_hash, expires_at, last_refreshed_at)
    values ('pvs_1', 'site_a', 'm1', 'user-1', $1, now() + interval '1 hour', now())`, [hashToken("owner-cookie-token")]);

  let daemonWork = 0;
  mock.method(DaemonStateStore.prototype, "createOperation", async () => { daemonWork += 1; throw new Error("no daemon work expected"); });
  let signedIn: typeof SESSION | null = SESSION;
  mock.method(auth.api, "getSession", async () => signedIn as never);

  const { server, handlers, ws } = createServer();
  await registerProxiedSiteRoutes(server);
  const gatewayGet = handlers.get("GET /*");
  const gatewayPost = handlers.get("POST /*");
  const siteParams = (id: string) => ({ params: { proxiedSiteId: id } });

  // Off: every share route and guest endpoint is a 404.
  config.proxySharingEnabled = false;
  assert.equal((await call(handlers.get("GET /api/proxied-sites/:proxiedSiteId/shares"), siteParams("site_a"))).status, 404);
  assert.equal((await call(gatewayGet, { headers: { host: host("site_a") }, url: "/__bud/share" })).status, 404);
  config.proxySharingEnabled = true;

  // Owner routes: 401 signed out, 404 for another owner's site.
  signedIn = null;
  assert.equal((await call(handlers.get("GET /api/proxied-sites/:proxiedSiteId/shares"), siteParams("site_a"))).status, 401);
  signedIn = SESSION;
  assert.equal((await call(handlers.get("GET /api/proxied-sites/:proxiedSiteId/shares"), siteParams("site_x"))).status, 404);
  assert.equal((await call(handlers.get("POST /api/proxied-sites/:proxiedSiteId/shares"), { ...siteParams("site_x"), body: { label: "x" } })).status, 404);
  assert.equal((await call(handlers.get("DELETE /api/proxied-sites/:proxiedSiteId/shares"), siteParams("site_x"))).status, 404);

  const expected_target = { machine_id: "m1", target_host: "localhost", target_port: 3000, app_id: null, generation: null };
  const make = (body: object) => call(handlers.get("POST /api/proxied-sites/:proxiedSiteId/shares"),
    { ...siteParams("site_a"), body: { label: "Sam", ...body } });
  assert.equal((await make({})).status, 400);
  for (const change of [{ target_host: "127.0.0.1" }, { target_port: 3001 }, { machine_id: "m2" }, { app_id: "old", generation: 1 }]) {
    assert.equal((await make({ expected_target: { ...expected_target, ...change } })).status, 409);
  }
  const created = await make({ expected_target });
  assert.equal(created.status, 201);
  const { link, share } = created.body as { link: string; share: { share_id: string; state: string } };
  assert.equal(share.state, "active");
  const confirm = handlers.get("POST /api/proxied-sites/:proxiedSiteId/shares/:shareId/confirm");
  assert.equal((await call(confirm, {
    params: { proxiedSiteId: "site_a", shareId: share.share_id },
    body: { expected_target: { ...expected_target, target_port: 3001 }, data_access_ack: [] },
  })).status, 409);
  assert.ok(link.startsWith(`${gatewayOrigin(host("site_a"))}/__bud/share#`));
  const token = link.split("#")[1];
  const listed = await call(handlers.get("GET /api/proxied-sites/:proxiedSiteId/shares"), siteParams("site_a"));
  assert.equal(JSON.stringify(listed.body).includes(token), false);
  assert.equal((listed.body as { shares: unknown[] }).shares.length, 1);
  assert.equal((listed.body as { live_count: number }).live_count, 1);
  assert.equal((listed.body as { machine_name: string }).machine_name, "laptop");

  // The landing page changes nothing, sets no cookie, and names nobody.
  const landing = await call(gatewayGet, { headers: { host: host("site_a") }, url: "/__bud/share" });
  assert.equal(landing.status, 200);
  assert.match(landing.headers["Content-Security-Policy"], /default-src 'none'/);
  assert.equal(landing.headers["X-Robots-Tag"], "noindex, nofollow");
  assert.equal(landing.headers["Referrer-Policy"], "no-referrer");
  assert.equal(landing.headers["Cache-Control"], "no-store");
  assert.equal(landing.headers["Set-Cookie"], undefined);
  assert.equal(String(landing.body).includes("Secret project"), false);
  assert.equal(String(landing.body).includes("laptop"), false);

  // Other reserved paths never reach the app.
  assert.equal((await call(gatewayGet, { headers: { host: host("site_a") }, url: "/__bud/other" })).status, 404);
  assert.equal((await call(gatewayPost, { method: "POST", headers: { host: host("site_a") }, url: "/__bud" })).status, 404);

  const origin = gatewayOrigin(host("site_a"));
  const post = (path: string, headers: Record<string, string>, body: unknown) =>
    call(gatewayPost, { method: "POST", headers: { host: host("site_a"), ...headers }, url: path, body });

  assert.deepEqual((await post("/__bud/share/peek", {}, { token })).body, { state: "available", label: "Sam", once: true });
  // Accept needs the landing page's origin.
  assert.equal((await post("/__bud/share/accept", { origin: "https://evil.example" }, { token })).status, 403);
  // The owner opening their own link doesn't use it up.
  assert.deepEqual((await post("/__bud/share/accept", { origin, cookie: `${config.proxyViewerCookieName}=owner-cookie-token` }, { token })).body,
    { state: "owner_link" });
  assert.equal((await one(`select session_count from @proxied_site_share`)).session_count, 0);

  assert.deepEqual((await post("/__bud/share/accept", { origin }, { token })).body, { state: "not_available_now" });
  assert.equal((await one(`select session_count from @proxied_site_share`)).session_count, 0);
  const tracker = registerHttpDataPlaneForTest("m1");
  const accepted = await post("/__bud/share/accept", { origin, "user-agent": "Mozilla/5.0 (iPhone) Safari/604.1" }, { token });
  tracker.isActive = () => false;
  assert.deepEqual(accepted.body, { state: "accepted", redirect: "/" });
  const cookie = accepted.headers["Set-Cookie"];
  assert.match(cookie, new RegExp(`^${config.proxyGuestCookieName}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; Max-Age=\\d+; SameSite=Lax`));
  const guestCookie = cookie.split(";")[0];
  // Used: the second browser is told it no longer works.
  assert.deepEqual((await post("/__bud/share/accept", { origin }, { token })).body, { state: "unavailable" });
  assert.deepEqual((await post("/__bud/share/peek", {}, { token })).body, { state: "unavailable" });

  // The guest's request: the machine is offline, so Bud's own page, and no daemon work.
  const page = await call(gatewayGet, { headers: { host: host("site_a"), cookie: guestCookie, accept: "text/html" }, url: "/" });
  assert.equal(page.status, 424);
  assert.match(String(page.body), /isn't available right now/);
  assert.equal(String(page.body).includes("laptop"), false);
  const json = await call(gatewayGet, { headers: { host: host("site_a"), cookie: guestCookie }, url: "/api/data" });
  assert.deepEqual({ status: json.status, body: json.body }, { status: 424, body: { error: "not_available" } });

  // Another origin's page cannot change anything with the guest's or the owner's
  // cookie: web views are sibling hosts, one site to a browser. Its own pages can.
  const sibling = gatewayOrigin(host("site_b"));
  for (const cookieHeader of [guestCookie, `${config.proxyViewerCookieName}=owner-cookie-token`]) {
    const forged = await call(gatewayPost, { method: "POST", headers: { host: host("site_a"), cookie: cookieHeader, origin: sibling }, url: "/api/delete" });
    assert.deepEqual({ status: forged.status, body: forged.body }, { status: 403, body: { error: "cross_origin_request" } });
  }
  assert.equal((await call(gatewayPost, { method: "POST", headers: { host: host("site_a"), cookie: guestCookie, origin }, url: "/api/save" })).status, 424);
  assert.equal((await call(gatewayPost, { method: "POST", headers: { host: host("site_a"), cookie: guestCookie }, url: "/api/save" })).status, 424);

  // A guest's browser installs no service worker: one would outlive the visit and run on Bud's share page.
  const worker = await call(gatewayGet, { headers: { host: host("site_a"), cookie: guestCookie, "service-worker": "script" }, url: "/sw.js" });
  assert.deepEqual({ status: worker.status, body: worker.body }, { status: 403, body: { error: "service_worker_not_available" } });

  // A guest of one site is nobody on another.
  const elsewhere = await call(gatewayGet, { headers: { host: host("site_b"), cookie: guestCookie, accept: "text/html" }, url: "/" });
  assert.equal(elsewhere.status, 401);
  assert.match(String(elsewhere.body), /no longer works/);

  // Over its limit, refused before any daemon work.
  config.proxyGuestRequestsPerMinute = 4; // The guest has made four requests this minute.
  const limited = await call(gatewayGet, { headers: { host: host("site_a"), cookie: guestCookie }, url: "/" });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers["Retry-After"]) > 0);
  config.proxyGuestRequestsPerMinute = perGuest;

  // WebSocket upgrades take the same guest session.
  const socket = new Socket();
  await ws()(socket, { headers: { host: host("site_b"), cookie: guestCookie }, url: "/@vite/client" });
  assert.deepEqual(socket.closed, [{ code: 1008, reason: "proxy viewer unauthorized" }]);
  // And only from the web view's own pages, for a guest and for the owner.
  for (const cookieHeader of [guestCookie, `${config.proxyViewerCookieName}=owner-cookie-token`]) {
    const crossOrigin = new Socket();
    await ws()(crossOrigin, { headers: { host: host("site_a"), cookie: cookieHeader, origin: sibling }, url: "/@vite/client" });
    assert.deepEqual(crossOrigin.closed, [{ code: 1008, reason: "origin not allowed" }]);
  }
  const sameOrigin = new Socket();
  await ws()(sameOrigin, { headers: { host: host("site_a"), cookie: `${config.proxyViewerCookieName}=owner-cookie-token`, origin }, url: "/@vite/client" });
  assert.equal(sameOrigin.closed[0]?.code, 1013); // Let in; the machine is offline.

  // Revoked: the next navigation gets the page.
  const revoked = await call(handlers.get("DELETE /api/proxied-sites/:proxiedSiteId/shares/:shareId"),
    { params: { proxiedSiteId: "site_a", shareId: share.share_id } });
  assert.equal((revoked.body as { share: { state: string } }).share.state, "revoked");
  const after = await call(gatewayGet, { headers: { host: host("site_a"), cookie: guestCookie, accept: "text/html" }, url: "/" });
  assert.equal(after.status, 401);
  assert.match(String(after.body), /no longer works/);
  assert.equal((await call(handlers.get("DELETE /api/proxied-sites/:proxiedSiteId/shares/:shareId"),
    { params: { proxiedSiteId: "site_a", shareId: "pss_missing" } })).status, 404);

  // Turning sharing off refuses guest sessions already made.
  const second = await make({ label: "Lee", expected_target, expires_in_seconds: null, max_sessions: null });
  assert.equal((second.body as { share: { expires_at: null } }).share.expires_at, null);
  const secondToken = (second.body as { link: string }).link.split("#")[1];
  tracker.isActive = () => true;
  const secondCookie = (await post("/__bud/share/accept", { origin }, { token: secondToken })).headers["Set-Cookie"].split(";")[0];
  tracker.isActive = () => false;
  assert.equal((await call(gatewayGet, { headers: { host: host("site_a"), cookie: secondCookie }, url: "/" })).status, 424);
  config.proxySharingEnabled = false;
  assert.equal((await call(gatewayGet, { headers: { host: host("site_a"), cookie: secondCookie }, url: "/" })).status, 401);
  config.proxySharingEnabled = true;

  // Revoke all.
  assert.deepEqual((await call(handlers.get("DELETE /api/proxied-sites/:proxiedSiteId/shares"), siteParams("site_a"))).body, { revoked: 1 });
  assert.equal(daemonWork, 0);
});
