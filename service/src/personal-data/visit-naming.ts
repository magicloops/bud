import { AccessLog, GEOAPIFY } from "./access-log.js";
import { sql, and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import { lockDataOwner } from "./grants.js";
import { dataSourceSettingTable as settings, locationVisitNameTable as names } from "../db/schema.js";
import { Geoapify, nearbyRadius } from "./geoapify.js";

/** Only recent visits and fixes are named as they come in; older ones by the backfill. */
export const NAMING_WINDOW_MS = 2 * 86400_000;
/** A lookup that found nothing waits this long before it's tried again. */
const RETRY_MS = 10 * 60_000;

type Candidate = { version: string; owner: string; key: string; latitude: number; longitude: number; accuracy: number };

class NamingCanceled extends Error {}
type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

// An off/on cycle invalidates previously selected work too. Only hold the
// owner lock for checking the switch and appending a log or saving a name.
export async function nameWhileEnabled(database: Database, geoapify: Geoapify, row: Omit<Candidate, "key">,
  save: (tx: Tx, result: {
    address: Awaited<ReturnType<Geoapify["reverse"]>>; nearby: NonNullable<Awaited<ReturnType<Geoapify["nearbyPlaces"]>>>;
  }) => Promise<void>) {
  const checked = (run: (tx: Tx) => Promise<void>) => database.transaction(async tx => {
    await lockDataOwner(tx, row.owner);
    const [setting] = await tx.select({ enabled: settings.enabled }).from(settings)
      .where(and(eq(settings.createdByUserId, row.owner), eq(settings.source, "location"),
        sql`${settings.changedAt} = ${row.version}::timestamptz`)).for("share");
    if (!setting?.enabled) throw new NamingCanceled();
    await run(tx);
  });
  const provider = geoapify.guarded(operation => checked(async tx => {
    await new AccessLog(tx).record({ owner: row.owner, actor: { kind: "processor", ref: GEOAPIFY },
      sources: ["location"], operation, recordCount: 1 }, tx);
  }));
  try {
    const address = await provider.reverse(row.latitude, row.longitude);
    const nearby = await provider.nearbyPlaces(row.latitude, row.longitude, nearbyRadius(row.accuracy));
    if (!nearby || (!address && !nearby.length)) return false;
    await checked(tx => save(tx, { address, nearby }));
    return true;
  } catch (error) {
    if (error instanceof NamingCanceled) return false;
    throw error;
  }
}

/**
 * Names visits and the fixes taken when Bud opens (Phase 11), on the service instead of the phone:
 * a visit when it's first reported and again after a later report (its completion moves the
 * coordinate), and a foreground fix once. The lookups run outside any transaction; the name is
 * then saved by itself. Names the phone sent from Apple (`source = 'apple'`) are left to the
 * backfill, which needs approval.
 */
export class VisitNaming {
  private readonly retryAt = new Map<string, number>();
  constructor(private readonly database: Database = db, private readonly geoapify = new Geoapify(), private readonly now = () => new Date()) {}

  get available() { return this.geoapify.available; }

  /** Names up to `limit` candidates; whether any were found (so a caller can keep going). */
  async nameNext(limit = 5, ownerFilter?: string): Promise<boolean> {
    if (!this.available) return false;
    const key = (r: Candidate) => JSON.stringify([r.owner, r.key, r.version]);
    for (const [id, until] of this.retryAt) if (until <= this.now().getTime()) this.retryAt.delete(id);
    const due = (await this.candidates(limit * 2, ownerFilter)).filter(row => !this.retryAt.has(key(row))).slice(0, limit);
    for (const row of due) {
      const saved = await nameWhileEnabled(this.database, this.geoapify, row, async (tx, { address, nearby }) => {
        const values = { address, place: nearby[0] ?? null, nearby, namedAt: this.now(),
          receivedAt: sql`clock_timestamp()`, source: "geoapify", rawEventId: null };
        await tx.insert(names).values({ id: ulid(), visitKey: row.key, createdByUserId: row.owner, ...values })
          .onConflictDoUpdate({ target: [names.createdByUserId, names.visitKey], set: values, setWhere: sql`${names.source} = 'geoapify'` });
      });
      if (!saved) this.retryAt.set(key(row), this.now().getTime() + RETRY_MS);
    }
    return due.length > 0;
  }

  /** Visits without a name, or with one older than their latest report; foreground fixes without one. */
  private async candidates(limit: number, ownerFilter?: string): Promise<Candidate[]> {
    const since = new Date(this.now().getTime() - NAMING_WINDOW_MS).toISOString();
    const owner = ownerFilter ? sql`and v.created_by_user_id = ${ownerFilter}` : sql``;
    const fixOwner = ownerFilter ? sql`and o.created_by_user_id = ${ownerFilter}` : sql``;
    const result = await this.database.execute<Candidate>(sql`
      (select v.created_by_user_id as owner, v.visit_key as key, v.latitude, v.longitude, v.horizontal_accuracy_m as accuracy,
        v.received_at as at, s.changed_at::text as version
        from location_visit v join data_source_setting s on s.created_by_user_id = v.created_by_user_id and s.source = 'location' and s.enabled
        left join location_visit_name n on n.created_by_user_id = v.created_by_user_id and n.visit_key = v.visit_key
        where v.started_at > ${since}::timestamptz ${owner}
          and (n.id is null or (n.source = 'geoapify' and n.received_at < v.received_at)))
      union all
      (select o.created_by_user_id, o.visit_key, o.latitude, o.longitude, o.horizontal_accuracy_m, o.received_at, s.changed_at::text
        from location_observation o join data_source_setting s on s.created_by_user_id = o.created_by_user_id and s.source = 'location' and s.enabled
        join data_event e on e.id = o.raw_event_id and e.created_by_user_id = o.created_by_user_id
        left join location_visit_name n on n.created_by_user_id = o.created_by_user_id and n.visit_key = o.visit_key
        where o.kind = 'fix' and o.visit_key is not null and o.occurred_at > ${since}::timestamptz ${fixOwner}
          and e.raw_envelope->'payload'->>'reason' = 'foreground' and n.id is null)
      order by at limit ${limit}`);
    return result.rows.map(row => ({ version: row.version, owner: row.owner, key: row.key, latitude: Number(row.latitude), longitude: Number(row.longitude),
      accuracy: Number(row.accuracy) }));
  }
}
