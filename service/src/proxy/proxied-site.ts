import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { config } from "../config.js";
import { db, type Database } from "../db/client.js";
import {
  auditEventTable,
  authSessionTable,
  machineTable,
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
import { listenerState, type Availability } from "./listener-state.js";
import { endGuestStreams } from "./guest-streams.js";
import type { MachineId } from "../db/schema.js";
import { threadMayUseMachine } from "../machines/grants.js";

export const PROXIED_SITE_PRIVATE_OWNER = "private_owner";
export const PROXIED_SITE_TARGET_HOSTS = ["127.0.0.1", "::1", "localhost"] as const;
export const DEFAULT_PROXIED_SITE_TARGET_HOST: (typeof PROXIED_SITE_TARGET_HOSTS)[number] = "localhost";

const proxiedSiteTargetHostSet = new Set<string>(PROXIED_SITE_TARGET_HOSTS);

export const CreateProxiedSiteBodySchema = z.object({
  target_host: z.string().optional(),
  target_port: z.number().int().min(1).max(65535),
  path: z.string().optional().default("/"),
  title: z.string().trim().min(1).max(120).optional(),
  allow_distinct_host: z.boolean().optional(),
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

export class ProxiedSiteOverlapError extends ProxiedSiteValidationError {
  constructor(public readonly existingHost: string, port: number) {
    super(
      "proxied_site_overlap",
      `A web view already uses ${existingHost} on port ${port}. Reuse it with target_host="${existingHost}" or confirm a separate view with allow_distinct_host=true.`,
    );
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

async function allocateEndpointHost(tx: Transaction, title: string): Promise<{ slug: string; endpointHost: string }> {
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

type SiteRequest = {
  viewer: Viewer;
  machineId: MachineId;
  body: CreateProxiedSiteBody;
  transportStatus?: ProxyTransportStatus;
};

// Preview and execution share the same port lock and selection policy.
// Callers that queue an open must compare the selection again at dispatch.
export async function selectProxiedSiteTarget(tx: Transaction, args: SiteRequest): Promise<ProxiedSiteRow | null> {
  const portOnly = args.body.target_host === undefined;
  const targetHost = normalizeProxiedSiteTargetHost(args.body.target_host ?? DEFAULT_PROXIED_SITE_TARGET_HOST);
  // Lock even when no row exists yet. Manual and agent opens can race.
  const key = JSON.stringify(["proxied_site", args.viewer.userId, args.machineId, args.body.target_port]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  const now = new Date();
  if (!args.body.reuse_existing) return null;
  const exact = eq(proxiedSiteTable.targetHost, targetHost);
  // localhost can reach either family. A shared port alone doesn't prove
  // the same listener or HTTP virtual host, so never substitute a name.
  const live = gt(proxiedSiteTable.expiresAt, now);
  const overlap = !portOnly && args.body.allow_distinct_host ? undefined : and(
    live,
    targetHost === "localhost"
      ? inArray(proxiedSiteTable.targetHost, ["127.0.0.1", "::1"])
      : eq(proxiedSiteTable.targetHost, "localhost"),
  );
  const [existing, second] = await tx
    .select()
    .from(proxiedSiteTable)
    .where(and(
      eq(proxiedSiteTable.machineId, args.machineId),
      eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
      eq(proxiedSiteTable.targetPort, args.body.target_port),
      eq(proxiedSiteTable.accessPolicy, PROXIED_SITE_PRIVATE_OWNER),
      eq(proxiedSiteTable.enabled, true),
      sql`${proxiedSiteTable.endpointHost} = ${proxiedSiteTable.slug} || '.' || ${config.proxyBaseDomain.trim().toLowerCase()}`,
      or(exact, overlap),
    ))
    .orderBy(desc(portOnly ? live : exact), asc(proxiedSiteTable.createdAt), asc(proxiedSiteTable.proxiedSiteId))
    .limit(portOnly ? 2 : 1)
    .for("update");

  if (existing) {
    if (second && second.expiresAt > now) {
      throw new ProxiedSiteValidationError(
        "proxied_site_host_required",
        `Multiple web views use port ${args.body.target_port}. Choose a host or select an existing site.`,
      );
    }
    if (!portOnly && existing.targetHost !== targetHost) {
      throw new ProxiedSiteOverlapError(existing.targetHost, existing.targetPort);
    }
  }
  return existing ?? null;
}

export async function createOrReuseProxiedSite(args: SiteRequest, database: Database | Transaction = db,
  expectedSiteId?: string | null,
): Promise<{ site: ProxiedSiteRow; transportStatus: ProxyTransportStatus; reused: boolean }> {
  const targetHost = normalizeProxiedSiteTargetHost(args.body.target_host ?? DEFAULT_PROXIED_SITE_TARGET_HOST);
  const defaultPath = normalizeProxiedSitePath(args.body.path);
  const displayName = args.body.title?.trim() || defaultDisplayName(args.body.target_port);
  const transportStatus = args.transportStatus ?? resolveProxyTransportStatus(args.machineId);
  return database.transaction(async (tx) => {
    const existing = await selectProxiedSiteTarget(tx, args);
    if (expectedSiteId !== undefined && (existing?.proxiedSiteId ?? null) !== expectedSiteId) {
      throw new ProxiedSiteValidationError("web_view_changed", "Saved sites changed. Check the port again.");
    }
    const now = new Date();
    if (existing) {
      await retireExpiredSiteSessions(tx, args.viewer.userId, existing.proxiedSiteId, now, existing);
      const [site] = await tx
        .update(proxiedSiteTable)
        .set({ expiresAt: renewExpiry(now), lastRenewedAt: now, updatedAt: now })
        .where(eq(proxiedSiteTable.proxiedSiteId, existing.proxiedSiteId))
        .returning();
      return { site, transportStatus, reused: true };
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
}

export async function getAuthorizedProxiedSite(
  viewer: Viewer,
  proxiedSiteId: string,
  database: Pick<Database, "select"> = db,
): Promise<ProxiedSiteRow | null> {
  const [row] = await database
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
  targetPort?: number;
  /** CLI inventory pages use an immutable site ID cursor. */
  afterSiteId?: string;
  limit?: number;
}, database: Pick<Database, "select"> = db): Promise<ProxiedSiteRow[]> {
  return database
    .select()
    .from(proxiedSiteTable)
    .where(
      and(
        eq(proxiedSiteTable.machineId, args.machineId),
        eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
        args.afterSiteId ? gt(proxiedSiteTable.proxiedSiteId, args.afterSiteId) : undefined,
        // An older view on a proposed port can sit outside the most recent 50.
        args.targetPort === undefined ? undefined : eq(proxiedSiteTable.targetPort, args.targetPort),
      ),
    )
    .orderBy(args.afterSiteId === undefined ? desc(proxiedSiteTable.updatedAt) : asc(proxiedSiteTable.proxiedSiteId))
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
  if (args.body.enabled !== undefined) {
    update.enabled = args.body.enabled;
    update.disabledAt = args.body.enabled ? null : now;
    update.disabledByUserId = args.body.enabled ? null : args.viewer.userId;
    update.disableReason = args.body.enabled ? null : "user_requested";
    if (args.body.enabled) {
      update.expiresAt = renewExpiry(now);
      update.lastRenewedAt = now;
    }
  }

  let revoked: string[] = [];
  const row = await db.transaction(async (tx) => {
    if (args.body.enabled === true) {
      await retireExpiredSiteSessions(tx, args.viewer.userId, args.proxiedSiteId, now);
    }
    const [updated] = await tx
      .update(proxiedSiteTable)
      .set(update)
      .where(
        and(
          eq(proxiedSiteTable.proxiedSiteId, args.proxiedSiteId),
          eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
        ),
      )
      .returning();
    if (args.body.enabled === false) {
      await invalidateViewerAccess(tx, args.viewer.userId, args.proxiedSiteId, now);
      revoked = await revokeSitesShares(tx, { owner: args.viewer.userId, siteIds: [args.proxiedSiteId], reason: "site_disabled" });
    }
    return updated;
  });

  if (args.body.enabled === false) {
    closeDisabledSiteStreams(args.proxiedSiteId);
    endGuestStreams(revoked, "share_revoked");
  }

  return row ?? existing;
}

type DisableSite = {
  viewer: Viewer;
  proxiedSiteId: string;
  reason?: string;
};

export async function disableAuthorizedProxiedSite(args: DisableSite): Promise<ProxiedSiteRow | null> {
  const result = await db.transaction(tx => disableSiteInTransaction(tx, args));
  if (!result) return null;
  closeDisabledSiteStreams(args.proxiedSiteId);
  endGuestStreams(result.revoked, "share_revoked");
  return result.site;
}

export async function disableSiteInTransaction(tx: Transaction, args: DisableSite,
  expected?: { machineId: MachineId; updatedAt: string }): Promise<{ site: ProxiedSiteRow; revoked: string[] } | null> {
  const [existing] = await tx.select().from(proxiedSiteTable).where(and(
    eq(proxiedSiteTable.proxiedSiteId, args.proxiedSiteId),
    eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
  )).for("update");
  if (!existing || (expected && (existing.machineId !== expected.machineId ||
    existing.updatedAt.toISOString() !== expected.updatedAt))) return null;
  if (!existing.enabled) return { site: existing, revoked: [] };
  const now = new Date();
  const [updated] = await tx
    .update(proxiedSiteTable)
    .set({
      enabled: false,
      disabledAt: now,
      disabledByUserId: args.viewer.userId,
      disableReason: args.reason ?? "user_requested",
      updatedAt: now,
    })
    .where(
      and(
        eq(proxiedSiteTable.proxiedSiteId, args.proxiedSiteId),
        eq(proxiedSiteTable.createdByUserId, args.viewer.userId),
      ),
    )
    .returning();
  await invalidateViewerAccess(tx, args.viewer.userId, args.proxiedSiteId, now);
  const revoked = await revokeSitesShares(tx, { owner: args.viewer.userId, siteIds: [args.proxiedSiteId], reason: "site_disabled" });

  await tx.insert(auditEventTable).values({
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

  return { site: updated, revoked };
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

export async function invalidateViewerAccess(tx: Transaction, owner: string, siteId: string, now: Date): Promise<void> {
  await tx.update(proxiedSiteViewerGrantTable).set({ consumedAt: now }).where(and(
    eq(proxiedSiteViewerGrantTable.proxiedSiteId, siteId), eq(proxiedSiteViewerGrantTable.userId, owner),
    isNull(proxiedSiteViewerGrantTable.consumedAt),
  ));
  await tx.update(proxiedSiteViewerSessionTable).set({ revokedAt: now }).where(and(
    eq(proxiedSiteViewerSessionTable.proxiedSiteId, siteId), eq(proxiedSiteViewerSessionTable.userId, owner),
    isNull(proxiedSiteViewerSessionTable.revokedAt),
  ));
}

/**
 * Before an expired site is renewed: revoke the share links it had. An expired
 * site's links do not work, and renewing it must not bring them back: the port
 * may serve something else by now, and whoever held a link never expected to see
 * that. The site row is locked, so the check and the renewal are one step.
 */
async function retireExpiredSiteSessions(
  tx: Transaction, owner: string, proxiedSiteId: string, now: Date, lockedSite?: ProxiedSiteRow,
): Promise<void> {
  const site = lockedSite ?? (await tx
    .select({ expiresAt: proxiedSiteTable.expiresAt })
    .from(proxiedSiteTable)
    .where(and(eq(proxiedSiteTable.proxiedSiteId, proxiedSiteId), eq(proxiedSiteTable.createdByUserId, owner)))
    .for("update"))[0];
  if (site && site.expiresAt.getTime() <= Date.now()) {
    await invalidateViewerAccess(tx, owner, proxiedSiteId, now);
    await revokeSitesShares(tx, { owner, siteIds: [proxiedSiteId], reason: "site_expired" });
  }
}

const responses = new Map<string, Set<() => void>>();
export function trackSiteResponse(id: string, close: () => void): () => void {
  const group = responses.get(id) ?? new Set<() => void>();
  responses.set(id, group);
  group.add(close);
  return () => {
    group.delete(close);
    if (!group.size && responses.get(id) === group) responses.delete(id);
  };
}

// Recheck the authorized target in the existing stream write, after tracking
// the response/socket so a concurrent disable also reaches the live stream.
export async function recordSiteStream(site: ProxiedSiteRow, owner: string, operationId: string, streamId: string): Promise<boolean> {
  if (site.createdByUserId !== owner) return false;
  const result = await db.update(proxiedSiteTable)
    .set({ operationId, activeStreamId: streamId, lastAccessedAt: new Date(), updatedAt: new Date() })
    .where(and(
      eq(proxiedSiteTable.proxiedSiteId, site.proxiedSiteId),
      eq(proxiedSiteTable.createdByUserId, owner),
      eq(proxiedSiteTable.machineId, site.machineId),
      eq(proxiedSiteTable.targetHost, site.targetHost),
      eq(proxiedSiteTable.targetPort, site.targetPort),
      eq(proxiedSiteTable.targetScheme, "http"),
      eq(proxiedSiteTable.accessPolicy, PROXIED_SITE_PRIVATE_OWNER),
      eq(proxiedSiteTable.enabled, true),
      sql`${proxiedSiteTable.expiresAt} > clock_timestamp()`,
      sql`exists (select 1 from ${machineTable} where ${machineTable.machineId} = ${site.machineId}
        and ${machineTable.createdByUserId} = ${owner} and ${machineTable.deletedAt} is null)`,
    ));
  return result.rowCount === 1;
}

export function closeDisabledSiteStreams(proxiedSiteId: string): number {
  for (const close of responses.get(proxiedSiteId) ?? []) close();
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

export async function lockThreadWebView(tx: Transaction, threadId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"thread-web-view:" + threadId}, 0))`);
}

export async function attachThreadWebView(args: {
  viewer: Viewer;
  thread: Pick<typeof threadTable.$inferSelect, "threadId" | "tenantId">;
  proxiedSiteId: string;
  selectedPath?: string;
}, database: Database | Transaction = db): Promise<ThreadWebViewRow | null> {
  return database.transaction(async tx => {
    await lockThreadWebView(tx, args.thread.threadId);
    const site = await getAuthorizedProxiedSite(args.viewer, args.proxiedSiteId, tx);
    // The site's machine must be one this thread's Bud has been granted.
    if (!site || !isProxiedSiteOpenable(site) || !(await threadMayUseMachine(args.thread.threadId, site.machineId, tx))) {
      return null;
    }

    // Keep attachment revisions distinguishable at JS millisecond precision.
    const now = sql`greatest(clock_timestamp(), coalesce((select max(updated_at) + interval '1 millisecond'
      from thread_web_view where thread_id = ${args.thread.threadId} and created_by_user_id = ${args.viewer.userId}), '-infinity'))`;
    const selectedPath =
      args.selectedPath === undefined ? null : normalizeProxiedSitePath(args.selectedPath);
    const [row] = await tx
      .insert(threadWebViewTable)
      .values({
        threadId: args.thread.threadId,
        machineId: site.machineId,
        proxiedSiteId: site.proxiedSiteId,
        selectedPath,
        tenantId: args.thread.tenantId,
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
  });
}

export async function getThreadWebViewForThread(args: {
  viewer: Viewer;
  threadId: string;
}, database: Pick<Database, "select"> = db): Promise<{ attachment: ThreadWebViewRow; site: ProxiedSiteRow } | null> {
  const [attachment] = await database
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

  const site = await getAuthorizedProxiedSite(args.viewer, attachment.proxiedSiteId, database);
  // The thread's Bud must still hold a grant to the site's machine.
  if (!site || !(await threadMayUseMachine(args.threadId, site.machineId, database))) {
    return null;
  }

  return { attachment, site };
}

export async function detachThreadWebView(args: {
  viewer: Viewer;
  threadId: string;
}, database: Database | Transaction = db): Promise<boolean> {
  return database.transaction(async tx => {
    await lockThreadWebView(tx, args.threadId);
    const deleted = await tx.delete(threadWebViewTable).where(and(
      eq(threadWebViewTable.threadId, args.threadId),
      eq(threadWebViewTable.createdByUserId, args.viewer.userId),
    )).returning({ threadId: threadWebViewTable.threadId });

    return deleted.length > 0;
  });
}

export function isProxiedSiteOpenable(site: ProxiedSiteRow): boolean {
  return site.enabled && site.expiresAt.getTime() > Date.now();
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
): Record<string, unknown> & { listener_state: Availability } {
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
  if (!site || site.createdByUserId !== grant.userId || !isProxiedSiteOpenable(site)) {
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
    if (!current || !isProxiedSiteOpenable(current)) return false;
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
  if (!session || session.userId !== args.site.createdByUserId) {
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
