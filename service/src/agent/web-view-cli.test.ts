import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { config } from "../config.js";
import { db, pool } from "../db/client.js";
import {
  budMachineTable, budTable, machineTable, proxiedSiteShareTable, proxiedSiteTable,
  threadTable, threadWebViewTable, terminalSessionTable, transportSessionTable, agentInvocationTable, terminalCliActionTable, auditEventTable,
} from "../db/schema.js";
import { ListenerState, publishListenerState } from "../proxy/listener-state.js";
import { endpointHostForSlug, gatewayOrigin, serializeProxiedSite } from "../proxy/proxied-site.js";
import { LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE } from "../proxy/proxy-session.js";
import { registerHttpDataPlaneForTest } from "../proxy/web-view-fixtures.js";
import { deleteDataPlaneSessionTrackerIfCurrent } from "../transport/data-plane-router.js";
import { builtInSkill } from "./skills/index.js";
import { AGENT_SYSTEM_PROMPT } from "./system-prompt.js";
import { loopbackUrl, webViewCommand, webViewNotice, type WebViewCommand } from "./web-view-cli.js";
import { TerminalCliStore, type CliInput } from "./terminal-cli-store.js";

test("loopbackUrl gives the app's address on the machine for each loopback host", () => {
  assert.equal(loopbackUrl("127.0.0.1", 4173, "/"), "http://127.0.0.1:4173/");
  assert.equal(loopbackUrl("localhost", 5173, "/app?x=1"), "http://localhost:5173/app?x=1");
  assert.equal(loopbackUrl("::1", 8080, "docs"), "http://[::1]:8080/docs");
});

