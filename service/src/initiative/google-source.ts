import { createHash } from "node:crypto";
import { z } from "zod";
import { googleConnections, type GoogleConnections } from "../google/connections.js";
import { GoogleError, GoogleHttpError } from "../google/config.js";
import type { GoogleRequest } from "../google/tool-contracts.js";
import type { InitiativeObservation } from "./contracts.js";

type Json = Record<string, unknown>;
const DAY = 86_400_000;
export const CALENDAR_LOOKAHEAD_DAYS = 30;
const PAGE_SIZE = 25, MESSAGE_BATCH = 10, SNAPSHOT_BYTES = 32_768, CURSOR_BYTES = 128 * 1024;
const id = z.string().min(1).max(1024).refine(value => value !== "." && value !== ".." &&
  [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127));
const mailId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const token = z.string().min(1).max(8192);
const historyId = z.string().regex(/^\d{1,32}$/);
const instant = z.string().datetime({ offset: true });
const common = { version: z.literal(1), connectionId: id, grantEpoch: z.number().int().nonnegative(), establishedAt: instant };
const gmailCursor = z.object({ ...common, service: z.literal("gmail"), historyId, pageToken: token.optional(),
  pending: z.object({ offset: z.number().int().min(1).max(10_000), prefixHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict().optional(),
}).strict();
const calendarCursor = z.object({ ...common, service: z.literal("calendar"), calendarId: id,
  windowStart: instant, windowEnd: instant, syncToken: token.optional(), pageToken: token.optional(),
  refreshing: z.literal(true).optional(),
}).strict();
const cursorSchema = z.discriminatedUnion("service", [gmailCursor, calendarCursor]);
export type GoogleSourceCursor = z.infer<typeof cursorSchema>;
export type GoogleSourcePage = {
  cursor: GoogleSourceCursor; grantEpoch: number; accountEmail: string | null;
  reset: boolean; ready: boolean; observations: InitiativeObservation[];
};
export type GoogleSourceInput = {
  owner: string; connectionId: string; service: "gmail" | "calendar"; calendarId?: string;
  grantEpoch: number | null; cursor: Record<string, unknown> | null;
  /** Current source generation only; the collector does not read snapshots on reset pages. */
  getSnapshot: (itemId: string) => Promise<Json | null>;
};
export type GoogleSourceOptions = {
  connections?: Pick<GoogleConnections, "readAuthorization" | "call">;
  signal?: AbortSignal; now?: () => Date;
  /** The worker may fence a stopped rule or lost source lease before each read. */
  checkpoint?: () => Promise<void>;
};
const object = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
function invalid(): never { throw new GoogleError("google_source_invalid_response"); }
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : invalid();
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}
function revision(resource: Json): string {
  return createHash("sha256").update(canonical(resource)).digest("hex");
}
/** Never silently clip evidence into a plausible complete email/event. */
function bounded(resource: Json): Json {
  if (Buffer.byteLength(JSON.stringify(resource)) <= SNAPSHOT_BYTES) return resource;
  return { id: resource.id, ...(resource.status ? { status: resource.status } : {}), initiative_content_omitted: true };
}
function timezone(value: unknown): string {
  if (typeof value !== "string" || value.length > 100) return invalid();
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return value; } catch { return invalid(); }
}
function calendarResource(value: unknown, timeZone: string): Json {
  if (!object(value)) return invalid();
  parse(id, value.id);
  const resource = { ...value };
  // All-day dates have no offset. Calendar collection timezone is authoritative.
  for (const field of ["start", "end", "originalStartTime"]) {
    const time = resource[field];
    if (object(time) && typeof time.date === "string" && time.timeZone === undefined) resource[field] = { ...time, timeZone };
  }
  return resource;
}
function dateInZone(value: string, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(value));
  return ["year", "month", "day"].map(type => parts.find(part => part.type === type)!.value).join("-");
}
function inWindow(resource: Json | null, cursor: z.infer<typeof calendarCursor>, timeZone: string): boolean | undefined {
  if (!resource || !object(resource.start) || !object(resource.end)) return undefined;
  if (typeof resource.start.date === "string" && typeof resource.end.date === "string") {
    return resource.end.date > dateInZone(cursor.windowStart, timeZone) && resource.start.date <= dateInZone(cursor.windowEnd, timeZone);
  }
  if (typeof resource.start.dateTime !== "string" || typeof resource.end.dateTime !== "string") return undefined;
  const start = Date.parse(resource.start.dateTime), end = Date.parse(resource.end.dateTime);
  return Number.isFinite(start) && Number.isFinite(end) ? end > Date.parse(cursor.windowStart) && start < Date.parse(cursor.windowEnd) : undefined;
}
const CALENDAR_FIELDS = "timeZone,nextPageToken,nextSyncToken,items(id,etag,status,created,updated,summary,description,location,start,end,originalStartTime,recurringEventId,recurrence,creator,organizer,attendees,attendeesOmitted,hangoutLink,conferenceData,eventType,transparency,visibility)";

