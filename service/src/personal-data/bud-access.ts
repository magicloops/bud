import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { db, type Database } from "../db/client.js";
import { budTable as buds, machineTable as machines, budMachineTable as links,
  budDataGrantTable as policies, budDataMachineTable as selections, budDataDecisionTable as decisions,
  dataSourceSettingTable as settings, proxiedSiteShareTable as shares,
  automationTable as rules, automationRevisionTable as revisions, dataSourceRequestTable as requests,
  agentDataGrantTable as limits } from "../db/schema.js";
import type { HealthDataType } from "./health.js";
import { DataRequestError } from "./contracts.js";
import { DataGrants, lockDataOwner } from "./grants.js";
import { SOURCES, sourcesOfScopes, type SourceId } from "./sources.js";

type Reader = Pick<Database, "select">;
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
const denied = (source: SourceId) => new DataRequestError(403, "data_permission_required",
  "Review this Bud's access in Data sources", false, 0, { source });
const stale = () => new DataRequestError(409, "grant_conflict", "Access or machines changed. Reload and review again.");

export function triggerSource(event: string): SourceId | null {
  if (event === "schedule") return null;
  if (event === "contact.added") return "contacts";
  if (event === "workout.completed") return "health";
  return "location";
}

export function selectedMachines(reader: Reader, owner: string, budId: string, source: SourceId, machineId?: string) {
  return reader.select({ grant: links.grantId, id: machines.machineId }).from(selections)
    .innerJoin(links, and(eq(links.createdByUserId, owner), eq(links.budId, budId),
      eq(links.machineId, selections.machineId), eq(links.grantId, selections.grantId)))
    .innerJoin(machines, and(eq(machines.machineId, links.machineId), eq(machines.createdByUserId, owner), isNull(machines.deletedAt)))
    .where(and(eq(selections.createdByUserId, owner), eq(selections.budId, budId),
      machineId === undefined ? undefined : eq(selections.machineId, machineId), eq(selections.source, source)));
}

export async function budReadVersion(reader: Reader, owner: string, budId: string, source: SourceId, machineId?: string, healthType?: HealthDataType): Promise<string | null> {
  const scope = source + ".read";
  const [row] = await reader.select({ version: policies.version, account: limits.version, changed: settings.changedAt })
    .from(policies)
    .innerJoin(settings, and(eq(settings.createdByUserId, owner), eq(settings.source, source), eq(settings.enabled, true)))
    .innerJoin(limits, and(eq(limits.createdByUserId, owner), sql`${limits.scopes} ? ${scope}`))
    .where(and(eq(policies.createdByUserId, owner), eq(policies.budId, budId),
      eq(policies.source, source), eq(policies.allowed, true),
      healthType ? sql`${limits.healthTypes} ? ${healthType}` : undefined));
  if (!row || row.version <= 0) return null;
  let binding = "";
  if (machineId !== undefined) {
    const [selection] = await selectedMachines(reader, owner, budId, source, machineId);
    if (!selection) return null;
    binding = selection.grant;
  }
  return [row.account, row.version, row.changed.getTime(), binding].join(":");
}

export async function triggerAllowed(reader: Reader, owner: string, definition: {
  bud_id: string; event_type: string; data_access: { scopes: readonly string[] };
}): Promise<boolean> {
  // A workout can still run without optional location enrichment. A schedule
  // has no trigger source, so check the data it explicitly requested.
  const source = triggerSource(definition.event_type);
  for (const required of source ? [source] : sourcesOfScopes(definition.data_access.scopes)) {
    const type = definition.event_type === "workout.completed" ? "workouts" : undefined;
    if (!await budReadVersion(reader, owner, definition.bud_id, required, undefined, type)) return false;
  }
  return true;
}

export async function readVersions(reader: Reader, owner: string, budId: string, sources: SourceId[], machineId?: string, healthType?: HealthDataType): Promise<string> {
  const versions = [];
  for (const source of sources) {
    const version = await budReadVersion(reader, owner, budId, source, machineId, source === "health" ? healthType : undefined);
    if (!version) throw denied(source);
    versions.push(version);
  }
  return versions.join("|");
}

const change = z.object({ bud_id: z.string().min(1), source: z.enum(["contacts", "location", "health"]),
  review: z.string().length(64), allowed: z.boolean(), grant_ids: z.array(z.string().uuid()),
  can_save_places: z.boolean().optional() }).strict()
  .refine(v => !v.can_save_places || (v.allowed && v.source === "location"));
type Decision = z.infer<typeof change>;

export class BudAccess {
  constructor(private readonly database: Omit<Database, "$client"> = db) {}

