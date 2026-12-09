import { gmailResult } from "./gmail.js";
import type { GoogleImportanceInput } from "./importance-classifier.js";

type Json = Record<string, unknown>;
type Change = "received" | "created" | "updated" | "cancelled";
type Preparation = { status: "ready"; input: GoogleImportanceInput }
  | { status: "skipped" | "deferred"; reason: string; notify: false };
type Args = { service: "gmail" | "calendar"; accountEmail: string; current: Json; previous?: Json;
  observedAt: Date; change: Change };
const deferred = (reason: string): Preparation => ({ status: "deferred", reason, notify: false });
const skipped = (reason: string): Preparation => ({ status: "skipped", reason, notify: false });
const object = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length <= max;
const identifier = (value: unknown): value is string => text(value, 1024) && value.trim().length > 0 &&
  [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);
const date = (value: unknown): value is string => text(value, 10) && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const timestamp = (value: unknown): value is string => typeof value === "string"
  && /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)
  && date(value.slice(0, 10)) && Number.isFinite(Date.parse(value));
const zone = (value: unknown): value is string => {
  if (!text(value, 100) || !value) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
};

function ready(args: Args, content: Json, previous?: Json): Preparation {
  const input: GoogleImportanceInput = { service: args.service, account_email: args.accountEmail,
    observed_at: args.observedAt.toISOString(), change: args.change, content, ...(previous ? { previous } : {}) };
  return Buffer.byteLength(JSON.stringify(input)) > 32_768 ? deferred("google_evidence_too_large") : { status: "ready", input };
}
const defined = (record: Json): Json => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));

/** Validate MIME structure before the existing bounded decoder sees provider input. */
function validMime(part: unknown, count: { nodes: number }, depth = 0): boolean {
  if (!object(part) || ++count.nodes > 100 || depth > 20) return false;
  if (part.mimeType !== undefined && !text(part.mimeType, 200)) return false;
  if (part.filename !== undefined && !text(part.filename, 1000)) return false;
  if (part.headers !== undefined && (!Array.isArray(part.headers) || part.headers.length > 200 ||
    part.headers.some(h => !object(h) || !text(h.name, 200) || !text(h.value, 8192)))) return false;
  if (part.body !== undefined) {
    if (!object(part.body)) return false;
    const { data, size, attachmentId } = part.body;
    if (data !== undefined && (!text(data, 100_000) || !/^[A-Za-z0-9_-]*={0,2}$/.test(data) || data.length % 4 === 1)) return false;
    if (size !== undefined && (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)) return false;
    if (attachmentId !== undefined && !identifier(attachmentId)) return false;
    // An omitted text body with a declared nonzero length is not complete evidence.
    if (!attachmentId && !part.filename && (part.mimeType === "text/plain" || part.mimeType === "text/html") &&
      typeof size === "number" && size > 0 && (data === undefined || Buffer.byteLength(Buffer.from(data as string, "base64url")) !== size)) return false;
  }
  return part.parts === undefined || (Array.isArray(part.parts) && part.parts.every(child => validMime(child, count, depth + 1)));
}

