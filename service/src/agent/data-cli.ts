import { createHash, createHmac } from "node:crypto";
import { z } from "zod";
import { and, eq, sql } from "drizzle-orm";
import { config } from "../config.js";
import { Geoapify } from "../personal-data/geoapify.js";
import type { Database } from "../db/client.js";
import { terminalCliActionTable as actions, budDataGrantTable as grants } from "../db/schema.js";
import { countRecords, AccessLog } from "../personal-data/access-log.js";
import { readEvent, validateAccess } from "../personal-data/agent-access.js";
import { AgentDataQueries, type AgentDataCeiling } from "../personal-data/agent-queries.js";
import { CLI_VERSION } from "./cli-version.js";
import { DataRequestError } from "../personal-data/contracts.js";
import type { CliAction } from "./terminal-cli-store.js";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const page = { limit: z.number().int().min(1).max(200).optional(), cursor: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/).optional() };
const window = { from: z.string().max(48), to: z.string().max(48) };
const text = (max: number) => z.string().trim().min(1).max(max).refine(v => !v.includes("\0"));
const center = { latitude: z.number().min(-90).max(90).optional(), longitude: z.number().min(-180).max(180).optional(),
  visit_id: z.string().regex(/^[A-Za-z0-9_]{1,64}$/).optional() };
function validCenter(args: { latitude?: number; longitude?: number; visit_id?: string }) {
  return (args.latitude === undefined) === (args.longitude === undefined) && !(args.latitude !== undefined && args.visit_id);
}
export const dataCommand = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("contacts.search"), args: z.object({ ...page,
    search: z.string().max(200).refine(s => !s.includes("\0")).optional(),
    visibility: z.enum(["visible", "hidden", "all"]).optional() }).strict() }),
  z.object({ operation: z.literal("contacts.get"), args: z.object({ contact_id: id, revision_id: id.optional() }).strict() }),
  z.object({ operation: z.literal("contacts.history"), args: z.object({ ...page, contact_id: id }).strict() }),
  z.object({ operation: z.literal("health.workouts"), args: z.object({ ...window, ...page,
    activity_type: text(64).optional(), order: z.enum(["asc", "desc"]).optional() }).strict() }),
  z.object({ operation: z.literal("health.sleep"), args: z.object({ ...window, ...page,
    timezone: text(64).optional(), limit: z.number().int().min(1).max(31).optional() }).strict() }),
  z.object({ operation: z.literal("location.timeline"), args: z.object({ ...window, ...page, kind: z.enum(["visits", "points", "all"]).optional() }).strict() }),
  z.object({ operation: z.literal("location.recent"), args: z.object({}).strict() }),
  z.object({ operation: z.literal("location.visits"), args: z.object({ ...window, ...page, order: z.enum(["asc", "desc"]).optional() }).strict() }),
  z.object({ operation: z.literal("location.context"), args: z.object({ ...window, contact_id: id }).strict() }),
  z.object({ operation: z.literal("places.list"), args: z.object(page).strict() }),
  z.object({ operation: z.literal("places.details"), args: z.object({ place_id: text(512) }).strict() }),
  z.object({ operation: z.literal("places.nearby"), args: z.object({ ...center, radius_m: z.number().min(30).max(1000).optional(),
    categories: z.array(z.string().max(100).regex(/^[a-z_]+(\.[a-z0-9_]+)*$/)).max(20).optional(), text: text(100).optional() }).strict().refine(validCenter) }),
  z.object({ operation: z.literal("places.save"), args: z.object({ ...center, name: text(120), radius_m: z.number().min(50).max(2000).optional(),
    note: text(500).optional(), address: text(300).optional() }).strict().refine(a => validCenter(a) && (a.latitude !== undefined || !!a.visit_id)) }),
]);
export type DataCommand = z.infer<typeof dataCommand>;
const tools = { "contacts.search": "contacts_search", "contacts.get": "contacts_get", "contacts.history": "contacts_history",
  "health.workouts": "health_workouts", "health.sleep": "health_sleep",
  "location.timeline": "timeline_query", "location.recent": "location_recent", "location.visits": "location_visits",
  "location.context": "location_context", "places.list": "places_list", "places.nearby": "places_nearby",
  "places.details": "place_details", "places.save": "places_create" } as const;
export function dataOperation(value: string): value is DataCommand["operation"] {
  return Object.hasOwn(tools, value);
}

type ReadScope = { createdByUserId: string; budId: string; threadId: string; tenantId: string | null;
  invocationId: string | null; turnId?: string; ceiling?: AgentDataCeiling };
type Request = Pick<CliAction, "machineId" | "sessionId" | "requestId" | "operation">;

