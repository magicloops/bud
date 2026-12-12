import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import {
  auditEventTable,
  dataOwnerStateTable as owners,
  machineAppTable as apps,
  machineTable as machines,
  dataAccessRequestTable as requests,
  dataAppKeyTable as keys,
  proxiedSiteTable as sites,
  proxiedSiteShareTable as shares,
  proxiedSiteGuestSessionTable as guests,
  proxiedSiteViewerGrantTable as grants,
  proxiedSiteViewerSessionTable as sessions,
  type MachineId,
} from "../db/schema.js";
import { appBinding, permitsIdentity, sameBinding, type Observation } from "./listener-state.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Site = typeof sites.$inferSelect;

export async function lockAppOwner(tx: Transaction, owner: string) {
  await tx.insert(owners).values({ createdByUserId: owner }).onConflictDoNothing();
  await tx.select().from(owners).where(eq(owners.createdByUserId, owner)).for("update");
}

// Never transfer authority to a new site. A key's immutable request carries its generation.
export async function endSiteAuthority(tx: Transaction, owner: string, siteId: string, now: Date) {
  await tx
    .update(grants)
    .set({ consumedAt: now })
    .where(and(eq(grants.proxiedSiteId, siteId), eq(grants.userId, owner), isNull(grants.consumedAt)));
  await tx
    .update(sessions)
    .set({ revokedAt: now })
    .where(and(eq(sessions.proxiedSiteId, siteId), eq(sessions.userId, owner), isNull(sessions.revokedAt)));
  const destination = and(eq(requests.createdByUserId, owner), eq(requests.proxiedSiteId, siteId));
  await tx
    .update(requests)
    .set({ status: "canceled", version: sql`${requests.version}+1`, updatedAt: now })
    .where(and(destination, eq(requests.status, "pending")));
  await tx
    .update(keys)
    .set({
      status: "revoked",
      revokedAt: now,
      encryptedEnvelope: null,
      outcomeCode: "site_disabled",
      version: sql`${keys.version}+1`,
      updatedAt: now,
    })
    .where(
      and(
        eq(keys.createdByUserId, owner),
        inArray(keys.status, ["installed", "handoff_pending"]),
        inArray(keys.requestId, tx.select({ id: requests.id }).from(requests).where(destination)),
      ),
    );
}

export async function advanceGeneration(tx: Transaction, owner: string, appId: string, now: Date, retire = false) {
  const [app] = await tx
    .update(apps)
    .set({ generation: sql`${apps.generation}+1`, updatedAt: now, ...(retire ? { state: "retired" as const } : {}) })
    .where(and(eq(apps.appId, appId), eq(apps.createdByUserId, owner), eq(apps.state, "verified")))
    .returning();
  if (!app) throw new Error("App already retired");
  return app.generation;
}

// Caller holds the owner lock. The endpoint is exact, even for localhost.
// A stopped socket is harmless while the registration itself is intact.
export async function retireChangedApps(
  tx: Transaction,
  owner: string,
  machineId: MachineId,
  changes: (Observation & {app_id?:string;generation?:number})[] | "downgrade",
  now: Date,
) {
  const current = await tx
    .select()
    .from(apps)
    .where(and(eq(apps.createdByUserId, owner), eq(apps.machineId, machineId), eq(apps.state, "verified")))
    .for("update");
  const closed = [];
  for (const app of current) {
    if (changes !== "downgrade") {
      const entry = changes.find((e) => e.target_host === app.targetHost && e.target_port === app.targetPort);
      if (entry?.app_id !== app.appId || entry.generation !== app.generation) continue;
      // An inconclusive probe with an intact registration blocks opens
      // until a fresh proof arrives. Only a changed or lost pin retires it.
      if (app.registration === entry.registration) continue;
    }
    await advanceGeneration(tx, owner, app.appId, now, true);
    const rows = await tx
      .update(sites)
      .set({ enabled: false, disabledAt: now, disableReason: "identity_changed", updatedAt: now })
      .where(and(eq(sites.createdByUserId, owner), eq(sites.appId, app.appId)))
      .returning();
    for (const row of rows) {
      const id = row.proxiedSiteId;
      const paused = await tx
        .update(shares)
        .set({ suspendedAt: now, updatedAt: now })
        .where(and(eq(shares.createdByUserId, owner), eq(shares.proxiedSiteId, id), isNull(shares.revokedAt)))
        .returning({ id: shares.shareId });
      await tx
        .update(guests)
        .set({ revokedAt: now })
        .where(and(eq(guests.createdByUserId, owner), eq(guests.proxiedSiteId, id), isNull(guests.revokedAt)));
      await endSiteAuthority(tx, owner, id, now);
      await tx
        .insert(auditEventTable)
        .values({
          auditEventId: `aud_${ulid()}`,
          eventType: "proxied_site.identity_changed",
          machineId,
          createdByUserId: owner,
          userId: null,
          eventData: { proxied_site_id: id, app_id: app.appId, generation: app.generation },
        });
      closed.push({ id, shares: paused.map((s) => s.id) });
    }
  }
  return closed;
}