/**
 * Collect one durable transition. Caller atomically saves observations before the
 * cursor under its active-rule/source lease; failed persistence replays safely.
 * No model, Google mutation, database write, or notification occurs here.
 */
export async function collectGoogleSourcePage(input: GoogleSourceInput, options: GoogleSourceOptions = {}): Promise<GoogleSourcePage> {
  const connections = options.connections ?? googleConnections, observedAt = (options.now ?? (() => new Date()))();
  if (!input.owner || !["gmail", "calendar"].includes(input.service) || !Number.isFinite(observedAt.getTime()))
    throw new GoogleError("google_source_invalid_context");
  parse(id, input.connectionId);
  const calendarId = input.service === "calendar" ? parse(id, input.calendarId ?? "primary") : undefined;
  const signal = AbortSignal.any([AbortSignal.timeout(60_000), ...(options.signal ? [options.signal] : [])]);
  const active = async () => { signal.throwIfAborted(); await options.checkpoint?.(); signal.throwIfAborted(); };
  await active();
  const authorization = await connections.readAuthorization(input.owner, input.connectionId, input.service);
  const checkpoint = async () => {
    await active();
    await connections.readAuthorization(input.owner, input.connectionId, input.service, authorization.grant_epoch);
    signal.throwIfAborted();
  };
  const get = async (path: string, query: GoogleRequest["query"]): Promise<Json> => {
    await checkpoint();
    const result = await connections.call(input.owner, input.connectionId, { method: "GET", path, query }, signal,
      checkpoint, input.service, { access: "read" });
    await checkpoint();
    return result;
  };
  const parsed = cursorSchema.safeParse(input.cursor);
  let cursor = parsed.success ? parsed.data : null;
  let reset = !cursor || cursor.service !== input.service || cursor.connectionId !== input.connectionId ||
    cursor.grantEpoch !== authorization.grant_epoch || input.grantEpoch !== authorization.grant_epoch ||
    cursor.service === "calendar" && cursor.calendarId !== calendarId;
  if (reset) cursor = null;
  const base = { version: 1 as const, connectionId: input.connectionId, grantEpoch: authorization.grant_epoch,
    establishedAt: observedAt.toISOString() };
  const finish = async (next: GoogleSourceCursor, ready: boolean, observations: InitiativeObservation[]): Promise<GoogleSourcePage> => {
    if (Buffer.byteLength(JSON.stringify(next)) > CURSOR_BYTES) throw new GoogleError("google_source_cursor_too_large");
    await checkpoint();
    return { cursor: next, grantEpoch: authorization.grant_epoch, accountEmail: authorization.email, reset, ready, observations };
  };
  if (input.service === "gmail") {
    const baseline = async () => {
      const profile = await get("/profile", { fields: "emailAddress,historyId" });
      if (typeof profile.emailAddress !== "string" || !authorization.email || profile.emailAddress.toLowerCase() !== authorization.email.toLowerCase())
        throw new GoogleError("google_source_account_changed");
      reset = true;
      return finish({ ...base, service: "gmail", historyId: parse(historyId, profile.historyId) }, true, []);
    };
    if (!cursor || cursor.service !== "gmail") return baseline();
    const current = cursor;
    let response: Json;
    try { response = await get("/history", { startHistoryId: current.historyId, pageToken: current.pageToken,
      historyTypes: "messageAdded", maxResults: PAGE_SIZE, fields: "history(id,messagesAdded(message(id))),historyId,nextPageToken" }); }
    catch (error) { if (error instanceof GoogleHttpError && error.status === 404) return baseline(); throw error; }
    const records = parse(z.array(z.object({ id: historyId, messagesAdded: z.array(z.object({ message: z.object({ id: mailId }) })).optional() })).max(PAGE_SIZE), response.history ?? []);
    const ids = parse(z.array(mailId).max(10_000), [...new Set(records.flatMap(record => record.messagesAdded?.map(item => item.message.id).sort() ?? []))]);
    const nextHistoryId = parse(historyId, response.historyId);
    const nextPageToken = response.nextPageToken === undefined ? undefined : parse(token, response.nextPageToken);
    if (BigInt(nextHistoryId) < BigInt(current.historyId) || nextPageToken && nextPageToken === current.pageToken ||
      records.some(record => BigInt(record.id) <= BigInt(current.historyId) || BigInt(record.id) > BigInt(nextHistoryId))) return invalid();
    const prefixHash = (offset: number) => revision({ ids: ids.slice(0, offset) });
    // Re-fetching keeps cursors small. A changed provider prefix safely replays
    // from zero; stable message revisions deduplicate already committed work.
    const offset = current.pending && current.pending.offset <= ids.length && prefixHash(current.pending.offset) === current.pending.prefixHash
      ? current.pending.offset : 0;
    const observations: InitiativeObservation[] = [];
    for (const messageId of ids.slice(offset, offset + MESSAGE_BATCH)) {
      let message: Json;
      try { message = await get(`/messages/${encodeURIComponent(messageId)}`, { format: "full",
        fields: "id,threadId,labelIds,internalDate,historyId,payload" }); }
      catch (error) { if (error instanceof GoogleHttpError && error.status === 404) continue; throw error; }
      if (message.id !== messageId) throw new GoogleError("google_resource_changed");
      observations.push({ itemId: messageId, revision: `received:${messageId}`, resource: bounded(message), change: "received", observedAt,
        baseline: typeof message.internalDate === "string" && Number(message.internalDate) < Date.parse(current.establishedAt) });
    }
    const processed = Math.min(ids.length, offset + MESSAGE_BATCH);
    if (processed < ids.length) return finish({ ...current, pending: { offset: processed, prefixHash: prefixHash(processed) } }, false, observations);
    const { pending: _pending, pageToken: _page, ...stable } = current;
    return finish({ ...stable, historyId: nextPageToken ? current.historyId : nextHistoryId,
      ...(nextPageToken ? { pageToken: nextPageToken } : {}) }, !nextPageToken, observations);
  }
  let current: z.infer<typeof calendarCursor> = cursor?.service === "calendar" ? cursor : { ...base, service: "calendar", calendarId: calendarId!,
    windowStart: new Date(observedAt.getTime() - DAY).toISOString(), windowEnd: new Date(observedAt.getTime() + CALENDAR_LOOKAHEAD_DAYS * DAY).toISOString() };
  const baseline = !current.syncToken;
  let response: Json;
  try { response = await get(`/calendars/${encodeURIComponent(calendarId!)}/events`, {
    maxResults: PAGE_SIZE, singleEvents: true, showDeleted: true, fields: CALENDAR_FIELDS, pageToken: current.pageToken,
    ...(current.syncToken ? { syncToken: current.syncToken } : { timeMin: current.windowStart, timeMax: current.windowEnd }),
  }); }
  catch (error) {
    if (error instanceof GoogleHttpError && (error.status === 404 || error.status === 403 && error.code === "google_access_denied"))
      throw new GoogleError("initiative_source_access_lost");
    if (!(error instanceof GoogleHttpError) || error.status !== 410) throw error;
    // Persist invalidation before starting a new full sync; no stale snapshots or
    // old pending decisions may survive the reset generation.
    reset = true;
    current = { ...base, service: "calendar", calendarId: calendarId!, windowStart: new Date(observedAt.getTime() - DAY).toISOString(),
      windowEnd: new Date(observedAt.getTime() + CALENDAR_LOOKAHEAD_DAYS * DAY).toISOString() };
    return finish(current, false, []);
  }
  const nextPageToken = response.nextPageToken === undefined ? undefined : parse(token, response.nextPageToken);
  const nextSyncToken = response.nextSyncToken === undefined ? undefined : parse(token, response.nextSyncToken);
  if ((!nextPageToken && !nextSyncToken) || nextPageToken && (nextSyncToken || nextPageToken === current.pageToken)) return invalid();
  const timeZone = timezone(response.timeZone), items = parse(z.array(z.record(z.unknown())).max(PAGE_SIZE), response.items ?? []);
  const observations: InitiativeObservation[] = [];
  for (const item of items) {
    const resource = calendarResource(item, timeZone), itemId = resource.id as string;
    const previous = reset ? null : await input.getSnapshot(itemId);
    const change = resource.status === "cancelled" ? "cancelled" : previous ? "updated" :
      typeof resource.created === "string" && Date.parse(resource.created) >= Date.parse(current.establishedAt) ? "created" : "updated";
    const outside = inWindow(resource, current, timeZone) === false && (!previous || inWindow(previous, current, timeZone) === false);
    observations.push({ itemId, revision: revision(resource), resource: bounded(resource), previous: previous && bounded(previous), change, observedAt,
      baseline: baseline && (!current.refreshing || !previous || revision(resource) === revision(previous)) || outside || Array.isArray(resource.recurrence) });
  }
  const { pageToken: _page, ...stable } = current;
  if (nextPageToken) return finish({ ...stable, pageToken: nextPageToken }, false, observations);
  if (current.syncToken && observedAt.getTime() >= Date.parse(current.windowEnd) - 7 * DAY) {
    const { syncToken: _sync, ...refresh } = stable;
    return finish({ ...refresh, refreshing: true, windowStart: new Date(observedAt.getTime() - DAY).toISOString(),
      windowEnd: new Date(observedAt.getTime() + CALENDAR_LOOKAHEAD_DAYS * DAY).toISOString() }, false, observations);
  }
  const { refreshing: _refreshing, ...synced } = stable;
  return finish({ ...synced, syncToken: nextSyncToken! }, true, observations);
}
