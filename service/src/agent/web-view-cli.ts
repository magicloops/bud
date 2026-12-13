import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Viewer } from "../auth/session.js";
import { db, type Database } from "../db/client.js";
import { budMachineTable, terminalCliActionTable as actions, type MachineId } from "../db/schema.js";
import { getDefaultMachineForThread } from "../machines/grants.js";
import {
  attachThreadWebView, createOrReuseProxiedSite, detachThreadWebView, disableSiteInTransaction,
  getAuthorizedProxiedSite, getThreadWebViewForThread, isProxiedSiteOpenable, listAuthorizedProxiedSitesForMachine,
  lockThreadWebView, normalizeProxiedSitePath, PROXIED_SITE_TARGET_HOSTS, ProxiedSiteValidationError,
  proxiedSiteViewUrl, selectProxiedSiteTarget, serializeProxiedSite, type ProxiedSiteRow,
} from "../proxy/proxied-site.js";
import { resolveProxyTransportStatus, resolveWebSocketProxyTransportStatus, type ProxyTransportStatus } from "../proxy/proxy-session.js";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Action = typeof actions.$inferSelect;
type Scope = Pick<Action, "threadId" | "machineId" | "createdByUserId" | "tenantId">;
const port = z.number().int().min(1).max(65535);
const siteId = z.string().regex(/^site_[0-9A-HJKMNP-TV-Z]{26}$/);
const safeText = z.string().trim().min(1).refine(value => !/\p{Cc}/u.test(value));
export const webViewCommand = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("web_view.list"), target_port: port.optional(), after: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional() }).strict(),
  z.object({ operation: z.literal("web_view.open"), target_port: port,
    target_host: z.enum(PROXIED_SITE_TARGET_HOSTS).optional(), path: z.string().max(2048).pipe(safeText),
    title: z.string().max(120).pipe(safeText).optional(), allow_distinct_host: z.boolean().optional() }).strict(),
  z.object({ operation: z.literal("web_view.close") }).strict(),
  z.object({ operation: z.literal("web_view.disable"), proxied_site_id: siteId }).strict(),
]);
export type WebViewCommand = z.infer<typeof webViewCommand>;

function viewer(userId: string): Viewer {
  return { userId, authType: "cookie", sessionId: null, email: null };
}

export async function isDefaultSource(tx: Tx, threadId: string, budId: string, machineId: MachineId, owner: string): Promise<boolean> {
  // Serialize the decision with a default-machine switch or grant removal.
  const [grant] = await tx.select({ id: budMachineTable.machineId }).from(budMachineTable).where(and(
    eq(budMachineTable.machineId, machineId), eq(budMachineTable.budId, budId),
    eq(budMachineTable.createdByUserId, owner), eq(budMachineTable.isDefault, true))).for("share");
  return !!grant && (await getDefaultMachineForThread(threadId, tx))?.machineId === machineId;
}

function openArgs(scope: Scope, command: Extract<WebViewCommand, { operation: "web_view.open" }>) {
  if (command.allow_distinct_host && !command.target_host) throw new ProxiedSiteValidationError(
    "proxied_site_host_required", "Choose an explicit loopback URL.");
  return { viewer: viewer(scope.createdByUserId), machineId: scope.machineId, body: {
    target_host: command.target_host, target_port: command.target_port, path: normalizeProxiedSitePath(command.path),
    title: command.title, allow_distinct_host: command.allow_distinct_host, source: "agent" as const,
    reuse_existing: true, access_policy: "private_owner" as const, display_metadata: {},
  } };
}

async function current(tx: Tx, scope: Scope) {
  return getThreadWebViewForThread({ viewer: viewer(scope.createdByUserId), threadId: scope.threadId }, tx);
}
function revision(value: Awaited<ReturnType<typeof current>>) {
  return value ? value.site.proxiedSiteId + ":" + value.attachment.updatedAt.toISOString() : null;
}
function fail(code: string): never {
  throw new ProxiedSiteValidationError(code, code);
}

