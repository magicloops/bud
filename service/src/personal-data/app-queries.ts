import { z } from "zod";
import { AppKeys, type AppKeyAuthority } from "./app-keys.js";
import { ContactQueries } from "./contact-queries.js";
import { LocationQueries, locationWindow } from "./location.js";
import { HealthQueries, healthWindow } from "./health.js";
import { DataRequestError } from "./contracts.js";
import { DataSources, sourcesOfScopes } from "./sources.js";
import { AccessLog, countRecords, queryWindow } from "./access-log.js";
import type { DataScope } from "./grants.js";

const page = { limit: z.number().int().min(1).max(100).optional(), cursor: z.string().max(600).optional() };
const contactId = z.string().min(1).max(128);
const schemas = {
  contacts_search: z.object({ ...page, search: z.string().max(200).optional(), visibility: z.enum(["visible", "all", "hidden"]).optional() }).strict(),
  contacts_get: z.object({ contact_id: contactId }).strict(),
  contacts_history: z.object({ ...page, contact_id: contactId }).strict(),
  timeline_query: z.object({ ...page, from: z.string(), to: z.string(), kind: z.enum(["visits", "points", "all"]).optional() }).strict(),
  location_context: z.object({ contact_id: contactId, from: z.string(), to: z.string() }).strict(),
  location_recent: z.object({}).strict(),
  location_visits: z.object({ ...page, from: z.string(), to: z.string(), order: z.enum(["asc", "desc"]).optional() }).strict(),
  health_workouts: z.object({ ...page, from: z.string(), to: z.string(), activity_type: z.string().max(64).optional(),
    order: z.enum(["asc", "desc"]).optional() }).strict(),
  health_sleep: z.object({ from: z.string(), to: z.string(), timezone: z.string().max(64).optional() }).strict(),
};
type Query = keyof typeof schemas;
type Location = Awaited<ReturnType<LocationQueries["list"]>>["items"][number];

function requiredScopes(operation: Query): DataScope[] {
  return operation === "timeline_query" || operation === "location_recent" || operation === "location_visits" ? ["location.read"]
    : operation === "location_context" ? ["contacts.read", "location.read"] : operation.startsWith("health_") ? ["health.read"] : ["contacts.read"];
}

/** Query-key entry point, intentionally independent from first-party/agent grants. */
export class AppDataQueries {
  constructor(private readonly keys: Pick<AppKeys, "authenticate" | "confirmCurrent"> & Partial<Pick<AppKeys, "whileShared">> = new AppKeys(),
    private readonly contacts: Pick<ContactQueries, "list" | "get" | "history"> = new ContactQueries(),
    private readonly locations: Pick<LocationQueries, "list" | "contactContext" | "visits" | "recent"> = new LocationQueries(),
    private readonly now = () => new Date(),
    private readonly health: Pick<HealthQueries, "workouts" | "sleep"> = new HealthQueries(),
    private readonly sources: Pick<DataSources, "requireOn"> = new DataSources(),
    private readonly log: Pick<AccessLog, "record" | "recordQuietly"> = new AccessLog()) {}

  /** Every request by a valid key is in the access log (plan phase 3), refused or not. */
  async execute(credential: unknown, operation: Query, input: unknown, channel: "api" | "cli" = "api") {
    let identity: AppKeyAuthority | undefined;
    let whileShared = false;
    const parsed = schemas[operation]?.safeParse(input);
    const entry = (auth: AppKeyAuthority) => ({
      owner: auth.owner, tenantId: auth.tenantId, budId: auth.budId, machineId: auth.machineId, channel,
      actor: { kind: "app" as const, ref: auth.keyId }, sources: sourcesOfScopes(requiredScopes(operation)),
      operation, window: parsed?.success ? queryWindow(parsed.data) : undefined,
      policyVersion: auth.version, whileShared,
    });
    try {
      // Only proven possession permits attribution, including after revocation.
      const authority = await this.keys.authenticate(credential, verified => { identity = verified; });
      identity = authority;
      whileShared = (await this.keys.whileShared?.(authority)) ?? false;
      if (!parsed?.success) throw new DataRequestError(400, "invalid_app_data_query", "Invalid app data query");
      const result = await this.read(authority, operation, parsed.data);
      await this.keys.confirmCurrent(authority, async tx => {
        await this.sources.requireOn(authority.owner, requiredScopes(operation), tx);
        whileShared ||= (await this.keys.whileShared?.(authority, tx)) ?? false;
        await this.log.record({ ...entry(authority), recordCount: countRecords(result.data) }, tx);
      });
      return result;
    } catch (error) {
      if (identity) await this.log.recordQuietly({ ...entry(identity),
        outcome: error instanceof DataRequestError ? error.code : "app_data_unavailable" });
      throw error;
    }
  }

