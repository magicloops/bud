import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { db, pool } from "../db/client.js";
import {
  budMachineTable, budTable, machineTable, proxiedSiteShareTable, proxiedSiteTable,
  threadTable, threadWebViewTable,
} from "../db/schema.js";
import { ListenerState, publishListenerState } from "../proxy/listener-state.js";
import { endpointHostForSlug, gatewayOrigin, serializeProxiedSite } from "../proxy/proxied-site.js";
import { LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE } from "../proxy/proxy-session.js";
import { registerHttpDataPlaneForTest } from "../proxy/web-view-fixtures.js";
import { deleteDataPlaneSessionTrackerIfCurrent } from "../transport/data-plane-router.js";
import { builtInSkill } from "./skills/index.js";
import { AGENT_SYSTEM_PROMPT } from "./system-prompt.js";
import { loopbackUrl, WEB_VIEW_NOTE, WebViewToolExecutor } from "./web-view-tool-executor.js";

test("loopbackUrl gives the app's address on the machine for each loopback host", () => {
  assert.equal(loopbackUrl("127.0.0.1", 4173, "/"), "http://127.0.0.1:4173/");
  assert.equal(loopbackUrl("localhost", 5173, "/app?x=1"), "http://localhost:5173/app?x=1");
  assert.equal(loopbackUrl("::1", 8080, "docs"), "http://[::1]:8080/docs");
});

test("the web-view skill and tool agree on owner links and local checks", () => {
  assert.match(WEB_VIEW_NOTE, /401 proxy_viewer_unauthorized/);
  for (const guidance of [WEB_VIEW_NOTE, builtInSkill("web-view")!.body]) {
    assert.match(guidance, /local_url/);
    assert.match(guidance, /Markdown/);
    assert.match(guidance, /web_view\.view_url/);
    assert.match(guidance, /browser_exec/);
  }
  const frontend = builtInSkill("frontend")!.body;
  assert.match(AGENT_SYSTEM_PROMPT, /web-view skill.*web_view_list.*guest links/);
  assert.match(frontend, /web-view skill/);
  assert.match(builtInSkill("browser")!.body, /web-view skill.*local_url/);
  assert.match(builtInSkill("web-view")!.body, /Before launching.*web_view_list.*target_port/);
  assert.match(frontend, /pipefail/);
  assert.match(frontend, /mobile device emulation/);
  assert.match(frontend, /Report the sizes and modes checked/);
});

test("the agent sees nothing about share links: no share fields, no share module", async () => {
  // Every web view payload is built from serializeProxiedSite (plan/web-view-sharing: no agent tool for shares).
  const site = serializeProxiedSite({
    proxiedSiteId: "site_1", machineId: "m1", operationId: null, activeStreamId: null, displayName: "App", slug: "app-1",
    endpointHost: "app-1.example", targetScheme: "http", targetHost: "localhost", targetPort: 3000, defaultPath: "/",
    accessPolicy: "private_owner", enabled: true, disabledAt: null, disabledByUserId: null, disableReason: null,
    displayMetadata: {}, auditCorrelationId: "a", expiresAt: new Date(Date.now() + 60_000), lastAccessedAt: null,
    lastRenewedAt: null, tenantId: null, createdByUserId: "owner", createdAt: new Date(), updatedAt: new Date(),
  } as never);
  assert.deepEqual(Object.keys(site).filter((key) => /share|guest|token/i.test(key)), []);
  const dir = fileURLToPath(new URL(".", import.meta.url));
  for (const file of await readdir(dir)) {
    if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
    assert.doesNotMatch(await readFile(join(dir, file), "utf8"), /proxied-site-share|proxied-site-shares/, file);
  }
});

