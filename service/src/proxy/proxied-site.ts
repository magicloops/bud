import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { config } from "../config.js";
import { db, type Database } from "../db/client.js";
import {
  auditEventTable,
  machineAppTable,
  machineTable,
  authSessionTable,
  proxiedSiteGuestSessionTable,
  proxiedSiteShareTable,
  proxiedSiteTable,
  proxiedSiteViewerGrantTable,
  proxiedSiteViewerSessionTable,
  threadTable,
  threadWebViewTable,
} from "../db/schema.js";
import type { Viewer } from "../auth/session.js";
import {
  pathForRecords,
  resolveProxyTransportStatus,
  resolveWebSocketProxyTransportStatus,
  serializeProxyTransportStatus,
  type ProxyTransportStatus,
} from "./proxy-session.js";
import { closeProxyWebSocketRuntimeSessionsForSite } from "./proxy-ws-runtime.js";
import { advanceGeneration, endSiteAuthority, endSiteResponses, lockAppOwner } from "./app-identity.js";
import { evidence, listenerState, permitsIdentity, sameBinding } from "./listener-state.js";
import { endGuestStreams } from "./guest-streams.js";
import type { MachineId } from "../db/schema.js";
import { threadMayUseMachine } from "../machines/grants.js";

export const PROXIED_SITE_PRIVATE_OWNER = "private_owner";
export const PROXIED_SITE_TARGET_HOSTS = ["127.0.0.1", "::1", "localhost"] as const;
export const DEFAULT_PROXIED_SITE_TARGET_HOST: (typeof PROXIED_SITE_TARGET_HOSTS)[number] = "localhost";

const proxiedSiteTargetHostSet = new Set<string>(PROXIED_SITE_TARGET_HOSTS);

export const CreateProxiedSiteBodySchema = z.object({
  target_host: z.string().optional().default(DEFAULT_PROXIED_SITE_TARGET_HOST),
  target_port: z.number().int().min(1).max(65535),
  path: z.string().optional().default("/"),
  title: z.string().trim().min(1).max(120).optional(),
  reuse_existing: z.boolean().optional().default(true),
  source: z.enum(["manual", "agent", "system"]).optional().default("manual"),
  access_policy: z.literal(PROXIED_SITE_PRIVATE_OWNER).optional().default(PROXIED_SITE_PRIVATE_OWNER),
  display_metadata: z.record(z.unknown()).optional().default({}),
});

export const UpdateProxiedSiteBodySchema = z.object({
  display_name: z.string().trim().min(1).max(120).optional(),
  path: z.string().optional(),
  enabled: z.boolean().optional(),
});

export const AttachThreadWebViewBodySchema = z.object({
  proxied_site_id: z.string().min(1),
  path: z.string().optional(),
});

export const CreateViewerGrantBodySchema = z.object({
  path: z.string().optional(),
});

export type CreateProxiedSiteBody = z.infer<typeof CreateProxiedSiteBodySchema>;
export type ProxiedSiteRow = typeof proxiedSiteTable.$inferSelect;
export type ThreadWebViewRow = typeof threadWebViewTable.$inferSelect;
export type ProxyGatewayRequestHeaders = {
  host?: string | string[];
  "x-forwarded-host"?: string | string[];
  "x-bud-edge-secret"?: string | string[];
};

export class ProxiedSiteValidationError extends Error {
  constructor(public readonly code: string, message: string) {
    super(message);
    this.name = "ProxiedSiteValidationError";
  }
}

export function normalizeProxiedSiteTargetHost(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (!proxiedSiteTargetHostSet.has(normalized)) {
    throw new ProxiedSiteValidationError(
      "unsupported_proxy_target",
      "Only localhost loopback proxy targets are allowed",
    );
  }
  return normalized;
}

export function normalizeProxiedSitePath(path: string | undefined): string {
  const value = (path ?? "/").trim() || "/";
  if (!value.startsWith("/") || value.startsWith("//") || /[\\\r\n\t]/.test(value)) {
    throw new ProxiedSiteValidationError(
      "invalid_proxy_path",
      "Proxy path must start with /",
    );
  }
  if (value.includes("\0")) {
    throw new ProxiedSiteValidationError(
      "invalid_proxy_path",
      "Proxy path cannot contain NUL bytes",
    );
  }
  return value;
}

function slugify(input: string): string {
  const normalized = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);

  return normalized || "local-app";
}

function defaultDisplayName(targetPort: number): string {
  return `Local app ${targetPort}`;
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

function renewExpiry(now = new Date()): Date {
  return new Date(now.getTime() + config.proxiedSiteTtlSeconds * 1000);
}

function viewerSessionExpiry(now = new Date()): Date {
  return new Date(now.getTime() + config.proxyViewerCookieMaxAgeSeconds * 1000);
}

export function gatewayOrigin(endpointHost: string): string {
  const port = config.proxyPublicPort ? `:${config.proxyPublicPort}` : "";
  return `${config.proxyPublicScheme}://${endpointHost}${port}`;
}

export function endpointHostForSlug(slug: string): string {
  return `${slug}.${config.proxyBaseDomain}`;
}

export function isProxyGatewayHost(host: string | undefined): boolean {
  return isProxyGatewayNormalizedHost(normalizeHostHeader(host));
}

export function normalizeHostHeader(host: string | undefined): string | null {
  if (!host) {
    return null;
  }
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("[") && trimmed.includes("]")) {
    return trimmed.slice(1, trimmed.indexOf("]"));
  }
  return trimmed.split(":")[0] ?? null;
}

