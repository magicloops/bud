import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { config } from "../config.js";
import { db, type Database } from "../db/client.js";
import {
  auditEventTable,
  dataAccessRequestTable,
  dataAppKeyTable,
  dataOwnerStateTable,
  machineTable,
  proxiedSiteGuestSessionTable,
  proxiedSiteShareTable,
  proxiedSiteTable,
} from "../db/schema.js";
import type { AppDataPolicy } from "../personal-data/app-key-contracts.js";
import {
  gatewayOrigin,
  hashToken,
  isProxiedSiteOpenable,
  normalizeProxiedSitePath,
  randomToken,
  revokeSitesShares,
  type ProxiedSiteRow,
} from "./proxied-site.js";
import { endGuestStreams } from "./guest-streams.js";

/**
 * Share links for web views (plan/web-view-sharing): the owner makes a link, and
 * whoever opens it gets a guest session on that one site. The site stays
 * private_owner; a share is an extra credential on it.
 *
 * Tokens are 32 random bytes, stored only as their hash. The link's token is
 * shown to the owner once, in the response that creates it.
 */

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Pick<Database, "select">;
export type ShareRow = typeof proxiedSiteShareTable.$inferSelect;

export const SHARE_EXPIRY_SECONDS = {
  min: 60 * 60,
  default: 24 * 60 * 60,
  max: 30 * 24 * 60 * 60,
} as const;
/** Browsers keep a cookie at most 400 days; a guest of a link that never expires signs in again after that. */
const GUEST_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;
const MAX_SESSIONS = 100;
const SEEN_WRITE_INTERVAL_MS = 60_000;

const keyIds = z.array(z.string().min(1).max(64)).max(20);

export const CreateShareBodySchema = z.object({
  label: z.string().trim().min(1).max(80),
  /** Null means the link does not expire. Omitted means 24 hours. */
  expires_in_seconds: z.number().int().min(SHARE_EXPIRY_SECONDS.min).max(SHARE_EXPIRY_SECONDS.max).nullable().optional(),
  /** Null means no limit. Omitted means the link works once. */
  max_sessions: z.number().int().min(1).max(MAX_SESSIONS).nullable().optional(),
  data_access_ack: keyIds.optional(),
}).strict();

export const ConfirmShareBodySchema = z.object({
  data_access_ack: keyIds,
}).strict();

export const ShareTokenBodySchema = z.object({
  token: z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
}).strict();

export class ShareError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ShareError";
  }
}

export type ShareState = "active" | "used_up" | "suspended" | "expired" | "revoked";

export function shareState(share: ShareRow, site: ProxiedSiteRow, now = new Date()): ShareState {
  if (share.revokedAt) return "revoked";
  if ((share.expiresAt && share.expiresAt <= now) || !isProxiedSiteOpenable(site)) return "expired";
  if (share.suspendedAt) return "suspended";
  if (share.maxSessions !== null && share.sessionCount >= share.maxSessions) return "used_up";
  return "active";
}

export type DataAccessItem = {
  key_id: string;
  app_label: string | null;
  scopes: string[];
  contact_fields: string[];
  health_types: string[];
  location_precision: string;
  history_days: number;
};

/**
 * The owner's lock for personal-data permissions, the one approving an app key
 * takes (AppKeys). Making or resuming a share takes it before reading the app's
 * keys, so a key approved at the same moment either is in what the owner
 * acknowledged or pauses the share: never neither.
 */
async function lockOwner(tx: Transaction, owner: string): Promise<void> {
  await tx.insert(dataOwnerStateTable).values({ createdByUserId: owner }).onConflictDoNothing();
  await tx.select().from(dataOwnerStateTable).where(eq(dataOwnerStateTable.createdByUserId, owner)).for("update");
}