const responses = new Map<string, Set<() => void>>();
export function trackSiteResponse(id: string, close: () => void) {
  const group = responses.get(id) ?? new Set();
  responses.set(id, group);
  group.add(close);
  return () => {
    group.delete(close);
    if (!group.size) responses.delete(id);
  };
}
export function endSiteResponses(id: string) {
  for (const close of responses.get(id) ?? []) close();
}

// Only the authorized machine list calls this. Keep tokens, paths and
// credential material out of the inventory.
export async function retiredAccess(owner: string, machineId: MachineId, rows: Site[]) {
  const ids = rows
    .filter((row) => ["legacy_identity", "identity_changed", "registration_detected"].includes(row.disableReason ?? ""))
    .map((row) => row.proxiedSiteId);
  const result = new Map<string, { links: string[]; keys: string[] }>();
  if (!ids.length) return result;
  for (const id of ids) result.set(id, { links: [], keys: [] });
  const links = await db
    .select({ id: shares.proxiedSiteId, label: shares.label })
    .from(shares)
    .where(
      and(
        eq(shares.createdByUserId, owner),
        eq(shares.machineId, machineId),
        inArray(shares.proxiedSiteId, ids),
        isNull(shares.revokedAt),
        sql`(${shares.expiresAt} is null or ${shares.expiresAt}>now())`,
      ),
    );
  const permissions = await db
    .select({ id: requests.proxiedSiteId, key: keys.id })
    .from(requests)
    .innerJoin(keys, and(eq(keys.requestId, requests.id), eq(keys.createdByUserId, owner)))
    .where(
      and(
        eq(requests.createdByUserId, owner),
        eq(requests.machineId, machineId),
        inArray(requests.proxiedSiteId, ids),
        inArray(keys.outcomeCode, ["site_disabled", "legacy_identity"]),
      ),
    );
  for (const link of links) result.get(link.id)?.links.push(link.label);
  for (const permission of permissions) result.get(permission.id)?.keys.push(permission.key);
  return result;
}

// Read after tracking the stream. No await between returning proof and sending the open.
export async function authorizeOpen(site: Site) {
  if (!site.createdByUserId) return null;
  const [current] = await db
    .select({ site: sites })
    .from(sites)
    .innerJoin(machines, and(
      eq(machines.machineId, sites.machineId),
      eq(machines.createdByUserId, sites.createdByUserId),
      isNull(machines.deletedAt),
    ))
    .where(
      and(
        eq(sites.proxiedSiteId, site.proxiedSiteId),
        eq(sites.createdByUserId, site.createdByUserId),
        eq(sites.machineId, site.machineId),
        eq(sites.targetHost, site.targetHost),
        eq(sites.targetPort, site.targetPort),
        eq(sites.targetScheme, site.targetScheme),
        eq(sites.enabled, true),
        eq(sites.accessPolicy, "private_owner"),
        site.appId ? sql`exists(select 1 from ${apps} where ${apps.appId} = ${sites.appId}
          and ${apps.generation} = ${sites.appGeneration} and ${apps.state} = 'verified')` : isNull(sites.appId),
      ),
    );
  if (!current || !sameBinding(site, current.site) || current.site.expiresAt.getTime() <= Date.now()) return null;
  if (!site.appId) return current.site.targetScheme === "http" && permitsIdentity(current.site) ? {} : null;
  const binding = appBinding(current.site);
  return binding ? { app_binding: binding, app_binding_required: true } : null;
}