test("the web-view skill and CLI agree on owner links and local checks", () => {
  const guidance = builtInSkill("web-view")!.body;
  assert.match(guidance, /401 proxy_viewer_unauthorized/);
  assert.match(guidance, /local_url/);
  assert.match(guidance, /Markdown/);
  assert.match(guidance, /web_view\.view_url/);
  assert.match(guidance, /browser skill.*bud browser exec/);
  const frontend = builtInSkill("frontend")!.body;
  assert.match(AGENT_SYSTEM_PROMPT, /web-view skill.*bud web-view list.*guest links/);
  assert.match(frontend, /web-view skill/);
  const browser = builtInSkill("browser")!;
  assert.match(browser.body, /web-view skill.*local_url/);
  assert.match(AGENT_SYSTEM_PROMPT, /Load the browser skill/);
  for (const content of [AGENT_SYSTEM_PROMPT, guidance, frontend, browser.description, browser.body]) {
    assert.doesNotMatch(content, /browser_exec|browser_request_handoff/);
  }
  for (const fragment of ["bud browser exec --file -", "repl.emitImage", "bud browser handoff --reason",
    "human-initiated", "Exit 5", "Stop the script", "fresh snapshot", "browser_private_or_paused"]) {
    assert.ok(browser.body.includes(fragment), fragment);
  }
  assert.match(builtInSkill("web-view")!.body, /Before launching.*bud web-view list --port/);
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
    "proxied_site_share", "audit_event", "terminal_session", "transport_session", "agent_invocation", "thread_wait",
    "proxied_site_viewer_session", "proxied_site_viewer_grant", "proxied_site_guest_session"]) {
    await pool.query(`create table "${name}" (like public."${name}" including all)`);
  }

  for (const migration of ["0091_terminal_cli", "0092_terminal_web_views", "0093_terminal_browser_exec", "0094_terminal_browser_handoff", "0097_cli_contacts", "0098_cli_location_places", "0099_cli_health", "0100_app_installations"]) {
    const source = await readFile(new URL(`../../drizzle/migrations/${migration}.sql`, import.meta.url), "utf8");
    if (migration >= "0098") {
      for (const stmt of source.split("--> statement-breakpoint")) if (stmt.trim().startsWith('ALTER TABLE "terminal_cli_action"')) await pool.query(stmt);
      continue;
    }
    await pool.query(source.replaceAll('"public".', ""));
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

  const store = new TerminalCliStore();
  const source = { machineId, sessionId: "sess_" + ulid(), transportId: "ts_control_data", bindingId: ulid(), shellGeneration: "a".repeat(64) };
  await db.insert(terminalSessionTable).values({ sessionId: source.sessionId, threadId, machineId, createdByUserId, state: "active", handle: "t1" });
  await db.insert(transportSessionTable).values({ machineId, transportSessionId: source.transportId, transportKind: "websocket" });
  assert.ok(await store.bind(source));
  const input = async (webView: WebViewCommand): Promise<CliInput> => ({
    ...source, requestId: ulid(), targetRequestId: null, deadline: new Date(Date.now() + 5000),
    generation: (await store.generations(source.transportId))[0].generation, operation: webView.operation, webView,
  });
  async function run(command: WebViewCommand) {
    const req = await input(command);
    const action = await store.admit(req, () => true);
    assert.ok(typeof action !== "string", String(action));
    if (action.state === "queued") assert.ok(await store.work("worker"));
    const response = await store.deliver(action, command);
    assert.equal(response?.code, "OK");
    return { ...response!.result!, requestId: req.requestId } as {
      requestId: string; proxied_sites: Record<string, unknown>[]; proxied_site: Record<string, unknown>;
      local_url: string; web_view: { view_url: string } | null; detached: boolean; disabled: boolean;
      websocket_transport: { available: boolean };
    };
  }
  const list = (target_port: number) => run({ operation: "web_view.list", target_port });
  const open = (path: string) => run({ operation: "web_view.open", path, target_port: 4174, title: "New project" });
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

  const all = await input({ operation: "web_view.list" });
  const allAction = await store.admit(all, () => true);
  assert.ok(typeof allAction !== "string");
  const page = (await store.deliver(allAction, all.webView))?.result;
  assert.equal((page?.proxied_sites as unknown[]).length, 50);
  assert.equal(typeof page?.next_after, "string");
  assert.equal((await run({ operation: "web_view.list", after: String(page?.next_after) })).proxied_sites.length, 3);
  const checked = await list(4173);
  assert.deepEqual(checked.proxied_sites.map(row => row.proxied_site_id).sort(), ["disabled", "expired", "old"]);
  assert.equal(checked.proxied_sites.find(row => row.proxied_site_id === "old")?.listener_state, "stopped");
  assert.doesNotMatch(JSON.stringify(checked), /private-label|private-hash|share-private/);
  assert.equal(checked.websocket_transport.available, false);
  assert.deepEqual((await list(4174)).proxied_sites, []);
  for (const port of [0, -1, 65536, 1.5, "4173"]) {
    assert.equal(webViewCommand.safeParse({ operation: "web_view.list", target_port: port }).success, false);
  }
  const first = await open("/");
  const selected = first.proxied_site;
  assert.equal(selected.listener_state, "stopped");
  assert.equal(selected.display_name, "New project");
  assert.equal(selected.target_host, "localhost");
  report(2, true);
  tracker.streams.add(LOCALHOST_WEBSOCKET_PROXY_STREAM_TYPE);
  const path = "/reports?period=week#chart";
  const again = await open(path);
  assert.equal(again.proxied_site.proxied_site_id, selected.proxied_site_id);
  assert.equal(again.proxied_site.listener_state, "running");
  assert.equal(again.websocket_transport.available, true);
  assert.equal(again.web_view?.view_url, gatewayOrigin(String(selected.endpoint_host)) + path);
  assert.equal(again.local_url, "http://localhost:4174" + path);
  assert.equal((await list(4173)).web_view?.view_url, again.web_view?.view_url);
  assert.equal((await db.select().from(threadWebViewTable)).length, 1);
  assert.equal(await webViewNotice(threadId, createdByUserId, first.requestId), null);
  assert.equal(await webViewNotice(threadId, "another", again.requestId), null);
  assert.equal((await webViewNotice(threadId, createdByUserId, again.requestId))?.action, "open");
  assert.doesNotMatch(JSON.stringify(await db.select().from(terminalCliActionTable)), /period=week|chart/);
  assert.deepEqual(await db.select().from(proxiedSiteShareTable), [link]);
  await assert.rejects(open("//bad"), { code: "invalid_proxy_path" });
  const addressed = { operation: "web_view.open", target_port: 4174, path: "/", target_host: "127.0.0.1" } as const;
  await assert.rejects(run(addressed), { code: "proxied_site_overlap" });
  const ipv4 = await run({ ...addressed, allow_distinct_host: true });
  assert.equal(ipv4.local_url, "http://127.0.0.1:4174/");
  await assert.rejects(open("/"), { code: "proxied_site_host_required" });
  const ipv6 = await run({ ...addressed, target_host: "::1", allow_distinct_host: true });
  assert.equal(ipv6.local_url, "http://[::1]:4174/");
  unpublish();
  const close = { operation: "web_view.close" } as const;
  const siteId = String(selected.proxied_site_id);
  const disable = { operation: "web_view.disable", proxied_site_id: siteId } as const;
  assert.equal(await store.admit(await input(disable), () => true), "denied");
  await db.insert(agentInvocationTable).values({ id: ulid(), threadId, budId, createdByUserId, turnId: ulid(),
    inputMessageId: randomUUID(), workerId: "worker", fence: 1, leaseExpiresAt: new Date(Date.now() + 60_000),
    origin: "human", status: "running", reservesThread: true, model: "test", reasoningEffort: "low", idempotencyKey: ulid() });
  // A manual selection made after admission must survive the delayed close.
  const before = await input(close);
  const queued = await store.admit(before, () => true);
  assert.ok(typeof queued !== "string" && queued.state === "queued");
  await db.update(threadWebViewTable).set({ updatedAt: new Date(Date.now() + 500) })
    .where(eq(threadWebViewTable.proxiedSiteId, siteId));
  await store.work("worker");
  assert.equal((await store.deliver(queued, close))?.code, "web_view_changed");
  const detached = await run(close);
  assert.ok(detached.detached && !detached.disabled);
  assert.equal((await webViewNotice(threadId, createdByUserId, detached.requestId))?.action, "detach");
  await db.insert(proxiedSiteShareTable).values({ proxiedSiteId: siteId, shareId: "other",
    createdByUserId, machineId, label: "private", tokenHash: "other-hash" });
  const result = await run(disable);
  assert.ok(result.disabled && !result.detached);
  const [disabled] = await db.select().from(proxiedSiteTable).where(eq(proxiedSiteTable.proxiedSiteId, siteId));
  assert.equal(disabled.disableReason, "agent_requested");
  const [share] = await db.select().from(proxiedSiteShareTable).where(eq(proxiedSiteShareTable.shareId, "other"));
  assert.ok(share.revokedAt);
  const [audit] = await db.select().from(auditEventTable).where(eq(auditEventTable.eventType, "proxied_site.disable"));
  assert.equal(audit.eventData.reason, "agent_requested");
  const second = { ...source, sessionId: "sess_" + ulid(), bindingId: ulid() };
  await db.insert(terminalSessionTable).values({ sessionId: second.sessionId, threadId, machineId, createdByUserId, state: "active", handle: "t2" });
  assert.ok(await store.bind(second));
  const otherOwner = "site_" + ulid();
  const otherMachine = "site_" + ulid();
  await db.insert(proxiedSiteTable).values([{ ...site(otherOwner, 4175), createdByUserId: "other" },
    { ...site(otherMachine, 4175), machineId: "second" }]);
  for (const proxied_site_id of [otherOwner, otherMachine]) {
    const attempted = { ...await input({ ...disable, proxied_site_id }), ...second };
    await assert.rejects(store.admit(attempted, () => true), { code: "proxied_site_not_found" });
  }
  const fromSecond = async (target_port: number) => ({ ...await input({ ...addressed, target_port }), ...second });
  const lostReply = await fromSecond(4175);
  const committed = await store.admit(lostReply, () => true);
  assert.ok(typeof committed !== "string");
  await store.work("worker");
  assert.equal(await store.admit(lostReply, () => true), "denied");
  assert.equal(await store.outcome(committed), "completed");
  assert.equal((await db.select().from(proxiedSiteTable).where(eq(proxiedSiteTable.targetPort, 4175))).length, 3);
  // A site created on the same port while a worker is waiting cannot replace the intended target.
  const delayed = await fromSecond(4176);
  const pending = await store.admit(delayed, () => true);
  assert.ok(typeof pending !== "string");
  await db.insert(proxiedSiteTable).values({ ...site("competing", 4176), targetHost: "127.0.0.1" });
  await store.work("worker");
  assert.equal((await store.deliver(pending, delayed.webView))?.code, "web_view_changed");
  // Returning no attachment forces the inner savepoint to roll back the new site and audit.
  await pool.query(`create function refuse_attach() returns trigger language plpgsql as $$ begin return null; end $$;
    create trigger refuse_attach before insert on thread_web_view for each row execute function refuse_attach()`);
  const rejected = await fromSecond(4177);
  const failed = await store.admit(rejected, () => true);
  assert.ok(typeof failed !== "string");
  await store.work("worker");
  assert.equal((await store.deliver(failed, rejected.webView))?.code, "web_view_attach_failed");
  assert.equal((await db.select().from(proxiedSiteTable).where(eq(proxiedSiteTable.targetPort, 4177))).length, 0);
  assert.equal(await webViewNotice(threadId, createdByUserId, rejected.requestId), null);
  await pool.query("drop trigger refuse_attach on thread_web_view");
  // A changed queued command must not execute or leave its arguments in the receipt.
  const original = await fromSecond(4179);
  const tampered = await store.admit(original, () => true);
  assert.ok(typeof tampered !== "string");
  await db.update(terminalCliActionTable).set({
    webViewInput: { ...tampered.webViewInput, command: { ...original.webView, path: "/unexpected" } },
  }).where(eq(terminalCliActionTable.requestId, original.requestId));
  await store.work("worker");
  const [denied] = await db.select().from(terminalCliActionTable)
    .where(eq(terminalCliActionTable.requestId, original.requestId));
  assert.equal(denied.state, "denied");
  assert.equal(denied.webViewInput, null);
  assert.equal((await db.select().from(proxiedSiteTable).where(eq(proxiedSiteTable.targetPort, 4179))).length, 0);

  // Inventory can page. A port check must never return only a subset of saved views.
  await db.insert(proxiedSiteTable).values(Array.from({ length: 51 }, (_, i) => ({
    ...site(`oversized-${i}`, 4180), enabled: false,
  })));
  const filter = { operation: "web_view.list", target_port: 4180 } as const;
  const oversized = await store.admit({ ...await input(filter), ...second }, () => true);
  assert.ok(typeof oversized !== "string");
  await store.work("worker");
  await assert.rejects(store.deliver(oversized, filter), { code: "web_view_list_too_large" });

  const stale = await fromSecond(4178);
  const orphan = await store.admit(stale, () => true);
  assert.ok(typeof orphan !== "string");
  await db.update(budMachineTable).set({ isDefault: false });
  await store.work("worker");
  assert.equal(await store.outcome(orphan), "denied");
  assert.equal(await store.admit(await input(close), () => true), "denied");
  await db.update(budMachineTable).set({ isDefault: true });
  deleteDataPlaneSessionTrackerIfCurrent(tracker);
  await assert.rejects(open("/"), { code: "machine_offline" });
  await db.delete(budMachineTable);
  assert.equal(await store.deliver(orphan, stale.webView), null);
});