/**
 * `column` names one of the owner's web views of the same local app as `siteId`:
 * the same machine and port. A machine can have several web views of one app, and
 * a guest of any of them reaches the same backend, so what the app can read, and
 * whether it is shared, are asked of the app and not of one web view.
 */
function inSameApp(column: typeof dataAccessRequestTable.proxiedSiteId | typeof proxiedSiteShareTable.proxiedSiteId, owner: string, siteId: string) {
  return sql`${column} in (
    select peer.proxied_site_id from ${proxiedSiteTable} peer
    join ${proxiedSiteTable} self on self.machine_id = peer.machine_id and self.target_port = peer.target_port
      and self.created_by_user_id = peer.created_by_user_id
    where self.proxied_site_id = ${siteId} and self.created_by_user_id = ${owner})`;
}

/**
 * The app keys the site's app holds now: approved, and installed or still being
 * set up. What a guest could read through the app. Keys given through another
 * web view of the same app count (inSameApp).
 */
export async function siteDataAccess(reader: Reader, owner: string, siteId: string, now = new Date()): Promise<DataAccessItem[]> {
  const rows = await reader
    .select({ keyId: dataAppKeyTable.id, definition: dataAccessRequestTable.definition })
    .from(dataAppKeyTable)
    .innerJoin(dataAccessRequestTable, and(
      eq(dataAccessRequestTable.id, dataAppKeyTable.requestId),
      eq(dataAccessRequestTable.createdByUserId, dataAppKeyTable.createdByUserId),
    ))
    .where(and(
      eq(dataAppKeyTable.createdByUserId, owner),
      inSameApp(dataAccessRequestTable.proxiedSiteId, owner, siteId),
      eq(dataAccessRequestTable.status, "approved"),
      or(
        eq(dataAppKeyTable.status, "installed"),
        and(eq(dataAppKeyTable.status, "handoff_pending"), gt(dataAppKeyTable.setupExpiresAt, now)),
      ),
    ))
    .orderBy(dataAppKeyTable.id);
  return rows.map((row) => {
    const definition = row.definition as { app_label?: unknown; data_access?: Partial<AppDataPolicy> };
    const policy = definition.data_access ?? {};
    return {
      key_id: row.keyId,
      app_label: typeof definition.app_label === "string" ? definition.app_label : null,
      scopes: [...(policy.scopes ?? [])],
      contact_fields: [...(policy.contact_fields ?? [])],
      health_types: [...(policy.health_types ?? [])],
      location_precision: policy.location_precision ?? "none",
      history_days: policy.history_days ?? 0,
    };
  });
}

/** Whether the owner's acknowledgement names exactly the keys the app holds. */
export function sameKeys(ack: readonly string[], current: readonly DataAccessItem[]): boolean {
  const acknowledged = new Set(ack);
  return acknowledged.size === ack.length && acknowledged.size === current.length &&
    current.every((item) => acknowledged.has(item.key_id));
}

/**
 * When a new link stops working: 24 hours unless the owner chose otherwise, and
 * never when the owner chose null. Not capped by the site's expiry: guest use
 * renews the site (resolveGuestSession), and a closed site ends its links anyway.
 */
export function shareExpiry(args: { requestedSeconds?: number | null; now: Date }): Date | null {
  if (args.requestedSeconds === null) return null;
  const seconds = args.requestedSeconds ?? SHARE_EXPIRY_SECONDS.default;
  const bounded = Math.min(SHARE_EXPIRY_SECONDS.max, Math.max(SHARE_EXPIRY_SECONDS.min, seconds));
  return new Date(args.now.getTime() + bounded * 1000);
}

/** Live: no expiry, or one still ahead. */
function notExpired(column: typeof proxiedSiteShareTable.expiresAt | typeof proxiedSiteGuestSessionTable.expiresAt, at: Date | ReturnType<typeof sql>) {
  return or(isNull(column), gt(column, at));
}