export function resolveProxyGatewayHost(headers: ProxyGatewayRequestHeaders): string | null {
  const directHost = normalizeHostHeader(firstHeaderValue(headers.host));
  if (isProxyGatewayNormalizedHost(directHost)) {
    return directHost;
  }

  const forwardedHost = normalizeHostHeader(firstHeaderValue(headers["x-forwarded-host"]));
  if (!isProxyGatewayNormalizedHost(forwardedHost)) {
    return null;
  }
  if (!hasTrustedProxyEdgeSecret(headers)) {
    return null;
  }
  return forwardedHost;
}

export function isProxyGatewayRequest(headers: ProxyGatewayRequestHeaders): boolean {
  return config.proxyGatewayEnabled && resolveProxyGatewayHost(headers) !== null;
}

function isProxyGatewayNormalizedHost(host: string | null): host is string {
  const baseDomain = config.proxyBaseDomain.trim().toLowerCase();
  return Boolean(baseDomain && host && host.endsWith(`.${baseDomain}`));
}

function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const first = raw?.split(",")[0]?.trim();
  return first || undefined;
}

export function hasTrustedProxyEdgeSecret(headers: ProxyGatewayRequestHeaders): boolean {
  if (!config.proxyEdgeSecret) {
    return false;
  }
  const actual = firstHeaderValue(headers["x-bud-edge-secret"]);
  if (!actual) {
    return false;
  }
  const expectedBytes = Buffer.from(config.proxyEdgeSecret);
  const actualBytes = Buffer.from(actual);
  return expectedBytes.length === actualBytes.length && timingSafeEqual(expectedBytes, actualBytes);
}

async function allocateEndpointHost(tx: Transaction, title: string) {
  const base = slugify(title);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const suffix = ulid().slice(-6).toLowerCase();
    const slug = `${base}-${suffix}`;
    const endpointHost = endpointHostForSlug(slug);
    const existing = await tx.query.proxiedSiteTable.findFirst({
      where: eq(proxiedSiteTable.endpointHost, endpointHost),
    });
    if (!existing) {
      return { slug, endpointHost };
    }
  }
  throw new ProxiedSiteValidationError(
    "endpoint_host_allocation_failed",
    "Failed to allocate a unique proxy endpoint host",
  );
}