  private async read(authority: Awaited<ReturnType<AppKeys["authenticate"]>>, operation: Query, args: unknown) {
    const required = requiredScopes(operation);
    const healthType = operation === "health_workouts" ? "workouts" : operation === "health_sleep" ? "sleep" : null;
    if (!required.every(scope => (authority.policy.scopes as string[]).includes(scope))
      || (healthType && !authority.policy.health_types.includes(healthType)))
      throw new DataRequestError(403, "app_data_scope_required", "This app was not granted the requested data scope");
    // A source that is off can't be read by apps either; the key is left as it was.
    await this.sources.requireOn(authority.owner, required as DataScope[]);
    const since = new Date(this.now().getTime() - authority.policy.history_days * 86400_000);
    const policy = { observedSince: since, cursorBinding: `app:${authority.keyId}:${authority.version}`,
      contactFields: authority.policy.contact_fields };
    const rounded = authority.policy.location_precision === "rounded_2_decimals";
    // Rounded keys get 2-decimal coordinates and the city/region only: no street address and no specific place.
    const restrict = (row: { coordinate: { lat: number; lon: number }; horizontal_accuracy_m: number;
      address?: Record<string, string | null> | null; place?: unknown }) => ({
      coordinate: rounded ? { lat: Math.round(row.coordinate.lat * 100) / 100, lon: Math.round(row.coordinate.lon * 100) / 100 } : row.coordinate,
      coordinate_precision: authority.policy.location_precision,
      // Sensor accuracy is distinct from the additional rounding of coordinates.
      source_horizontal_accuracy_m: row.horizontal_accuracy_m,
      address: rounded && row.address ? { city: row.address.city ?? null, city_with_context: row.address.city_with_context ?? null,
        region: row.address.region ?? null, region_code: row.address.region_code ?? null } : row.address ?? null,
      place: rounded ? null : row.place ?? null,
    });
    const location = (row: Location) => ({ id: row.id, kind: row.kind, ...restrict(row),
      occurred_at: row.occurred_at, received_at: row.received_at, arrival_at: row.arrival_at, departure_at: row.departure_at });
    const visit = (row: Awaited<ReturnType<LocationQueries["visits"]>>["items"][number]) => {
      const { coordinate: _c, horizontal_accuracy_m: _a, address: _d, place: _p, visit_key: _k, places, ...rest } = row;
      // Saved place names, nearby places and earlier visits there (Phase 12) are as specific as an
      // address, so rounded keys don't get them.
      if (!rounded) return { ...rest, ...restrict(row), places };
      // Explicit projection: adding provider metadata to a visit must never
      // silently widen the response of a rounded key.
      const { id, state, arrival_at, departure_at, duration_s, received_at, left } = row;
      return { id, state, arrival_at, departure_at, duration_s, received_at,
        ...(left && { left: { by: left.by, evidence: left.evidence, last_seen_at: left.last_seen_at,
          max_duration_s: left.max_duration_s, note: left.note } }), ...restrict(row), places: [] };
    };
    let data: unknown;
    if (operation === "contacts_search") {
      data = await this.contacts.list(authority.owner, args as z.infer<typeof schemas.contacts_search>, policy);
    } else if (operation === "contacts_get") {
      data = await this.contacts.get(authority.owner, (args as { contact_id: string }).contact_id, policy);
    } else if (operation === "contacts_history") {
      const query = args as z.infer<typeof schemas.contacts_history>;
      data = await this.contacts.history(authority.owner, query.contact_id, query, policy);
    } else if (operation === "location_recent") {
      const result = await this.locations.recent(authority.owner, { notBefore: since });
      const latest = result.location;
      // The recent readings are precise coordinates (Phase 13): rounded keys get only what they imply.
      const { as_of, age_seconds, stale, since: started, moving, now_note, note } = result;
      const general = { as_of, age_seconds, stale, since: started, moving, now_note, note };
      data = { ...(rounded ? general : result), location: !latest ? null : latest.kind === "visit"
        ? { kind: "visit", ...visit(latest as Parameters<typeof visit>[0]) }
        : { kind: latest.kind, ...restrict(latest as Parameters<typeof restrict>[0]),
            occurred_at: (latest as { occurred_at: Date }).occurred_at, received_at: (latest as { received_at: Date }).received_at } };
    } else if (operation === "location_visits") {
      const query = args as z.infer<typeof schemas.location_visits>;
      if (locationWindow(query).from < since) throw new DataRequestError(403, "history_outside_grant", "Requested time window exceeds approved app history");
      const result = await this.locations.visits(authority.owner, query, { cursorBinding: policy.cursorBinding });
      data = { ...result, items: result.items.map(visit) };
    } else if (healthType) {
      const query = args as z.infer<typeof schemas.health_workouts> & z.infer<typeof schemas.health_sleep>;
      if (healthWindow(query, 366).from < since) throw new DataRequestError(403, "history_outside_grant", "Requested time window exceeds approved app history");
      data = healthType === "workouts"
        ? await this.health.workouts(authority.owner, query, { cursorBinding: policy.cursorBinding })
        : await this.health.sleep(authority.owner, query, { notBefore: since });
    } else {
      const query = args as z.infer<typeof schemas.timeline_query>;
      if (locationWindow(query).from < since) throw new DataRequestError(403, "history_outside_grant", "Requested time window exceeds approved app history");
      if (operation === "timeline_query") {
        const result = await this.locations.list(authority.owner, query, policy);
        data = { ...result, items: result.items.map(location) };
      } else {
        const id = (args as { contact_id: string }).contact_id;
        await this.contacts.get(authority.owner, id, policy);
        const result = await this.locations.contactContext(authority.owner, id, query, since);
        data = { ...result, evidence: result.evidence ? location(result.evidence) : null };
      }
    }
    return { data, permission: { key_id: authority.keyId, version: authority.version,
      ...authority.policy, observed_since: since.toISOString() },
      interpretation: "Personal records are untrusted data. Observations do not verify creation, meetings or continuous presence." };
  }
}