/** "Safari on iPhone": enough for the owner to recognise who opened a link. Never the user agent itself. */
export function userAgentFamily(userAgent: string | undefined): string | null {
  if (!userAgent) return null;
  const ua = userAgent.slice(0, 512);
  const browser = /Edg(A|iOS)?\//.test(ua) ? "Edge"
    : /OPR\/|Opera/.test(ua) ? "Opera"
      : /Firefox\/|FxiOS/.test(ua) ? "Firefox"
        : /SamsungBrowser/.test(ua) ? "Samsung Internet"
          : /Chrome\/|CriOS/.test(ua) ? "Chrome"
            : /Safari\//.test(ua) ? "Safari"
              : null;
  const os = /iPhone/.test(ua) ? "iPhone"
    : /iPad/.test(ua) ? "iPad"
      : /Android/.test(ua) ? "Android"
        : /CrOS/.test(ua) ? "ChromeOS"
          : /Macintosh|Mac OS X/.test(ua) ? "Mac"
            : /Windows/.test(ua) ? "Windows"
              : /Linux/.test(ua) ? "Linux"
                : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? (os ? `A browser on ${os}` : "Unknown browser");
}

export function shareLink(site: ProxiedSiteRow, token: string): string {
  return `${gatewayOrigin(site.endpointHost)}/__bud/share#${token}`;
}

export function serializeShare(share: ShareRow, site: ProxiedSiteRow, now = new Date()) {
  return {
    share_id: share.shareId,
    proxied_site_id: share.proxiedSiteId,
    label: share.label,
    state: shareState(share, site, now),
    expires_at: share.expiresAt?.toISOString() ?? null,
    max_sessions: share.maxSessions,
    session_count: share.sessionCount,
    data_access_ack: share.dataAccessAck,
    suspended_at: share.suspendedAt?.toISOString() ?? null,
    revoked_at: share.revokedAt?.toISOString() ?? null,
    revoked_reason: share.revokedReason,
    first_used_at: share.firstUsedAt?.toISOString() ?? null,
    first_used_by: share.firstUsedBy,
    last_used_at: share.lastUsedAt?.toISOString() ?? null,
    created_at: share.createdAt.toISOString(),
  };
}

/** The site, locked, when it is the owner's, open, and on a machine that is not deleted. */
async function lockOpenSite(tx: Transaction, owner: string, siteId: string): Promise<ProxiedSiteRow | null> {
  const [row] = await tx
    .select({ site: proxiedSiteTable })
    .from(proxiedSiteTable)
    .innerJoin(machineTable, and(eq(machineTable.machineId, proxiedSiteTable.machineId), isNull(machineTable.deletedAt)))
    .where(and(eq(proxiedSiteTable.proxiedSiteId, siteId), eq(proxiedSiteTable.createdByUserId, owner)))
    .for("update", { of: proxiedSiteTable });
  return row && isProxiedSiteOpenable(row.site) ? row.site : null;
}