export async function createOrReuseProxiedSite(args: {
  viewer: Viewer;
  machineId: MachineId;
  body: CreateProxiedSiteBody;
  transportStatus?: ProxyTransportStatus;
}): Promise<{ site: ProxiedSiteRow; transportStatus: ProxyTransportStatus; reused: boolean }> {
  const targetHost = normalizeProxiedSiteTargetHost(args.body.target_host);
  const defaultPath = normalizeProxiedSitePath(args.body.path);
  const displayName = args.body.title?.trim() || defaultDisplayName(args.body.target_port);
  const transportStatus = args.transportStatus ?? resolveProxyTransportStatus(args.machineId);
  const retired: string[] = [];
  const result = await db.transaction(async (tx) => {
    await lockAppOwner(tx, args.viewer.userId);
    const now = new Date();
    // Even reuse_existing=false cannot bypass a protected endpoint.
    const [protectedSite] = await tx
      .select()
      .from(proxiedSiteTable)
      .where(
        and(
          eq(proxiedSiteTable.machineId, args.machineId),
          eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
          eq(proxiedSiteTable.targetHost, targetHost),
          eq(proxiedSiteTable.targetPort, args.body.target_port),
          sql`(${proxiedSiteTable.appId} is not null or ${proxiedSiteTable.disableReason} = 'registration_detected')`,
        ),
      )
      .orderBy(desc(proxiedSiteTable.enabled), desc(proxiedSiteTable.createdAt), asc(proxiedSiteTable.proxiedSiteId))
      .limit(1);
    if (protectedSite) {
      if (protectedSite.endpointHost !== endpointHostForSlug(protectedSite.slug))
        throw new ProxiedSiteValidationError(
          "app_domain_changed",
          "The registered web view belongs to another base domain",
        );
      return { site: protectedSite, transportStatus, reused: true };
    }
    // A port can outlive its app. Never renew an expired browser origin,
    // even for a new path or when the caller asks for another alias.
    const expired = await tx.update(proxiedSiteTable)
      .set({ enabled: false, disabledAt: now, disableReason: "site_expired", updatedAt: now })
      .where(and(
        eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
        eq(proxiedSiteTable.machineId, args.machineId),
        eq(proxiedSiteTable.targetHost, targetHost),
        eq(proxiedSiteTable.targetPort, args.body.target_port),
        isNull(proxiedSiteTable.appId),
        eq(proxiedSiteTable.enabled, true),
        sql`${proxiedSiteTable.expiresAt} <= clock_timestamp()`,
      ))
      .returning({ id: proxiedSiteTable.proxiedSiteId });
    for (const { id } of expired) {
      retired.push(id);
      await endSiteAuthority(tx, args.viewer.userId, id, now);
    }
    if (retired.length) {
      await revokeSitesShares(tx, { owner: args.viewer.userId, siteIds: retired, reason: "site_expired" });
    }
    if (args.body.reuse_existing) {
      const [existing] = await tx
        .select()
        .from(proxiedSiteTable)
        .where(
          and(
            eq(proxiedSiteTable.machineId, args.machineId),
            eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
            eq(proxiedSiteTable.targetHost, targetHost),
            eq(proxiedSiteTable.targetPort, args.body.target_port),
            eq(proxiedSiteTable.accessPolicy, PROXIED_SITE_PRIVATE_OWNER),
            eq(proxiedSiteTable.enabled, true),
            // A site made under another proxy base domain has a host this
            // service does not serve; reusing it hands out a dead link.
            sql`${proxiedSiteTable.endpointHost} = ${proxiedSiteTable.slug} || '.' || ${config.proxyBaseDomain.trim().toLowerCase()}`,
          ),
        )
        .orderBy(asc(proxiedSiteTable.createdAt), asc(proxiedSiteTable.proxiedSiteId))
        .limit(1);

      if (existing) {
        const [row] = await tx
          .update(proxiedSiteTable)
          .set({
            expiresAt: renewExpiry(now),
            lastRenewedAt: now,
            updatedAt: now,
          })
          .where(and(
            eq(proxiedSiteTable.proxiedSiteId, existing.proxiedSiteId),
            eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
            eq(proxiedSiteTable.enabled, true),
            sql`${proxiedSiteTable.expiresAt} > clock_timestamp()`,
          ))
          .returning();
        if (row) return { site: row, transportStatus, reused: true };
      }
    }

    const proxiedSiteId = `site_${ulid()}`;
    const auditCorrelationId = `psc_${ulid()}`;
    const endpoint = await allocateEndpointHost(tx, displayName);
    const [row] = await tx
      .insert(proxiedSiteTable)
      .values({
        proxiedSiteId,
        machineId: args.machineId,
        displayName,
        slug: endpoint.slug,
        endpointHost: endpoint.endpointHost,
        targetScheme: "http",
        targetHost,
        targetPort: args.body.target_port,
        defaultPath,
        accessPolicy: PROXIED_SITE_PRIVATE_OWNER,
        displayMetadata: {
          ...args.body.display_metadata,
          source: args.body.source,
        },
        auditCorrelationId,
        expiresAt: renewExpiry(now),
        lastRenewedAt: now,
        createdByUserId: args.viewer.userId,
      })
      .returning();

    await tx.insert(auditEventTable).values({
      auditEventId: `aud_${ulid()}`,
      eventType: "proxied_site.create",
      machineId: args.machineId,
      userId: args.viewer.userId,
      createdByUserId: args.viewer.userId,
      eventData: {
        proxied_site_id: proxiedSiteId,
        audit_correlation_id: auditCorrelationId,
        endpoint_host: endpoint.endpointHost,
        target_host: targetHost,
        target_port: args.body.target_port,
        default_path: pathForRecords(defaultPath).path,
        access_policy: PROXIED_SITE_PRIVATE_OWNER,
        transport: serializeProxyTransportStatus(transportStatus),
      },
    });

    return { site: row, transportStatus, reused: false };
  });
  for (const id of retired) closeDisabledSiteWebSockets(id);
  return result;
}