test("agent preview uses the granted machine, saved port history and observed listener state", {
  skip: process.env.BUD_DATA_DB_TEST !== "1",
}, async t => {
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(new URL(config.databaseUrl).hostname));
  const schema = "preview_" + randomUUID().replaceAll("-", "");
  // This file owns its service pool. No fallback to development data.
  pool.on("connect", client => { void client.query(`set search_path to "${schema}"`); });
  await pool.query(`create schema "${schema}"`);
  t.after(async () => {
    try { await pool.query(`drop schema "${schema}" cascade`); }
    finally { await pool.end(); }
  });
  for (const name of ["machine", "bud", "bud_machine", "thread", "thread_web_view", "proxied_site",
    "proxied_site_share", "audit_event"]) {
    await pool.query(`create table "${name}" (like public."${name}" including all)`);
  }

  const createdByUserId = "owner", machineId = "machine", budId = "bud", threadId = randomUUID();
  await db.insert(machineTable).values({ machineId, createdByUserId, name: "Test", os: "test", arch: "test" });
  await db.insert(budTable).values({ budId, createdByUserId, name: "Test", originMachineId: machineId });
  await db.insert(budMachineTable).values({ budId, machineId, createdByUserId, isDefault: true });
  await db.insert(threadTable).values({ threadId, budId, createdByUserId });

  const site = (slug: string, targetPort: number) => ({
    proxiedSiteId: slug, machineId, createdByUserId, slug, displayName: slug,
    targetHost: "localhost", targetPort, auditCorrelationId: slug, endpointHost: endpointHostForSlug(slug),
    expiresAt: new Date(Date.now() + 3600_000), updatedAt: new Date(0),
  });
  await db.insert(proxiedSiteTable).values([
    site("old", 4173),
    { ...site("expired", 4173), targetHost: "::1", expiresAt: new Date(0) },
    { ...site("disabled", 4173), targetHost: "127.0.0.1", enabled: false },
    { ...site("other-machine", 4173), machineId: "another" },
    { ...site("other-owner", 4173), createdByUserId: "another" },
    ...Array.from({ length: 50 }, (_, i) => ({ ...site(`recent-${i}`, 5000 + i), updatedAt: new Date() })),
  ]);
  const [link] = await db.insert(proxiedSiteShareTable).values({
    machineId, createdByUserId, proxiedSiteId: "old", shareId: "share-private",
    label: "private-label", tokenHash: "private-hash", expiresAt: null,
  }).returning();

  const executor = new WebViewToolExecutor({} as never, false);
  const list = (targetPort?: unknown, owner = createdByUserId) => executor.execute(threadId, {
    type: "tool_call", tool: "web_view.list", callId: randomUUID(), targetPort,
  }, owner);
  const open = (path: string) => executor.execute(threadId, {
    type: "tool_call", tool: "web_view.open", callId: randomUUID(), targetPort: 4174, path, title: "New project",
  }, createdByUserId);
  const tracker = registerHttpDataPlaneForTest(machineId);
  t.after(() => { deleteDataPlaneSessionTrackerIfCurrent(tracker); });
  const state = new ListenerState("watch", [4173, 4174].map(target_port => ({ target_host: "localhost", target_port })));
  const unpublish = publishListenerState(machineId, { owner: createdByUserId, state, current: () => true });
  t.after(unpublish);
  function report(sequence: number, running: boolean) {
    state.accept({
      watch_id: "watch", sequence, snapshot: true,
      listeners: [4173, 4174].map(target_port => {
        const status = target_port === 4174 && running ? "running" : "stopped";
        return { target_host: "localhost", target_port, state: status, ipv4: status, ipv6: null };
      }),
    }, Date.now());
  }
  report(1, false);

  const recent = await list();
  assert.equal(recent.result.proxiedSites?.length, 50);
  assert.ok(recent.result.proxiedSites?.every(row => row.target_port !== 4173));
  const checked = await list(4173);
  assert.deepEqual(checked.args, { target_port: 4173 });
  assert.deepEqual(checked.result.proxiedSites?.map(row => row.proxied_site_id).sort(), ["disabled", "expired", "old"]);
  assert.equal(checked.result.proxiedSites?.find(row => row.proxied_site_id === "old")?.listener_state, "stopped");
  assert.doesNotMatch(JSON.stringify(checked.payload), /private-label|private-hash|share-private/);
  assert.match(checked.summary, /3 saved web views on port 4173/);
  assert.match(checked.summary, /WebSocket proxy transport unavailable/);
  assert.deepEqual((await list(4174)).result.proxiedSites, []);
  for (const port of [0, -1, 65536, 1.5, "4173"]) {
    const invalid = await list(port);
    assert.equal(invalid.result.error, "invalid_proxy_port");
    assert.equal(invalid.result.proxiedSites, undefined);
  }
  assert.equal((await list(4173, "another")).result.error, "thread_not_found");

  const first = await open("/");
  assert.equal(first.result.error, undefined);
  assert.equal(first.result.proxiedSite?.listener_state, "stopped");
  assert.match(first.summary, /last check found no listener/);
  assert.match(first.summary, /WebSocket proxy transport unavailable/);
  assert.doesNotMatch(first.summary, /preview is available|HMR/);
  const selected = first.result.proxiedSite!;
  assert.notEqual(selected.proxied_site_id, "old");
  assert.equal(selected.display_name, "New project");
  assert.deepEqual(await db.select().from(proxiedSiteShareTable), [link]);

  report(2, true);
  tracker.streams.add(LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE);
  const path = "/reports?period=week#chart";
  const again = await open(path);
  const origin = gatewayOrigin(String(selected.endpoint_host));
  assert.equal(again.result.proxiedSite?.proxied_site_id, selected.proxied_site_id);
  assert.equal(again.result.proxiedSite?.listener_state, "running");
  assert.match(again.summary, /last check found a listener/);
  assert.match(again.summary, /HTTP and WebSocket proxy transports are ready/);
  assert.doesNotMatch(again.summary, /period=week|chart/);
  assert.equal(again.result.proxiedSite?.view_url, origin + "/");
  assert.equal(again.result.webView?.view_url, origin + path);
  assert.equal(again.payload.local_url, "http://localhost:4174" + path);
  assert.equal((await list(4173)).result.webView?.view_url, origin + path);
  assert.equal((await db.select().from(threadWebViewTable)).length, 1);

  const failed = await open("//invalid.example/");
  assert.equal(failed.result.error, "invalid_proxy_path");
  assert.equal(failed.payload.web_view, undefined);
  unpublish();
  const unknown = await open("/reports?invite=private#secret");
  assert.equal(unknown.result.proxiedSite?.listener_state, "unknown");
  assert.match(unknown.summary, /Listener state is unknown/);
  assert.doesNotMatch(unknown.summary, /private|secret/);
  assert.equal((await list(4174)).result.proxiedSites?.[0].listener_state, "unknown");

  deleteDataPlaneSessionTrackerIfCurrent(tracker);
  for (const offline of [await open("/"), await list()]) {
    assert.equal(offline.result.errorCode, "MACHINE_DISCONNECTED");
    assert.equal(offline.result.retryable, true);
    assert.match(offline.summary, /unavailable/);
  }
  await db.delete(budMachineTable);
  assert.equal((await list(4173)).result.error, "no_machine");
});