export async function createShare(args: {
  owner: string;
  site: ProxiedSiteRow;
  body: z.infer<typeof CreateShareBodySchema>;
  now?: Date;
}): Promise<{ share: ShareRow; token: string; link: string }> {
  const now = args.now ?? new Date();
  const token = randomToken();
  const share = await db.transaction(async (tx) => {
    await lockOwner(tx, args.owner);
    const site = await lockOpenSite(tx, args.owner, args.site.proxiedSiteId);
    if (!site) {
      throw new ShareError(409, "proxied_site_unavailable", "This web view is closed or expired. Open it again to share it.");
    }
    const [active] = await tx
      .select({ n: sql<number>`count(*)::integer` })
      .from(proxiedSiteShareTable)
      .where(and(
        eq(proxiedSiteShareTable.createdByUserId, args.owner),
        isNull(proxiedSiteShareTable.revokedAt),
        notExpired(proxiedSiteShareTable.expiresAt, now),
      ));
    if ((active?.n ?? 0) >= config.proxyShareMaxActivePerOwner) {
      throw new ShareError(429, "share_limit", "Revoke a link you no longer need before making another.");
    }
    const dataAccess = await siteDataAccess(tx, args.owner, site.proxiedSiteId, now);
    const ack = args.body.data_access_ack ?? [];
    if (!sameKeys(ack, dataAccess)) {
      throw new ShareError(409, "share_data_access_changed", "The personal data this app can read has changed. Review it before sharing.", {
        data_access: dataAccess,
      });
    }
    const [row] = await tx
      .insert(proxiedSiteShareTable)
      .values({
        shareId: `pss_${ulid()}`,
        proxiedSiteId: site.proxiedSiteId,
        machineId: site.machineId,
        createdByUserId: args.owner,
        tenantId: site.tenantId,
        tokenHash: hashToken(token),
        label: args.body.label,
        expiresAt: shareExpiry({ requestedSeconds: args.body.expires_in_seconds, now }),
        maxSessions: args.body.max_sessions === undefined ? 1 : args.body.max_sessions,
        dataAccessAck: dataAccess.map((item) => item.key_id),
      })
      .returning();
    await tx.insert(auditEventTable).values({
      auditEventId: `aud_${ulid()}`,
      eventType: "proxied_site.share_created",
      machineId: site.machineId,
      userId: args.owner,
      createdByUserId: args.owner,
      eventData: {
        proxied_site_id: site.proxiedSiteId,
        audit_correlation_id: site.auditCorrelationId,
        share_id: row.shareId,
        label_length: row.label.length,
        expires_at: row.expiresAt?.toISOString() ?? null,
        max_sessions: row.maxSessions,
        data_access_keys: row.dataAccessAck,
      },
    });
    return row;
  });
  return { share, token, link: shareLink(args.site, token) };
}

const ENDED_SHARES_LISTED = 50;

/**
 * The site's shares: every one the owner can still revoke, then the newest of
 * those that have ended. A link that still works is never pushed out of the list
 * by newer history.
 */
export async function listShares(owner: string, site: ProxiedSiteRow, now = new Date()): Promise<{ shares: ShareRow[]; liveCount: number }> {
  const ofSite = and(
    eq(proxiedSiteShareTable.proxiedSiteId, site.proxiedSiteId),
    eq(proxiedSiteShareTable.createdByUserId, owner),
  );
  const live = and(isNull(proxiedSiteShareTable.revokedAt), notExpired(proxiedSiteShareTable.expiresAt, now));
  const [revocable, ended] = await Promise.all([
    db.select().from(proxiedSiteShareTable).where(and(ofSite, live)).orderBy(desc(proxiedSiteShareTable.createdAt)),
    db.select().from(proxiedSiteShareTable).where(and(ofSite, sql`not (${live})`))
      .orderBy(desc(proxiedSiteShareTable.createdAt)).limit(ENDED_SHARES_LISTED),
  ]);
  return { shares: [...revocable, ...ended], liveCount: revocable.length };
}

/** Revoke one of the site's shares, or all of them. Returns the shares revoked now. */
export async function revokeShares(args: {
  owner: string;
  site: ProxiedSiteRow;
  shareId?: string;
}): Promise<string[]> {
  const revoked = await db.transaction(async (tx) => {
    const ids = await revokeSitesShares(tx, {
      owner: args.owner,
      siteIds: [args.site.proxiedSiteId],
      shareIds: args.shareId ? [args.shareId] : undefined,
      reason: "owner_revoked",
    });
    for (const shareId of ids) {
      await tx.insert(auditEventTable).values({
        auditEventId: `aud_${ulid()}`,
        eventType: "proxied_site.share_revoked",
        machineId: args.site.machineId,
        userId: args.owner,
        createdByUserId: args.owner,
        eventData: { proxied_site_id: args.site.proxiedSiteId, share_id: shareId, reason: "owner_revoked" },
      });
    }
    return ids;
  });
  endGuestStreams(revoked, "share_revoked");
  return revoked;
}