function prepareMail(args: Args): Preparation {
  const message = args.current;
  if (args.change !== "received" || !/^[a-zA-Z0-9_-]{1,256}$/.test(String(message.id ?? "")) ||
    !Array.isArray(message.labelIds) || message.labelIds.length > 200 || !message.labelIds.every(label => text(label, 256)))
    return deferred("gmail_invalid_message");
  const labels = message.labelIds as string[];
  if (labels.some(label => ["SPAM", "TRASH", "DRAFT"].includes(label))) return skipped("gmail_excluded_mailbox");
  if (labels.includes("SENT") && !labels.includes("INBOX")) return skipped("gmail_outgoing_message");
  if (typeof message.internalDate !== "string" || !/^\d{1,16}$/.test(message.internalDate) ||
    !Number.isSafeInteger(Number(message.internalDate)) || !Number.isFinite(new Date(Number(message.internalDate)).getTime()))
    return deferred("gmail_invalid_received_time");
  if (Number(message.internalDate) > args.observedAt.getTime() + 300_000) return deferred("gmail_future_received_time");
  if (!validMime(message.payload, { nodes: 0 })) return deferred("gmail_incomplete_content");
  const normalized = gmailResult(message);
  if (normalized.body_truncated || normalized.metadata_truncated) return deferred("gmail_truncated_content");
  const bodies = normalized.bodies as { mime_type: string; content: string }[];
  const readable = bodies.map(body => body.mime_type === "text/html"
    ? body.content.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "").replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
      .replace(/<br\b[^>]*>|<\/(?:p|div|li)>/gi, "\n").replace(/<[^>]*>/g, " ")
    : body.content).join("\n").trim();
  const attachmentCount = (normalized.attachments as unknown[]).length;
  // Signatures cannot supply the missing attachment's contents. This is only a
  // completeness check: retain every original body byte in the model evidence.
  const accompanying = readable.split(/\n\s*(?:--[ \t]*|(?:best(?: regards)?|kind regards|regards|sincerely|thanks|thank you)[,!]?)\s*\n/i)[0]
    .replace(/\s+/g, " ").trim();
  const attachmentPointer = /^(?:please )?(?:see|read|review|find|check) (?:the )?(?:attached(?: (?:document|file|report|notice|invoice|pdf))?|attachment)(?: for (?:details|more information))?[.! ]*$/i;
  if (!readable || (attachmentCount && (accompanying.length < 40 || attachmentPointer.test(accompanying))))
    return deferred(attachmentCount ? "gmail_attachment_content_required" : "gmail_missing_body");
  const rawHeaders = (message.payload as Json).headers as { name: string; value: string }[] | undefined;
  const headers = rawHeaders ?? [];
  const sender = headers.filter(header => header.name.toLowerCase() === "from");
  if (sender.length !== 1 || !sender[0].value.trim()) return deferred("gmail_ambiguous_sender");
  const signals: Json = {};
  let signalsTruncated = false;
  for (const name of ["list-id", "list-unsubscribe", "precedence", "auto-submitted"]) {
    const matches = headers.filter(header => header.name.toLowerCase() === name);
    if (matches.length) signals[name] = matches.slice(0, 4).map(header => header.value.slice(0, 512));
    signalsTruncated ||= matches.length > 4 || matches.some(header => header.value.length > 512);
  }
  return ready(args, { ...normalized, attachments: (normalized.attachments as Json[]).map(defined),
    received_at: new Date(Number(message.internalDate)).toISOString(),
    delivery_signals: signals, delivery_signals_truncated: signalsTruncated, attachments_unread: attachmentCount > 0,
    sender_identity_verified: false });
}

type EventTime = { date?: string; dateTime?: string; timeZone?: string };
function eventTime(value: unknown): EventTime | undefined {
  if (!object(value) || (value.date === undefined) === (value.dateTime === undefined) ||
    (value.date !== undefined && !date(value.date)) || (value.dateTime !== undefined && !timestamp(value.dateTime)) ||
    (value.timeZone !== undefined && !zone(value.timeZone))) return undefined;
  return { ...(value.date ? { date: value.date as string } : { dateTime: value.dateTime as string }),
    ...(value.timeZone ? { timeZone: value.timeZone as string } : {}) };
}

function calendarEvidence(raw: Json): Json | undefined {
  if (!identifier(raw.id) || !["confirmed", "tentative", "cancelled"].includes(String(raw.status))) return undefined;
  const result: Json = { id: raw.id, status: raw.status };
  for (const key of ["summary", "description", "location", "hangoutLink", "recurringEventId", "eventType", "transparency", "visibility"]) {
    if (raw[key] === undefined) continue;
    if (!text(raw[key], key === "description" ? 12_000 : 2048)) return undefined;
    result[key] = raw[key];
  }
  if (raw.updated !== undefined && !timestamp(raw.updated)) return undefined;
  if (raw.updated !== undefined) result.updated = raw.updated;
  for (const key of ["start", "end", "originalStartTime"]) {
    if (raw[key] === undefined) continue;
    const time = eventTime(raw[key]);
    if (!time) return undefined;
    result[key] = time;
  }
  if (raw.organizer !== undefined) {
    if (!object(raw.organizer) || (raw.organizer.email !== undefined && !text(raw.organizer.email, 320)) ||
      (raw.organizer.self !== undefined && typeof raw.organizer.self !== "boolean")) return undefined;
    result.organizer = defined({ email: raw.organizer.email, self: raw.organizer.self });
  }
  if (raw.attendeesOmitted !== undefined && typeof raw.attendeesOmitted !== "boolean") return undefined;
  if (raw.attendeesOmitted) return undefined;
  if (raw.attendees !== undefined) {
    if (!Array.isArray(raw.attendees) || raw.attendees.length > 200 || raw.attendees.some(attendee =>
      !object(attendee) || !text(attendee.email, 320) ||
      ["self", "optional", "organizer", "resource"].some(key => attendee[key] !== undefined && typeof attendee[key] !== "boolean") ||
      (attendee.responseStatus !== undefined && !["accepted", "declined", "tentative", "needsAction"].includes(String(attendee.responseStatus))))) return undefined;
    if (raw.attendees.filter(attendee => attendee.self === true).length > 1) return undefined;
    result.attendees = raw.attendees.map(attendee => defined({ email: attendee.email, self: attendee.self,
      optional: attendee.optional, responseStatus: attendee.responseStatus }));
  }
  if (raw.recurrence !== undefined) {
    if (!Array.isArray(raw.recurrence) || raw.recurrence.length > 50 || !raw.recurrence.every(value => text(value, 2048))) return undefined;
    result.recurrence = raw.recurrence;
  }
  if (raw.conferenceData !== undefined) {
    if (!object(raw.conferenceData)) return undefined;
    const entries = raw.conferenceData.entryPoints;
    if (entries !== undefined && (!Array.isArray(entries) || entries.length > 20 || entries.some(value => !object(value) ||
      !text(value.uri, 2048) || !text(value.entryPointType, 100)))) return undefined;
    result.conference_entries = (entries as Json[] | undefined)?.map(value => ({ uri: value.uri, type: value.entryPointType })) ?? [];
  }
  return result;
}