  // All queries, including review inventory, are scoped to the signed-in owner.
  async list(owner: string, budId?: string) {
    const owned = await this.database.select({ id: buds.budId, name: buds.name }).from(buds)
      .where(and(eq(buds.createdByUserId, owner), isNull(buds.deletedAt), budId === undefined ? undefined : eq(buds.budId, budId)))
      .orderBy(buds.name, buds.budId);
    if (budId !== undefined && !owned.length) throw new DataRequestError(404, "not_found", "Bud not found");
    const grant = await new DataGrants(this.database).get(owner);
    const [available, saved, selected, switches, active, pending, shared] = await Promise.all([
      this.database.select({ bud: links.budId, machine_id: links.machineId, grant_id: links.grantId,
        name: machines.name, is_default: links.isDefault }).from(links)
        .innerJoin(machines, and(eq(machines.machineId, links.machineId), eq(machines.createdByUserId, owner), isNull(machines.deletedAt)))
        .where(eq(links.createdByUserId, owner)).orderBy(links.grantId),
      this.database.select().from(policies).where(eq(policies.createdByUserId, owner)),
      this.database.select().from(selections).where(eq(selections.createdByUserId, owner)),
      this.database.select().from(settings).where(eq(settings.createdByUserId, owner)),
      this.database.select({ id: rules.id, definition: revisions.definition }).from(rules)
        .innerJoin(revisions, and(eq(revisions.automationId, rules.id), eq(revisions.revision, rules.activeRevision),
          eq(revisions.createdByUserId, owner))).where(and(eq(rules.createdByUserId, owner), eq(rules.state, "enabled"))),
      this.database.select({ bud: requests.budId, source: requests.source }).from(requests)
        .where(and(eq(requests.createdByUserId, owner), eq(requests.status, "pending"))),
      this.database.select({ id: shares.shareId, machine: shares.machineId }).from(shares)
        .where(and(eq(shares.createdByUserId, owner), isNull(shares.revokedAt), isNull(shares.suspendedAt),
          sql`(${shares.expiresAt} is null or ${shares.expiresAt} > clock_timestamp())`)).orderBy(shares.shareId),
    ]);
    const items = owned.flatMap(bud => SOURCES.map(({ id: source, scope }) => {
      const policy = saved.find(p => p.budId === bud.id && p.source === source);
      const setting = switches.find(s => s.source === source);
      const machines = available.filter(m => m.bud === bud.id).map(m => ({
        machine_id: m.machine_id, grant_id: m.grant_id, name: m.name, is_default: m.is_default,
        selected: selected.some(s => s.budId === bud.id && s.source === source && s.grantId === m.grant_id),
        shares: shared.filter(s => s.machine === m.machine_id).length,
      }));
      const review = createHash("sha256").update(JSON.stringify([bud, source, policy?.version, grant.version,
        setting?.changedAt, setting?.enabled, machines, shared.filter(s => machines.some(m => m.machine_id === s.machine))])).digest("hex");
      const automations = active.filter(r => r.definition.bud_id === bud.id &&
        (r.definition.data_access as { scopes: string[] }).scopes.includes(scope)).map(r => String(r.definition.name));
      return { bud_id: bud.id, name: bud.name, source, machines, review, automations,
        pending: pending.filter(r => r.bud === bud.id && r.source === source).length,
        enabled: !!setting?.enabled, account_allowed: grant.scopes.includes(scope),
        can_save_places: policy?.canSavePlaces ?? false,
        allowed: !!policy?.allowed && policy.version > 0, legacy: policy?.version === 0, version: policy?.version ?? 0 };
    }));
    return { items, grant };
  }

  async save(owner: string, body: unknown): ReturnType<BudAccess["list"]> {
    const parsed = z.object({ decisions: z.array(change).min(1) }).strict().safeParse(body);
    if (!parsed.success) throw stale();
    await this.database.transaction(tx => this.apply(tx, owner, parsed.data.decisions));
    return this.list(owner);
  }

  async approveRequest(tx: Tx, owner: string, budId: string, source: string, body: unknown, machineId?: string | null): Promise<void> {
    const parsed = change.safeParse(body);
    if (!parsed.success || parsed.data.can_save_places || !parsed.data.allowed || parsed.data.bud_id !== budId || parsed.data.source !== source) throw stale();
    await this.apply(tx, owner, [parsed.data]);
    if (machineId && !(await selectedMachines(tx, owner, budId, parsed.data.source, machineId)).length) throw stale();
  }

  private async apply(tx: Tx, owner: string, changes: Decision[]) {
    await lockDataOwner(tx, owner);
    const ids = changes.map(c => c.bud_id);
    const targets = await tx.select({ id: buds.budId, tenantId: buds.tenantId }).from(buds)
      .where(and(eq(buds.createdByUserId, owner), inArray(buds.budId, ids), isNull(buds.deletedAt))).orderBy(buds.budId).for("share");
    await tx.select({ id: links.grantId }).from(links)
      .where(and(eq(links.createdByUserId, owner), inArray(links.budId, ids))).orderBy(links.grantId).for("share");
    const { items, grant } = await new BudAccess(tx).list(owner);
    const scopes = new Set(grant.scopes);
    const seen = new Set<string>();
    for (const input of changes) {
      const bud = targets.find(b => b.id === input.bud_id);
      const item = items.find(i => i.bud_id === input.bud_id && i.source === input.source);
      if (!bud || !item) throw new DataRequestError(404, "not_found", "Bud not found");
      if (seen.has(item.review) || item.review !== input.review) throw stale();
      seen.add(item.review);
      const selected = item.machines.filter(m => input.grant_ids.includes(m.grant_id));
      if (selected.length !== input.grant_ids.length || input.allowed !== (selected.length > 0)) throw stale();
      if (input.allowed) scopes.add(input.source + ".read");
      const key = { budId: bud.id, source: input.source, createdByUserId: owner, tenantId: bud.tenantId };
      // Only an explicit settings decision can grant saves.
      const values = { allowed: input.allowed, version: item.version + 1, canSavePlaces: input.can_save_places ?? false };
      await tx.insert(policies).values({ ...key, ...values }).onConflictDoUpdate({
        target: [policies.budId, policies.source, policies.createdByUserId], set: values });
      await tx.delete(selections).where(and(eq(selections.createdByUserId, owner), eq(selections.budId, bud.id), eq(selections.source, input.source)));
      if (selected.length) await tx.insert(selections).values(selected.map(m => ({ ...key, machineId: m.machine_id, grantId: m.grant_id })));
      await tx.insert(decisions).values({ ...key, ...values, id: ulid(), decidedByUserId: owner, grantIds: input.grant_ids });
    }
    if (scopes.size !== grant.scopes.length) await new DataGrants(tx).update(owner, { ...grant, scopes: [...scopes] });
  }
}