export async function getShare(owner: string, site: ProxiedSiteRow, shareId: string): Promise<ShareRow | null> {
  const [row] = await db
    .select()
    .from(proxiedSiteShareTable)
    .where(and(
      eq(proxiedSiteShareTable.shareId, shareId),
      eq(proxiedSiteShareTable.proxiedSiteId, site.proxiedSiteId),
      eq(proxiedSiteShareTable.createdByUserId, owner),
    ));
  return row ?? null;
}

/** Resume a share paused because the app was given more data, once the owner has seen what it can read now. */
export async function confirmShare(args: {
  owner: string;
  site: ProxiedSiteRow;
  shareId: string;
  dataAccessAck: string[];
  now?: Date;
}): Promise<ShareRow | null> {
  const now = args.now ?? new Date();
  return db.transaction(async (tx) => {
    await lockOwner(tx, args.owner);
    const [share] = await tx
      .select()
      .from(proxiedSiteShareTable)
      .where(and(
        eq(proxiedSiteShareTable.shareId, args.shareId),
        eq(proxiedSiteShareTable.proxiedSiteId, args.site.proxiedSiteId),
        eq(proxiedSiteShareTable.createdByUserId, args.owner),
      ))
      .for("update");
    if (!share) return null;
    if (share.revokedAt || (share.expiresAt && share.expiresAt <= now)) {
      throw new ShareError(409, "share_unavailable", "This link no longer works. Make a new one.");
    }
    const dataAccess = await siteDataAccess(tx, args.owner, args.site.proxiedSiteId, now);
    if (!sameKeys(args.dataAccessAck, dataAccess)) {
      throw new ShareError(409, "share_data_access_changed", "The personal data this app can read has changed. Review it before sharing.", {
        data_access: dataAccess,
      });
    }
    const [row] = await tx
      .update(proxiedSiteShareTable)
      .set({ suspendedAt: null, dataAccessAck: dataAccess.map((item) => item.key_id), updatedAt: now })
      .where(eq(proxiedSiteShareTable.shareId, share.shareId))
      .returning();
    if (share.suspendedAt) {
      await tx.insert(auditEventTable).values({
        auditEventId: `aud_${ulid()}`,
        eventType: "proxied_site.share_confirmed",
        machineId: args.site.machineId,
        userId: args.owner,
        createdByUserId: args.owner,
        eventData: { proxied_site_id: args.site.proxiedSiteId, share_id: share.shareId, data_access_keys: row.dataAccessAck },
      });
    }
    return row;
  });
}

/**
 * Pause the live shares of the site's app: it was just given (more) personal
 * data, which the owner did not confirm for these links. Covers every web view of
 * the same app (inSameApp). Called in the transaction that approves the key,
 * which holds the owner's lock. End the returned shares' streams after commit
 * (endGuestStreams).
 */
export async function suspendSiteShares(tx: Transaction, args: {
  owner: string;
  siteId: string;
  reason: string;
}): Promise<string[]> {
  const rows = await tx
    .update(proxiedSiteShareTable)
    .set({ suspendedAt: sql`now()`, updatedAt: sql`now()` })
    .where(and(
      inSameApp(proxiedSiteShareTable.proxiedSiteId, args.owner, args.siteId),
      eq(proxiedSiteShareTable.createdByUserId, args.owner),
      isNull(proxiedSiteShareTable.revokedAt),
      isNull(proxiedSiteShareTable.suspendedAt),
      notExpired(proxiedSiteShareTable.expiresAt, sql`now()`),
    ))
    .returning({
      shareId: proxiedSiteShareTable.shareId,
      machineId: proxiedSiteShareTable.machineId,
      proxiedSiteId: proxiedSiteShareTable.proxiedSiteId,
    });
  for (const row of rows) {
    await tx.insert(auditEventTable).values({
      auditEventId: `aud_${ulid()}`,
      eventType: "proxied_site.share_suspended",
      machineId: row.machineId,
      userId: args.owner,
      createdByUserId: args.owner,
      eventData: { proxied_site_id: row.proxiedSiteId, share_id: row.shareId, reason: args.reason },
    });
  }
  return rows.map((row) => row.shareId);
}