// Only the gateway owns a live carrier. Save its observation for the site audit.
// Recheck connectivity on the originating gateway before returning a link.
export async function prepareWebView(tx: Tx, scope: Scope, command: WebViewCommand): Promise<Record<string, unknown>> {
  if (command.operation === "web_view.list") {
    if (command.after && command.target_port) fail("invalid_web_view");
    if (!resolveProxyTransportStatus(scope.machineId).available) fail("machine_offline");
    return { command };
  }
  await lockThreadWebView(tx, scope.threadId);
  const attached = await current(tx, scope);
  const expected = revision(attached);
  if (command.operation === "web_view.open") {
    const transport = resolveProxyTransportStatus(scope.machineId);
    if (!transport.available) fail("machine_offline");
    const site = await selectProxiedSiteTarget(tx, openArgs(scope, command));
    return { command, expected, site: site?.proxiedSiteId ?? null, transport };
  }
  if (command.operation === "web_view.close") {
    if (!attached || attached.site.machineId !== scope.machineId) fail("web_view_not_attached");
    return { command, expected };
  }
  const site = await getAuthorizedProxiedSite(viewer(scope.createdByUserId), command.proxied_site_id, tx);
  if (site?.machineId !== scope.machineId) fail("proxied_site_not_found");
  return { command, expected, updated: site.updatedAt.toISOString() };
}

type Reference = { site: string; updated?: string; reused?: boolean; detached?: boolean };
type Effect = { state: "completed" | "denied"; reference?: string };

export async function executeWebView(tx: Tx, action: Action, command: WebViewCommand): Promise<Effect> {
  const input = action.webViewInput;
  if (!input || command.operation !== action.operation) return { state: "denied" };
  if (command.operation === "web_view.list") return { state: "completed" };
  // A failed attach must roll back site creation, renewal and session retirement too.
  try {
    return await tx.transaction(async inner => {
      const owner = viewer(action.createdByUserId);
      const { threadId, machineId, tenantId } = action;
      await lockThreadWebView(inner, threadId);
      const attached = await current(inner, action);
      if (input.expected !== revision(attached)) fail("web_view_changed");
      let ref: Reference;
      if (command.operation === "web_view.open") {
        const transportStatus = input.transport as ProxyTransportStatus;
        if (!transportStatus?.available || !(input.site === null || typeof input.site === "string")) fail("machine_offline");
        const { site, reused } = await createOrReuseProxiedSite({ ...openArgs(action, command), transportStatus }, inner, input.site);
        const row = await attachThreadWebView({ viewer: owner, thread: { threadId, tenantId },
          proxiedSiteId: site.proxiedSiteId, selectedPath: command.path }, inner);
        if (!row) fail("web_view_attach_failed");
        ref = { site: site.proxiedSiteId, updated: row.updatedAt.toISOString(), reused };
      } else {
        const id = command.operation === "web_view.disable" ? command.proxied_site_id : attached?.site.proxiedSiteId;
        if (!id) fail("web_view_not_attached");
        if (command.operation === "web_view.disable") {
          const result = await disableSiteInTransaction(inner, { viewer: owner, proxiedSiteId: id, reason: "agent_requested" },
            { machineId, updatedAt: String(input.updated) });
          if (!result) fail("web_view_changed");
          // Every gateway closes its local HTTP and WS streams only after commit.
          await inner.execute(sql`select pg_notify('bud_terminal_cli', ${"disabled:" + id})`);
        }
        const detached = attached?.site.proxiedSiteId === id && attached.site.machineId === machineId;
        if (detached) await detachThreadWebView({ viewer: owner, threadId }, inner);
        else if (command.operation === "web_view.close") fail("web_view_changed");
        ref = { site: id, detached };
      }
      if (ref.updated || ref.detached) {
        await inner.execute(sql`select pg_notify('bud_terminal_cli', ${"view:" + threadId + ":" + action.requestId})`);
      }
      return { state: "completed" as const, reference: JSON.stringify(ref) };
    });
  } catch (error) {
    if (error instanceof ProxiedSiteValidationError) return { state: "denied", reference: error.code };
    throw error;
  }
}