// No search strings, contact IDs or hashes of either in the action. The
// worker only needs a stable proof of the effective permission at admission.
export async function readProof(tx: Tx, input: Request, scope: ReadScope): Promise<string | null> {
  if (!scope.invocationId || !dataOperation(input.operation)) return null;
  const version = await validateAccess(scope.createdByUserId, scope.budId, tools[input.operation], tx, input.machineId, scope.ceiling);
  if (input.operation === "places.save") {
    if (scope.ceiling) throw new DataRequestError(403, "automation_data_scope", "Automations cannot save places");
    const [decision] = await tx.select({ save: grants.canSavePlaces }).from(grants)
      .where(and(eq(grants.createdByUserId, scope.createdByUserId), eq(grants.budId, scope.budId), eq(grants.source, "location")));
    if (!decision?.save) throw new DataRequestError(403, "place_save_required", "Saving places is off for this Bud");
  }
  return createHash("sha256").update(JSON.stringify([scope.createdByUserId, scope.budId,
    input.machineId, version, scope.ceiling ?? null])).digest("hex");
}

export async function logRead(tx: Tx, input: Request, scope: ReadScope, outcome: string,
  recordCount?: number, policyVersion?: number): Promise<void> {
  if (!dataOperation(input.operation) || !scope.invocationId) return;
  const automation = scope.ceiling?.automationId;
  const event = readEvent(scope.createdByUserId, { kind: automation ? "automation" : "agent",
    ref: automation ?? scope.threadId, threadId: scope.threadId, turnId: scope.turnId },
    tools[input.operation], undefined, { ...scope, invocationId: scope.invocationId }, scope.ceiling?.automationIds);
  await new AccessLog(tx).record({ ...event, channel: "cli", requestId: input.requestId, machineId: input.machineId,
    terminalSessionId: input.sessionId, outcome, recordCount, policyVersion }, tx);
}

export function readError(error: unknown): string {
  if (!(error instanceof DataRequestError)) throw error;
  switch (error.code) {
    case "invalid_timezone": case "invalid_place": case "invalid_query": case "invalid_time_window": case "history_outside_grant":
    case "place_lookup_failed": case "place_lookup_unavailable": case "place_limit_reached": case "place_save_required":
    case "visit_not_found": case "no_recent_location":
    case "not_found": case "invalid_cursor": case "projection_too_large": case "source_off":
    case "read_budget_exceeded": case "data_permission_required": return error.code;
    default: return "DENIED";
  }
}

// Only the gateway holding the original request ever sees the filter and
// result. Reserve space for the bounded metadata and both wire envelopes.
// Authenticate the native query cursor and page size before SQL. Contacts
// already sign their own cursors. No query strings go into the token.
function cursorCodec(action: CliAction, command: DataCommand) {
  const args = { ...command.args, cursor: undefined };
  const sign = (cursor: string) => createHmac("sha256", config.betterAuthSecret)
    .update(JSON.stringify(["data-v1", action.fingerprint, command.operation, args, cursor])).digest("base64url");
  return {
    wrap: (cursor: string) => sign(cursor) + cursor,
    unwrap(cursor: string) {
      const raw = cursor.slice(43);
      if (!raw || sign(raw) !== cursor.slice(0, 43)) throw new DataRequestError(400, "invalid_cursor", "Invalid cursor");
      return raw;
    },
  };
}

export async function queryData(store: Omit<Database, "$client">, action: CliAction, command: DataCommand,
  ceiling?: AgentDataCeiling, provider?: Geoapify) {
  const queries = AgentDataQueries.forCli(store, provider);
  const codec = cursorCodec(action, command);
  const native = command.operation.startsWith("contacts.");
  const args = { ...command.args };
  if (!native && "cursor" in args && typeof args.cursor === "string") args.cursor = codec.unwrap(args.cursor);
  const response = await queries.execute(action.createdByUserId, tools[command.operation], args, ceiling,
    { cursorBinding: "cli:" + action.fingerprint, pageBytes: 252 * 1024, savePlaces: command.operation === "places.save" });
  const data = response.data;
  if (!native && data && typeof data === "object" && "next_cursor" in data && typeof data.next_cursor === "string")
    data.next_cursor = codec.wrap(data.next_cursor);
  const result = { ...response, operation: command.operation };
  const rows = countRecords(response.data) ?? 0;
  const bytes = Buffer.byteLength(JSON.stringify({ version: CLI_VERSION, request_id: action.requestId, result, code: null }));
  if (bytes > 255 * 1024) throw new DataRequestError(413, "projection_too_large", "Record exceeds CLI limit");
  return { result, rows, bytes };
}

// Called under the owner's release lock, shared by all terminals and gateways.
// Only committed successful deliveries count. Never refund a lost response.
export async function checkBudget(tx: Tx, invocationId: string, rows: number, bytes: number): Promise<void> {
  const [used] = await tx.select({ rows: sql<number>`coalesce(sum(${actions.readRows}),0)::int`,
    bytes: sql<number>`coalesce(sum(${actions.readBytes}),0)::int` }).from(actions)
    .where(eq(actions.invocationId, invocationId));
  if (used.rows + rows > 1000 || used.bytes + bytes > 2 * 1024 * 1024)
    throw new DataRequestError(403, "read_budget_exceeded", "Turn read limit reached");
}