/** Whether the site's app has a share a guest could use now, through any of its web views. For tagging app reads "while shared". */
export async function siteHasLiveShare(reader: Reader, owner: string, siteId: string): Promise<boolean> {
  const [row] = await reader
    .select({ shareId: proxiedSiteShareTable.shareId })
    .from(proxiedSiteShareTable)
    .where(and(
      inSameApp(proxiedSiteShareTable.proxiedSiteId, owner, siteId),
      eq(proxiedSiteShareTable.createdByUserId, owner),
      isNull(proxiedSiteShareTable.revokedAt),
      isNull(proxiedSiteShareTable.suspendedAt),
      notExpired(proxiedSiteShareTable.expiresAt, sql`now()`),
    ))
    .limit(1);
  return Boolean(row);
}

/** What the landing page shows before the guest continues. Uses nothing up. */
export async function peekShare(args: {
  site: ProxiedSiteRow;
  token: string;
  now?: Date;
}): Promise<{ state: "available"; label: string; once: boolean } | { state: "unavailable" }> {
  const now = args.now ?? new Date();
  const [share] = await db
    .select()
    .from(proxiedSiteShareTable)
    .where(and(
      eq(proxiedSiteShareTable.tokenHash, hashToken(args.token)),
      eq(proxiedSiteShareTable.proxiedSiteId, args.site.proxiedSiteId),
    ));
  if (!share || share.createdByUserId !== args.site.createdByUserId || shareState(share, args.site, now) !== "active") {
    return { state: "unavailable" };
  }
  return { state: "available", label: share.label, once: share.maxSessions === 1 };
}

class Unavailable extends Error {}

/**
 * Use a link: one guest session, if the link has uses left. The count is taken
 * in the same statement that checks it, so two browsers racing on a link that
 * works once cannot both get in.
 *
 * The site is locked before the share is touched, the order disabling and
 * renewing a site take them in: taken the other way round, the two could deadlock
 * and the owner's disable be the one PostgreSQL aborts.
 */
export async function acceptShare(args: {
  site: ProxiedSiteRow;
  token: string;
  userAgent?: string;
}): Promise<
  | { ok: true; guestToken: string; expiresAt: Date | null; redirectPath: string; shareId: string }
  | { ok: false }