export function loopbackUrl(host: string, port: number, path: string): string {
  return `http://${host.includes(":") ? "[" + host + "]" : host}:${port}${path.startsWith("/") ? path : "/" + path}`;
}

function describe(site: ProxiedSiteRow) {
  const { proxied_site_id, display_name, target_host, target_port, listener_state, state, enabled, endpoint_host } =
    serializeProxiedSite(site);
  return { proxied_site_id, display_name, target_host, target_port, listener_state, state, enabled, endpoint_host };
}

export async function deliverWebView(tx: Tx, action: Action, command: WebViewCommand): Promise<Record<string, unknown>> {
  const { machineId } = action;
  const name = command.operation.slice("web_view.".length);
  if (name === "close" || name === "disable") {
    const ref: Reference = JSON.parse(action.outcomeRef!);
    return { action: name, proxied_site_id: ref.site, detached: ref.detached, disabled: name === "disable" };
  }
  const transport = resolveProxyTransportStatus(machineId);
  if (!transport.available) fail("machine_offline");
  const ws = resolveWebSocketProxyTransportStatus(machineId);
  const status = { transport: { available: true }, websocket_transport: { available: ws.available } };
  await lockThreadWebView(tx, action.threadId);
  const value = await current(tx, action);
  const attached = value?.site.machineId === machineId ? value : null;
  const web_view = attached ? {
    proxied_site_id: attached.site.proxiedSiteId, selected_path: attached.attachment.selectedPath,
    view_url: isProxiedSiteOpenable(attached.site) ? proxiedSiteViewUrl(attached.site,
      attached.attachment.selectedPath ?? attached.site.defaultPath) : null,
  } : null;
  if (command.operation === "web_view.list") {
    const rows = await listAuthorizedProxiedSitesForMachine({ viewer: viewer(action.createdByUserId),
      machineId, targetPort: command.target_port, afterSiteId: command.after ?? "", limit: 51 }, tx);
    if (rows.length > 50 && command.target_port) fail("web_view_list_too_large");
    return { action: name, ...status, proxied_sites: rows.slice(0, 50).map(describe), web_view,
      next_after: rows.length > 50 ? rows[49].proxiedSiteId : null };
  }
  const ref: Reference = JSON.parse(action.outcomeRef!);
  if (!attached || !web_view?.view_url || revision(attached) !== ref.site + ":" + ref.updated) fail("web_view_changed");
  return { action: name, ...status, web_view, reused: ref.reused, proxied_site: describe(attached.site),
    local_url: loopbackUrl(attached.site.targetHost, attached.site.targetPort, attached.attachment.selectedPath ?? "/") };
}

// A notification is only a lookup key. The authenticated thread subscriber
// receives a revision, never a URL, terminal output or a viewer grant.
type WebViewNotice = { request_id: string; thread_id: string } & (
  { action: "detach" } | { action: "open"; machine_id: MachineId; proxied_site_id: string; updated_at: string }
);

export async function webViewNotice(threadId: string, owner: string, requestId: string): Promise<WebViewNotice | null> {
  const machine = await getDefaultMachineForThread(threadId);
  if (!machine) return null;
  const [row] = await db.select().from(actions).where(and(eq(actions.machineId, machine.machineId), eq(actions.threadId, threadId),
    eq(actions.createdByUserId, owner), eq(actions.requestId, requestId), eq(actions.state, "completed"))).limit(1);
  if (!row?.outcomeRef || !row.operation.startsWith("web_view.")) return null;
  const ref: Reference = JSON.parse(row.outcomeRef);
  const active = await getThreadWebViewForThread({ viewer: viewer(owner), threadId });
  if (ref.detached && !active) return { request_id: requestId, thread_id: threadId, action: "detach" };
  if (!ref.updated || !active || active.site.machineId !== row.machineId || !isProxiedSiteOpenable(active.site) ||
    revision(active) !== ref.site + ":" + ref.updated) return null;
  return { request_id: requestId, thread_id: threadId, action: "open", machine_id: row.machineId,
    proxied_site_id: ref.site, updated_at: ref.updated };
}