export async function getAuthorizedProxiedSite(
  viewer: Viewer,
  proxiedSiteId: string,
): Promise<ProxiedSiteRow | null> {
  const [row] = await db
    .select()
    .from(proxiedSiteTable)
    .where(
      and(
        eq(proxiedSiteTable.proxiedSiteId, proxiedSiteId),
        eq(proxiedSiteTable.createdByUserId, viewer.userId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Exact owner-scoped lookup; never fetch the supplied hostname. */
export async function resolveAuthorizedProxiedSiteHost(
  viewer: Viewer,
  endpointHost: string,
): Promise<ProxiedSiteRow | null> {
  const [site] = await db
    .select()
    .from(proxiedSiteTable)
    .where(and(
      eq(proxiedSiteTable.endpointHost, endpointHost.toLowerCase()),
      eq(proxiedSiteTable.createdByUserId, viewer.userId),
    ))
    .limit(1);
  return site ?? null;
}

export async function getProxiedSiteByEndpointHost(endpointHost: string): Promise<ProxiedSiteRow | null> {
  const [row] = await db
    .select()
    .from(proxiedSiteTable)
    .where(eq(proxiedSiteTable.endpointHost, endpointHost))
    .limit(1);
  return row ?? null;
}

export async function listAuthorizedProxiedSitesForMachine(args: {
  viewer: Viewer;
  machineId: MachineId;
  limit?: number;
}): Promise<ProxiedSiteRow[]> {
  return db
    .select()
    .from(proxiedSiteTable)
    .where(
      and(
        eq(proxiedSiteTable.machineId, args.machineId),
        eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
      ),
    )
    .orderBy(desc(proxiedSiteTable.updatedAt))
    .limit(args.limit ?? 50);
}

export async function updateAuthorizedProxiedSite(args: {
  viewer: Viewer;
  proxiedSiteId: string;
  body: z.infer<typeof UpdateProxiedSiteBodySchema>;
}): Promise<ProxiedSiteRow | null> {
  const existing = await getAuthorizedProxiedSite(args.viewer, args.proxiedSiteId);
  if (!existing) {
    return null;
  }
  const now = new Date();
  const update: Partial<typeof proxiedSiteTable.$inferInsert> = {
    updatedAt: now,
  };
  if (args.body.display_name !== undefined) {
    update.displayName = args.body.display_name;
  }
  if (args.body.path !== undefined) {
    update.defaultPath = normalizeProxiedSitePath(args.body.path);
  }
  if (args.body.enabled === true && !existing.enabled) {
    throw new ProxiedSiteValidationError("app_review_required", "Reopen a verified app through owner review");
  }
  if (args.body.enabled !== undefined && args.body.enabled !== existing.enabled) {
    update.enabled = args.body.enabled;
    update.disabledAt = args.body.enabled ? null : now;
    update.disabledByUserId = args.body.enabled ? null : args.viewer.userId;
    update.disableReason = args.body.enabled ? null : "user_requested";
  }

  let revoked: string[] = [];
  const row = await db.transaction(async (tx) => {
    await lockAppOwner(tx, args.viewer.userId);
    if (args.body.enabled === false && existing.enabled) {
      if (existing.appId) update.appGeneration = await advanceGeneration(tx, args.viewer.userId, existing.appId, now);
      await endSiteAuthority(tx, args.viewer.userId, args.proxiedSiteId, now);
    }
    const [updated] = await tx
      .update(proxiedSiteTable)
      .set(update)
      .where(
        and(
          eq(proxiedSiteTable.proxiedSiteId, args.proxiedSiteId),
          eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
          eq(proxiedSiteTable.enabled, existing.enabled),
        ),
      )
      .returning();
    if (!updated) throw new ProxiedSiteValidationError("site_changed", "Refresh this web view");
    if (args.body.enabled === false) {
      revoked = await revokeSitesShares(tx, {
        owner: args.viewer.userId,
        siteIds: [args.proxiedSiteId],
        reason: "site_disabled",
      });
    }
    return updated;
  });

  if (args.body.enabled === false) {
    closeDisabledSiteWebSockets(args.proxiedSiteId);
    endGuestStreams(revoked, "share_revoked");
  }

  return row ?? existing;
}

export async function disableAuthorizedProxiedSite(args: {
  viewer: Viewer;
  proxiedSiteId: string;
  reason?: string;
}): Promise<ProxiedSiteRow | null> {
  const existing = await getAuthorizedProxiedSite(args.viewer, args.proxiedSiteId);
  if (!existing) {
    return null;
  }
  if (!existing.enabled) {
    closeDisabledSiteWebSockets(args.proxiedSiteId);
    return existing;
  }

  const row = await updateAuthorizedProxiedSite({ ...args, body: { enabled: false } });

  await db.insert(auditEventTable).values({
    auditEventId: `aud_${ulid()}`,
    eventType: "proxied_site.disable",
    machineId: existing.machineId,
    userId: args.viewer.userId,
    createdByUserId: args.viewer.userId,
    eventData: {
      proxied_site_id: args.proxiedSiteId,
      audit_correlation_id: existing.auditCorrelationId,
      reason: args.reason ?? "user_requested",
    },
  });

  return row ?? existing;
}

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Revoke the share links of the owner's sites, or of every site on a machine, and
 * the guest sessions they let in (plan/web-view-sharing). Called in the transaction
 * that disables the sites or deletes the machine. Returns the share ids; their
 * guests' WebSockets close with the site's.
 */
export async function revokeSitesShares(
  tx: Transaction,
  args: { owner: string; siteIds?: string[]; machineId?: MachineId; shareIds?: string[]; reason: string },
): Promise<string[]> {
  if (!args.siteIds?.length && !args.machineId && !args.shareIds?.length) {
    return [];
  }
  const shares = await tx
    .update(proxiedSiteShareTable)
    .set({ revokedAt: sql`now()`, revokedReason: args.reason, updatedAt: sql`now()` })
    .where(and(
      eq(proxiedSiteShareTable.createdByUserId, args.owner),
      isNull(proxiedSiteShareTable.revokedAt),
      args.siteIds?.length ? inArray(proxiedSiteShareTable.proxiedSiteId, args.siteIds) : undefined,
      args.machineId ? eq(proxiedSiteShareTable.machineId, args.machineId) : undefined,
      args.shareIds?.length ? inArray(proxiedSiteShareTable.shareId, args.shareIds) : undefined,
    ))
    .returning({ shareId: proxiedSiteShareTable.shareId });
  const shareIds = shares.map((share) => share.shareId);
  if (shareIds.length > 0) {
    await tx
      .update(proxiedSiteGuestSessionTable)
      .set({ revokedAt: sql`now()` })
      .where(and(inArray(proxiedSiteGuestSessionTable.shareId, shareIds), isNull(proxiedSiteGuestSessionTable.revokedAt)));
  }
  return shareIds;
}

export function closeDisabledSiteWebSockets(proxiedSiteId: string): number {
  endSiteResponses(proxiedSiteId);
  return closeProxyWebSocketRuntimeSessionsForSite(proxiedSiteId, {
    reason: "site_disabled",
    closeCode: 1008,
    error: {
      code: "PROXIED_SITE_DISABLED",
      message: "proxied site was disabled",
      retryable: false,
    },
  });
}

export async function attachThreadWebView(args: {
  viewer: Viewer;
  thread: typeof threadTable.$inferSelect;
  proxiedSiteId: string;
  selectedPath?: string;
}): Promise<ThreadWebViewRow | null> {
  const site = await getAuthorizedProxiedSite(args.viewer, args.proxiedSiteId);
  // The site's machine must be one this thread's Bud has been granted.
  if (!site || !isProxiedSiteOpenable(site) || !(await threadMayUseMachine(args.thread.threadId, site.machineId))) {
    return null;
  }

  const now = new Date();
  const selectedPath =
    args.selectedPath === undefined ? null : normalizeProxiedSitePath(args.selectedPath);
  const [row] = await db
    .insert(threadWebViewTable)
    .values({
      threadId: args.thread.threadId,
      machineId: site.machineId,
      proxiedSiteId: site.proxiedSiteId,
      selectedPath,
      attachedByUserId: args.viewer.userId,
      createdByUserId: args.viewer.userId,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [threadWebViewTable.threadId, threadWebViewTable.proxiedSiteId],
      set: {
        machineId: site.machineId,
        proxiedSiteId: site.proxiedSiteId,
        selectedPath,
        attachedByUserId: args.viewer.userId,
        updatedAt: now,
      },
    })
    .returning();

  return row ?? null;
}

export async function getThreadWebViewForThread(args: {
  viewer: Viewer;
  threadId: string;
}): Promise<{ attachment: ThreadWebViewRow; site: ProxiedSiteRow } | null> {
  const [attachment] = await db
    .select()
    .from(threadWebViewTable)
    .where(
      and(
        eq(threadWebViewTable.threadId, args.threadId),
        eq(threadWebViewTable.createdByUserId, args.viewer.userId),
      ),
    )
    // The thread's current web view is the one attached or updated last.
    .orderBy(desc(threadWebViewTable.updatedAt))
    .limit(1);
  if (!attachment) {
    return null;
  }

  const site = await getAuthorizedProxiedSite(args.viewer, attachment.proxiedSiteId);
  // The thread's Bud must still hold a grant to the site's machine.
  if (!site || !(await threadMayUseMachine(args.threadId, site.machineId))) {
    return null;
  }

  return { attachment, site };
}

export async function detachThreadWebView(args: {
  viewer: Viewer;
  threadId: string;
}): Promise<boolean> {
  const deleted = await db
    .delete(threadWebViewTable)
    .where(
      and(
        eq(threadWebViewTable.threadId, args.threadId),
        eq(threadWebViewTable.createdByUserId, args.viewer.userId),
      ),
    )
    .returning({ threadId: threadWebViewTable.threadId });

  return deleted.length > 0;
}

export function isProxiedSiteOpenable(site: ProxiedSiteRow): boolean {
  return site.enabled && site.expiresAt.getTime() > Date.now() && permitsIdentity(site);
}

export function effectiveProxiedSiteState(site: ProxiedSiteRow): "ready" | "disabled" | "expired" {
  if (!site.enabled) {
    return "disabled";
  }
  if (site.expiresAt.getTime() <= Date.now()) {
    return "expired";
  }
  return "ready";
}

export function proxiedSiteViewUrl(site: ProxiedSiteRow, path = site.defaultPath): string {
  return new URL(normalizeProxiedSitePath(path), gatewayOrigin(site.endpointHost)).toString();
}

export function serializeProxiedSite(
  site: ProxiedSiteRow,
  transportStatus?: ProxyTransportStatus,
  websocketTransportStatus?: ProxyTransportStatus,
): Record<string, unknown> {
  const resolvedWebSocketTransportStatus =
    websocketTransportStatus ?? (transportStatus ? resolveWebSocketProxyTransportStatus(site.machineId) : null);
  return {
    proxied_site_id: site.proxiedSiteId,
    machine_id: site.machineId,
    display_name: site.displayName,
    slug: site.slug,
    endpoint_host: site.endpointHost,
    view_url: proxiedSiteViewUrl(site),
    target_host: site.targetHost,
    target_port: site.targetPort,
    path: site.defaultPath,
    access_policy: site.accessPolicy,
    enabled: site.enabled,
    state: effectiveProxiedSiteState(site),
    listener_state: listenerState(site),
    app_identity: describeApp(site),
    expires_at: site.expiresAt.toISOString(),
    disabled_at: site.disabledAt?.toISOString() ?? null,
    last_accessed_at: site.lastAccessedAt?.toISOString() ?? null,
    transport: transportStatus ? serializeProxyTransportStatus(transportStatus) : null,
    websocket_transport: resolvedWebSocketTransportStatus
      ? serializeProxyTransportStatus(resolvedWebSocketTransportStatus)
      : null,
    capabilities: {
      websocket: resolvedWebSocketTransportStatus?.available === true,
    },
    created_at: site.createdAt.toISOString(),
    updated_at: site.updatedAt.toISOString(),
  };
}

export async function createViewerGrant(args: {
  viewer: Viewer;
  site: ProxiedSiteRow;
  path?: string;
}): Promise<{ bootstrapUrl: string; viewUrl: string; expiresAt: Date }> {
  if (!isProxiedSiteOpenable(args.site)) {
    throw new ProxiedSiteValidationError(
      effectiveProxiedSiteState(args.site) === "expired" ? "proxied_site_expired" : "proxied_site_disabled",
      "Proxied site is not openable",
    );
  }
  const token = randomToken();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.proxyBootstrapGrantTtlSeconds * 1000);
  const redirectPath = normalizeProxiedSitePath(args.path ?? args.site.defaultPath);
  await db.insert(proxiedSiteViewerGrantTable).values({
    appId: args.site.appId,
    appGeneration: args.site.appGeneration,
    viewerGrantId: `pvg_${ulid()}`,
    proxiedSiteId: args.site.proxiedSiteId,
    machineId: args.site.machineId,
    userId: args.viewer.userId,
    authSessionId: args.viewer.sessionId ?? undefined,
    grantHash: hashToken(token),
    redirectPath,
    expiresAt,
    createdByUserId: args.viewer.userId,
  });

  const bootstrap = new URL("/__bud/bootstrap", gatewayOrigin(args.site.endpointHost));
  bootstrap.searchParams.set("grant", token);
  bootstrap.searchParams.set("to", redirectPath);

  return {
    bootstrapUrl: bootstrap.toString(),
    viewUrl: proxiedSiteViewUrl(args.site, redirectPath),
    expiresAt,
  };
}

export async function consumeViewerGrant(args: {
  endpointHost: string;
  grantToken: string;
}): Promise<
  | {
      ok: true;
      site: ProxiedSiteRow;
      sessionToken: string;
      redirectPath: string;
      expiresAt: Date;
    }
  | { ok: false; code: string }
> {
  const now = new Date();
  const grantHash = hashToken(args.grantToken);
  const [grant] = await db
    .select()
    .from(proxiedSiteViewerGrantTable)
    .where(
      and(
        eq(proxiedSiteViewerGrantTable.grantHash, grantHash),
        gt(proxiedSiteViewerGrantTable.expiresAt, now),
        isNull(proxiedSiteViewerGrantTable.consumedAt),
      ),
    )
    .limit(1);
  if (!grant) {
    return { ok: false, code: "invalid_viewer_grant" };
  }

  const [site] = await db
    .select()
    .from(proxiedSiteTable)
    .where(
      and(
        eq(proxiedSiteTable.proxiedSiteId, grant.proxiedSiteId),
        eq(proxiedSiteTable.endpointHost, args.endpointHost),
      ),
    )
    .limit(1);
  if (!site || !sameBinding(grant, site) || site.createdByUserId !== grant.userId || !isProxiedSiteOpenable(site)) {
    return { ok: false, code: "proxied_site_not_found" };
  }

  const sessionToken = randomToken();
  const expiresAt = viewerSessionExpiry(now);
  const consumed = await db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(proxiedSiteTable)
      .where(
        and(eq(proxiedSiteTable.proxiedSiteId, site.proxiedSiteId), eq(proxiedSiteTable.createdByUserId, grant.userId)),
      )
      .for("update");
    if (!current || !sameBinding(current, grant) || !isProxiedSiteOpenable(current)) return false;
    const [used] = await tx
      .update(proxiedSiteViewerGrantTable)
      .set({ consumedAt: now })
      .where(
        and(
          eq(proxiedSiteViewerGrantTable.viewerGrantId, grant.viewerGrantId),
          isNull(proxiedSiteViewerGrantTable.consumedAt),
          gt(proxiedSiteViewerGrantTable.expiresAt, new Date()),
        ),
      )
      .returning();
    if (!used) return false;
    await tx.insert(proxiedSiteViewerSessionTable).values({
      appId: site.appId,
      appGeneration: site.appGeneration,
      viewerSessionId: `pvs_${ulid()}`,
      proxiedSiteId: site.proxiedSiteId,
      machineId: site.machineId,
      userId: grant.userId,
      authSessionId: grant.authSessionId ?? undefined,
      tokenHash: hashToken(sessionToken),
      expiresAt,
      lastSeenAt: now,
      lastRefreshedAt: now,
      createdByUserId: grant.userId,
    });
    return true;
  });
  if (!consumed) return { ok: false, code: "invalid_viewer_grant" };

  return {
    ok: true,
    site,
    sessionToken,
    redirectPath: grant.redirectPath,
    expiresAt,
  };
}

export async function resolveViewerSession(args: {
  site: ProxiedSiteRow;
  sessionToken: string | null;
}): Promise<{ viewer: Viewer; refreshed: boolean; sessionToken: string | null } | null> {
  if (!args.sessionToken) {
    return null;
  }
  const now = new Date();
  const [session] = await db
    .select()
    .from(proxiedSiteViewerSessionTable)
    .where(
      and(
        eq(proxiedSiteViewerSessionTable.tokenHash, hashToken(args.sessionToken)),
        eq(proxiedSiteViewerSessionTable.proxiedSiteId, args.site.proxiedSiteId),
        gt(proxiedSiteViewerSessionTable.expiresAt, now),
        isNull(proxiedSiteViewerSessionTable.revokedAt),
      ),
    )
    .limit(1);
  if (
    !session ||
    !sameBinding(session, args.site) ||
    !isProxiedSiteOpenable(args.site) ||
    session.userId !== args.site.createdByUserId
  ) {
    return null;
  }

  let refreshed = false;
  let nextToken: string | null = null;
  const authSessionId = session.authSessionId;
  const shouldRefresh =
    authSessionId &&
    (!session.lastRefreshedAt ||
      now.getTime() - session.lastRefreshedAt.getTime() >
        config.proxyViewerCookieRefreshSeconds * 1000);

  if (shouldRefresh) {
    const [authSession] = await db
      .select({ id: authSessionTable.id })
      .from(authSessionTable)
      .where(
        and(
          eq(authSessionTable.id, authSessionId),
          eq(authSessionTable.userId, session.userId),
          gt(authSessionTable.expiresAt, now),
        ),
      )
      .limit(1);
    if (authSession) {
      nextToken = randomToken();
      await db
        .update(proxiedSiteViewerSessionTable)
        .set({
          tokenHash: hashToken(nextToken),
          expiresAt: viewerSessionExpiry(now),
          lastSeenAt: now,
          lastRefreshedAt: now,
          updatedAt: now,
        })
        .where(eq(proxiedSiteViewerSessionTable.viewerSessionId, session.viewerSessionId));
      refreshed = true;
    }
  } else {
    await db
      .update(proxiedSiteViewerSessionTable)
      .set({ lastSeenAt: now, updatedAt: now })
      .where(eq(proxiedSiteViewerSessionTable.viewerSessionId, session.viewerSessionId));
  }

  return {
    viewer: {
      userId: session.userId,
      sessionId: session.authSessionId,
      email: null,
      authType: "cookie",
    },
    refreshed,
    sessionToken: nextToken,
  };
}

export function readCookie(header: string | string[] | undefined, name: string): string | null {
  const cookieHeader = Array.isArray(header) ? header.join("; ") : header;
  if (!cookieHeader) {
    return null;
  }
  for (const pair of cookieHeader.split(";")) {
    const [rawName, ...rawValue] = pair.trim().split("=");
    if (rawName === name) {
      return rawValue.join("=") || null;
    }
  }
  return null;
}

export function buildViewerCookie(token: string): string {
  const parts = [
    `${config.proxyViewerCookieName}=${token}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${config.proxyViewerCookieMaxAgeSeconds}`,
    config.proxyPublicScheme === "https" ? "SameSite=None" : "SameSite=Lax",
  ];
  if (config.proxyPublicScheme === "https") {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export const AppReviewSchema = z
  .object({
    watch_id: z.string().min(1).max(64),
    registration: z.string().regex(/^[a-f0-9]{64}$/),
    generation: z.number().int().positive().nullable(),
    app_id: z.string().nullable(),
    action: z.enum(["enroll", "reopen"]),
    thread_id: z.string().uuid().optional(),
  })
  .strict();

function describeApp(site: ProxiedSiteRow) {
  const sample = evidence(site);
  const reopen =
    site.appId &&
    !site.enabled &&
    ["listener_stopped", "user_requested"].includes(site.disableReason ?? "") &&
    site.endpointHost === endpointHostForSlug(site.slug) &&
    permitsIdentity(site);
  const enroll =
    (!site.appId && site.enabled) || ["registration_detected", "identity_changed"].includes(site.disableReason ?? "");
  const proposal =
    sample?.verified && sample.registration && ((enroll && !sample.app_id) || reopen)
      ? {
          watch_id: sample.watch_id,
          registration: sample.registration,
          app_id: site.appId,
          generation: site.appGeneration,
          action: reopen ? "reopen" : "enroll",
        }
      : null;
  return {
    state: proposal ? "review" : !permitsIdentity(site) ? "unavailable" : site.appId ? "verified" : "unverified",
    app_id: site.appId,
    generation: site.appGeneration,
    registration: site.registration,
    reason: site.disableReason,
    proposal,
  };
}

export async function confirmAppSite(viewer: Viewer, id: string, input: z.infer<typeof AppReviewSchema>) {
  const owner = viewer.userId;
  const conflict = () => new ProxiedSiteValidationError("app_changed", "App changed. Refresh and review again.");
  const result = await db.transaction(async (tx) => {
    await lockAppOwner(tx, owner);
    const [row] = await tx
      .select({ site: proxiedSiteTable, tenant: machineTable.tenantId })
      .from(proxiedSiteTable)
      .innerJoin(
        machineTable,
        and(
          eq(machineTable.machineId, proxiedSiteTable.machineId),
          eq(machineTable.createdByUserId, owner),
          isNull(machineTable.deletedAt),
        ),
      )
      .where(and(eq(proxiedSiteTable.proxiedSiteId, id), eq(proxiedSiteTable.createdByUserId, owner)));
    if (!row) return null;
    const { site } = row;
    const check = () => {
      const proposal = describeApp(site).proposal;
      if (
        !proposal ||
        proposal.action !== input.action ||
        proposal.generation !== input.generation ||
        proposal.app_id !== input.app_id ||
        proposal.watch_id !== input.watch_id ||
        proposal.registration !== input.registration
      )
        throw conflict();
    };
    check();
    const { targetHost, targetPort, machineId } = site;
    const [current] = await tx
      .select()
      .from(machineAppTable)
      .where(
        and(
          eq(machineAppTable.machineId, machineId),
          eq(machineAppTable.createdByUserId, owner),
          eq(machineAppTable.targetHost, targetHost),
          eq(machineAppTable.targetPort, targetPort),
          eq(machineAppTable.state, "verified"),
        ),
      )
      .for("update");
    const now = new Date();
    const closed = [];
    let next: ProxiedSiteRow;
    if (input.action === "reopen") {
      if (
        !current ||
        current.appId !== site.appId ||
        current.generation !== site.appGeneration ||
        current.registration !== input.registration
      )
        throw conflict();
      [next] = await tx
        .update(proxiedSiteTable)
        .set({
          enabled: true,
          disabledAt: null,
          disabledByUserId: null,
          disableReason: null,
          updatedAt: now,
          lastRenewedAt: now,
        })
        .where(and(eq(proxiedSiteTable.proxiedSiteId, id), eq(proxiedSiteTable.enabled, false)))
        .returning();
    } else {
      if (current) throw conflict();
      const appId = `app_${ulid()}`;
      const scope = { machineId, targetHost, targetPort, createdByUserId: owner, tenantId: row.tenant };
      await tx.insert(machineAppTable).values({ ...scope, appId, registration: input.registration });
      const old = await tx
        .update(proxiedSiteTable)
        .set({ enabled: false, disabledAt: now, disableReason: "identity_changed", updatedAt: now })
        .where(
          and(
            eq(proxiedSiteTable.createdByUserId, owner),
            eq(proxiedSiteTable.machineId, machineId),
            eq(proxiedSiteTable.targetHost, targetHost),
            eq(proxiedSiteTable.targetPort, targetPort),
            isNull(proxiedSiteTable.appId),
          ),
        )
        .returning();
      for (const prior of old) {
        const siteId = prior.proxiedSiteId;
        await endSiteAuthority(tx, owner, siteId, now);
        closed.push({
          id: siteId,
          shares: await revokeSitesShares(tx, { owner, siteIds: [siteId], reason: "app_enrolled" }),
        });
      }
      const displayName = defaultDisplayName(targetPort);
      const endpoint = await allocateEndpointHost(tx, displayName);
      [next] = await tx
        .insert(proxiedSiteTable)
        .values({
          ...scope,
          ...endpoint,
          proxiedSiteId: `site_${ulid()}`,
          appId,
          registration: input.registration,
          appGeneration: 1,
          displayName,
          targetScheme: "https",
          auditCorrelationId: `psc_${ulid()}`,
          expiresAt: new Date("9999-12-31T00:00:00Z"),
          lastRenewedAt: now,
        })
        .returning();
    }
    await tx
      .insert(auditEventTable)
      .values({
        auditEventId: `aud_${ulid()}`,
        eventType: `proxied_site.${input.action}`,
        machineId,
        userId: owner,
        createdByUserId: owner,
        eventData: {
          proxied_site_id: next.proxiedSiteId,
          previous_site_id: id,
          app_id: next.appId,
          generation: next.appGeneration,
        },
      });
    check();
    return { next, closed };
  });
  if (!result) return null;
  for (const item of result.closed) {
    closeDisabledSiteWebSockets(item.id);
    endGuestStreams(item.shares, "share_revoked");
  }
  return result.next;
}