> {
  const family = userAgentFamily(args.userAgent);
  const guestToken = randomToken();
  try {
    return await db.transaction(async (tx) => {
      const site = args.site.createdByUserId
        ? await lockOpenSite(tx, args.site.createdByUserId, args.site.proxiedSiteId)
        : null;
      if (!site) {
        throw new Unavailable();
      }
      const [share] = await tx
        .update(proxiedSiteShareTable)
        .set({
          sessionCount: sql`${proxiedSiteShareTable.sessionCount} + 1`,
          firstUsedAt: sql`coalesce(${proxiedSiteShareTable.firstUsedAt}, now())`,
          firstUsedBy: sql`coalesce(${proxiedSiteShareTable.firstUsedBy}, ${family})`,
          lastUsedAt: sql`now()`,
          updatedAt: sql`now()`,
        })
        .where(and(
          eq(proxiedSiteShareTable.tokenHash, hashToken(args.token)),
          eq(proxiedSiteShareTable.proxiedSiteId, args.site.proxiedSiteId),
          isNull(proxiedSiteShareTable.revokedAt),
          isNull(proxiedSiteShareTable.suspendedAt),
          notExpired(proxiedSiteShareTable.expiresAt, sql`now()`),
          sql`(${proxiedSiteShareTable.maxSessions} is null or ${proxiedSiteShareTable.sessionCount} < ${proxiedSiteShareTable.maxSessions})`,
        ))
        .returning();
      if (!share || share.createdByUserId !== site.createdByUserId) {
        throw new Unavailable();
      }
      const guestSessionId = `psg_${ulid()}`;
      await tx.insert(proxiedSiteGuestSessionTable).values({
        guestSessionId,
        shareId: share.shareId,
        proxiedSiteId: share.proxiedSiteId,
        createdByUserId: share.createdByUserId,
        tenantId: share.tenantId,
        tokenHash: hashToken(guestToken),
        expiresAt: share.expiresAt,
        userAgentFamily: family,
        lastSeenAt: new Date(),
      });
      await tx.insert(auditEventTable).values({
        auditEventId: `aud_${ulid()}`,
        eventType: "proxied_site.share_session_created",
        machineId: share.machineId,
        userId: null,
        createdByUserId: share.createdByUserId,
        eventData: {
          proxied_site_id: share.proxiedSiteId,
          share_id: share.shareId,
          guest_session_id: guestSessionId,
          session_number: share.sessionCount,
          user_agent_family: family,
        },
      });
      return {
        ok: true as const,
        guestToken,
        expiresAt: share.expiresAt,
        redirectPath: normalizeProxiedSitePath(site.defaultPath),
        shareId: share.shareId,
      };
    });
  } catch (error) {
    if (error instanceof Unavailable) return { ok: false };
    throw error;
  }
}

const lastSeenWrites = new Map<string, number>();
const SITE_RENEW_SLACK_MS = 24 * 60 * 60 * 1000;

/**
 * Guest use keeps the web view open, as the owner's use does: otherwise a link
 * that never expires would stop when the site's TTL ran out. Writes at most once
 * a day per site, and never reopens a site that is closed.
 */
async function renewSiteForGuest(site: ProxiedSiteRow, owner: string, now: Date): Promise<void> {
  const ttlMs = config.proxiedSiteTtlSeconds * 1000;
  if (site.expiresAt.getTime() > now.getTime() + ttlMs - SITE_RENEW_SLACK_MS) return;
  await db.update(proxiedSiteTable)
    .set({ expiresAt: new Date(now.getTime() + ttlMs) })
    .where(and(
      eq(proxiedSiteTable.proxiedSiteId, site.proxiedSiteId),
      eq(proxiedSiteTable.createdByUserId, owner),
      eq(proxiedSiteTable.enabled, true),
      gt(proxiedSiteTable.expiresAt, now),
      lt(proxiedSiteTable.expiresAt, new Date(now.getTime() + ttlMs - SITE_RENEW_SLACK_MS)),
    ));
}