function material(event: Json): string {
  const { updated: _updated, attendees, ...rest } = event;
  const participants = (attendees as Json[] | undefined ?? []).map(attendee => ({
    email: String(attendee.email).toLowerCase(), optional: attendee.optional === true,
  })).sort((a, b) => a.email.localeCompare(b.email));
  // RSVP and provider bookkeeping updates should not wake the user. Text changes do.
  return JSON.stringify({ ...rest, attendees: participants });
}

function ended(event: Json, observedAt: Date): boolean | undefined {
  const start = event.start as EventTime | undefined, end = event.end as EventTime | undefined;
  if (!start || !end || Boolean(start.date) !== Boolean(end.date)) return undefined;
  if (start.date && end.date) {
    if (end.date <= start.date) return undefined;
    if (start.timeZone && end.timeZone && start.timeZone !== end.timeZone) return undefined;
    const timeZone = start.timeZone ?? end.timeZone;
    if (!timeZone) return undefined;
    const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(observedAt);
    const localDate = ["year", "month", "day"].map(type => parts.find(part => part.type === type)!.value).join("-");
    return end.date <= localDate;
  }
  if (Date.parse(end.dateTime!) <= Date.parse(start.dateTime!)) return undefined;
  return Date.parse(end.dateTime!) <= observedAt.getTime();
}

function prepareCalendar(args: Args): Preparation {
  if (args.change === "received") return deferred("calendar_invalid_change");
  const current = calendarEvidence(args.current), previous = args.previous && calendarEvidence(args.previous);
  if (!current || (args.previous && !previous)) return deferred("calendar_incomplete_event");
  if (previous && (previous.id !== current.id ||
    (current.recurringEventId !== undefined && previous.recurringEventId !== current.recurringEventId) ||
    (current.originalStartTime !== undefined && JSON.stringify(previous.originalStartTime) !== JSON.stringify(current.originalStartTime))))
    return deferred("calendar_previous_event_mismatch");
  if ((args.change === "updated" || args.change === "cancelled") && !previous) return deferred("calendar_previous_event_required");
  if ((args.change === "cancelled") !== (current.status === "cancelled")) return deferred("calendar_change_status_mismatch");
  // Google deletion tombstones may contain only ID and status; keep the old timing/context.
  const context = current.status === "cancelled" && previous ? { ...previous, ...current } : current;
  const past = ended(context, args.observedAt), wasPast = previous ? ended(previous, args.observedAt) : true;
  if (past === undefined || wasPast === undefined) return deferred("calendar_timing_incomplete");
  if (past && Array.isArray(context.recurrence) && context.recurrence.length)
    return deferred("calendar_recurring_series_requires_instance");
  if (past && wasPast) return skipped("calendar_event_ended");
  // `self` identifies the calendar copy, which may belong to another person on a shared calendar.
  const self = (context.attendees as Json[] | undefined ?? []).find(attendee =>
    String(attendee.email).toLowerCase() === args.accountEmail.toLowerCase());
  if (self?.responseStatus === "declined") return skipped("calendar_invitation_declined");
  if (previous && material(current) === material(previous)) return skipped("calendar_no_material_change");
  if (!text(context.summary, 2048) || !context.summary.trim()) return deferred("calendar_missing_context");
  return ready(args, context, previous);
}

/** Pure normalization only: no reads, writes, model calls, or delivery side effects. */
export function prepareGoogleImportanceInput(args: Args): Preparation {
  if (!(args.observedAt instanceof Date) || !Number.isFinite(args.observedAt.getTime()) ||
    !text(args.accountEmail, 320) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.accountEmail) ||
    !object(args.current) || (args.previous !== undefined && !object(args.previous))) return deferred("google_invalid_assessment_context");
  return args.service === "gmail" ? prepareMail(args) : args.service === "calendar" ? prepareCalendar(args)
    : deferred("google_unsupported_assessment_service");
}