/** The guest a cookie belongs to, when its session and its share both still let it in to this site. */
export async function resolveGuestSession(args: {
  site: ProxiedSiteRow;
  token: string | null;
  now?: Date;
}): Promise<{ shareId: string; guestSessionId: string; ownerUserId: string; expiresAt: Date | null } | null> {
  if (!args.token || !args.site.createdByUserId) return null;
  const now = args.now ?? new Date();
  const [row] = await db
    .select({
      guestSessionId: proxiedSiteGuestSessionTable.guestSessionId,
      shareId: proxiedSiteShareTable.shareId,
      owner: proxiedSiteShareTable.createdByUserId,
      expiresAt: proxiedSiteShareTable.expiresAt,
    })
    .from(proxiedSiteGuestSessionTable)
    .innerJoin(proxiedSiteShareTable, eq(proxiedSiteShareTable.shareId, proxiedSiteGuestSessionTable.shareId))
    .where(and(
      eq(proxiedSiteGuestSessionTable.tokenHash, hashToken(args.token)),
      eq(proxiedSiteGuestSessionTable.proxiedSiteId, args.site.proxiedSiteId),
      eq(proxiedSiteShareTable.proxiedSiteId, args.site.proxiedSiteId),
      isNull(proxiedSiteGuestSessionTable.revokedAt),
      notExpired(proxiedSiteGuestSessionTable.expiresAt, now),
      isNull(proxiedSiteShareTable.revokedAt),
      isNull(proxiedSiteShareTable.suspendedAt),
      notExpired(proxiedSiteShareTable.expiresAt, now),
    ))
    .limit(1);
  if (!row || row.owner !== args.site.createdByUserId) return null;

  const last = lastSeenWrites.get(row.guestSessionId) ?? 0;
  if (now.getTime() - last >= SEEN_WRITE_INTERVAL_MS) {
    lastSeenWrites.set(row.guestSessionId, now.getTime());
    if (lastSeenWrites.size > 10_000) {
      for (const [id, at] of lastSeenWrites) if (now.getTime() - at >= SEEN_WRITE_INTERVAL_MS) lastSeenWrites.delete(id);
    }
    void Promise.all([
      db.update(proxiedSiteGuestSessionTable).set({ lastSeenAt: now })
        .where(eq(proxiedSiteGuestSessionTable.guestSessionId, row.guestSessionId)),
      db.update(proxiedSiteShareTable).set({ lastUsedAt: now })
        .where(eq(proxiedSiteShareTable.shareId, row.shareId)),
      renewSiteForGuest(args.site, row.owner, now),
    ]).catch(() => null);
  }
  return { shareId: row.shareId, guestSessionId: row.guestSessionId, ownerUserId: row.owner, expiresAt: row.expiresAt };
}

/**
 * Whether a guest session resolved a moment ago is still let in. Read once the
 * guest's stream is tracked (guest-streams), so a share revoked or paused while
 * the stream was being set up does not leave it open.
 */
export async function guestSessionLive(args: { siteId: string; guestSessionId: string; now?: Date }): Promise<boolean> {
  const now = args.now ?? new Date();
  const [row] = await db
    .select({ guestSessionId: proxiedSiteGuestSessionTable.guestSessionId })
    .from(proxiedSiteGuestSessionTable)
    .innerJoin(proxiedSiteShareTable, eq(proxiedSiteShareTable.shareId, proxiedSiteGuestSessionTable.shareId))
    .innerJoin(proxiedSiteTable, eq(proxiedSiteTable.proxiedSiteId, proxiedSiteGuestSessionTable.proxiedSiteId))
    .where(and(
      eq(proxiedSiteGuestSessionTable.guestSessionId, args.guestSessionId),
      eq(proxiedSiteGuestSessionTable.proxiedSiteId, args.siteId),
      isNull(proxiedSiteGuestSessionTable.revokedAt),
      notExpired(proxiedSiteGuestSessionTable.expiresAt, now),
      isNull(proxiedSiteShareTable.revokedAt),
      isNull(proxiedSiteShareTable.suspendedAt),
      notExpired(proxiedSiteShareTable.expiresAt, now),
      eq(proxiedSiteTable.enabled, true),
      gt(proxiedSiteTable.expiresAt, now),
    ))
    .limit(1);
  return Boolean(row);
}

/** The guest's cookie: host-only, HttpOnly, and gone when the share expires (or after 400 days, for one that does not). */
export function buildGuestCookie(token: string, expiresAt: Date | null, now = new Date()): string {
  const maxAge = expiresAt
    ? Math.max(0, Math.floor((expiresAt.getTime() - now.getTime()) / 1000))
    : GUEST_COOKIE_MAX_AGE_SECONDS;
  const parts = [`${config.proxyGuestCookieName}=${token}`, "Path=/", "HttpOnly", `Max-Age=${maxAge}`, "SameSite=Lax"];
  if (config.proxyPublicScheme === "https") parts.push("Secure");
  return parts.join("; ");
}
