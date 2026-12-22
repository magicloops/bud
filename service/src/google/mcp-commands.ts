import { z } from "zod";
import { GOOGLE_SERVICES, type GoogleService } from "./config.js";

const id = z.string().trim().min(1).max(512).regex(/^[^\s\p{Cc}\p{Cf}]+$/u);
const account = { account: id.optional() };
const page = { ...account, limit: z.number().int().min(1).max(25).default(10) };
const when = z.string().datetime({ offset: true });
function command<T extends string, A extends z.ZodTypeAny>(operation: T, args: A) {
  return z.object({ operation: z.literal(operation), args }).strict();
}
export const googleCommand = z.discriminatedUnion("operation", [
  command("google.accounts", z.object({ service: z.enum(GOOGLE_SERVICES) }).strict()),
  command("google.resume", z.object({ request_id: z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/) }).strict()),
  command("google.calendars", z.object(page).strict()),
  command("google.events", z.object({ ...page, calendar_id: id, start: when, end: when,
    query: z.string().min(1).max(300).optional() }).strict().refine(v => Date.parse(v.start) < Date.parse(v.end))),
  command("google.event", z.object({ ...account, calendar_id: id, event_id: id }).strict()),
  command("google.threads", z.object({ ...page, query: z.string().trim().min(1).max(1000) }).strict()),
  command("google.thread", z.object({ ...account, thread_id: id }).strict()),
  command("google.message", z.object({ ...account, message_id: id }).strict()),
  command("google.drafts", z.object(page).strict()),
  command("google.draft", z.object({ ...account, draft_id: id }).strict()),
  command("google.labels", z.object(account).strict()),
  command("google.file", z.object({ ...account, file_id: id }).strict()),
  command("google.create-draft", z.object({ ...account, to: z.array(z.string().email().max(254)).min(1).max(50),
    subject: z.string().max(500).regex(/^[^\r\n\0]*$/), body: z.string().min(1).max(24000).regex(/^[^\0]*$/) }).strict()),
  command("google.star", z.object({ ...account, message_id: id, starred: z.boolean() }).strict()),
]);
export type GoogleCommand = z.infer<typeof googleCommand>;
export type Proposal = Exclude<GoogleCommand, { operation: "google.accounts" | "google.resume" }>;

function call(service: GoogleService, name: string, args: Record<string, unknown>, write = false) {
  return { service, name, args, write };
}
// Page tokens are service-only, from the previous response for the reviewed query.
export function prepare(cmd: Proposal, pageToken?: string): ReturnType<typeof call> {
  const plain = { messageFormat: "PLAIN_TEXT" };
  switch (cmd.operation) {
    case "google.calendars": return call("calendar", "list_calendars", { pageSize: cmd.args.limit, pageToken });
    case "google.events": return call("calendar", "list_events", { calendarId: cmd.args.calendar_id,
      pageSize: cmd.args.limit, pageToken, startTime: cmd.args.start, endTime: cmd.args.end,
      orderBy: "startTime", fullText: cmd.args.query });
    case "google.event": return call("calendar", "get_event", { calendarId: cmd.args.calendar_id, eventId: cmd.args.event_id });
    case "google.threads": return call("gmail", "search_threads", { pageSize: cmd.args.limit, pageToken,
      query: cmd.args.query, view: "THREAD_VIEW_SUMMARY" });
    case "google.thread": return call("gmail", "get_thread", { threadId: cmd.args.thread_id, ...plain });
    case "google.message": return call("gmail", "get_message", { messageId: cmd.args.message_id, ...plain });
    case "google.drafts": return call("gmail", "list_drafts", { pageSize: cmd.args.limit, pageToken, view: "DRAFT_VIEW_METADATA_ONLY" });
    case "google.draft": return call("gmail", "get_draft", { draftId: cmd.args.draft_id, ...plain });
    case "google.labels": return call("gmail", "list_labels", {});
    case "google.file": return call("drive", "get_file_metadata", { fileId: cmd.args.file_id, excludeContentSnippets: true });
    case "google.create-draft": return call("gmail", "create_draft", { to: cmd.args.to, subject: cmd.args.subject,
      body: cmd.args.body, includeSignature: false }, true);
    case "google.star": return call("gmail", "update_message_labels", { messageId: cmd.args.message_id,
      [cmd.args.starred ? "addLabelIds" : "removeLabelIds"]: ["STARRED"] }, true);
  }
}
export type Prepared = ReturnType<typeof prepare>;
export const starCheck = (messageId: string): Prepared => call("gmail", "get_message", { messageId, messageFormat: "METADATA_ONLY" });

const opt = z.string().optional();
const labels = z.array(z.string()).optional();
const time = z.object({ date: opt, dateTime: opt, timeZone: opt });
const event = z.object({ id, summary: opt, status: opt, location: opt, start: time.optional(), end: time.optional(),
  recurringEventId: opt, originalStartTime: time.optional(), recurrence: labels, description: opt, htmlLink: opt });
const message = z.object({ id, subject: opt, snippet: opt, sender: opt, date: opt, threadId: opt, labelIds: labels,
  toRecipients: labels, ccRecipients: labels, bccRecipients: labels, plaintextBody: opt,
  attachments: z.array(z.object({ filename: opt, mimeType: opt, size: z.number().optional() })).optional(),
  attachmentIds: labels });
const thread = z.object({ id, messageCount: z.number().int().optional(), messages: z.array(message).optional() });
const output = {
  "google.calendars": z.object({ calendars: z.array(z.object({ id, summary: opt, timeZone: opt })) }),
  "google.events": z.object({ timeZone: opt, events: z.array(event) }),
  "google.event": event,
  "google.threads": z.object({ threads: z.array(thread) }),
  "google.thread": thread,
  "google.message": message,
  "google.drafts": z.object({ drafts: z.array(message.omit({ plaintextBody: true, snippet: true })) }),
  "google.draft": message,
  "google.labels": z.object({ labels: z.array(z.object({ labelId: id, name: z.string() })) }),
  "google.file": z.object({ id, title: opt, parentId: opt, mimeType: opt, etag: opt, viewUrl: opt }),
  "google.create-draft": z.object({ id }),
  "google.star": z.object({ messageId: id, labelIds: labels }),
};
export function project(command: Proposal, raw: Record<string, unknown>): {
  data: Record<string, unknown>; truncated: boolean; page?: string;
} {
  const data: Record<string, unknown> = output[command.operation].parse(raw);
  const expected = command.operation === "google.file" ? command.args.file_id :
    command.operation === "google.message" ? command.args.message_id :
    command.operation === "google.thread" ? command.args.thread_id :
    command.operation === "google.draft" ? command.args.draft_id :
    command.operation === "google.event" ? command.args.event_id : undefined;
  if (expected && data.id !== expected) throw new Error("google_wrong_target");
  const page = "limit" in command.args && raw.nextPageToken !== undefined && raw.nextPageToken !== ""
    ? z.string().min(1).max(4096).parse(raw.nextPageToken) : undefined;
  let truncated = !!raw.omittedContent;
  if (Array.isArray(data.messages)) {
    if (Number(data.messageCount) > data.messages.length) truncated = true;
    if (data.messages.length > 10) { data.messages = data.messages.slice(-10); truncated = true; }
    while (Array.isArray(data.messages) && data.messages.length > 1 && Buffer.byteLength(JSON.stringify(data)) > 28000) {
      data.messages.shift(); truncated = true;
    }
  }
  // Preserve valid JSON even for one very large body or list.
  if (Buffer.byteLength(JSON.stringify(data)) > 28000) {
    truncated = true;
    const preview = Array.from(JSON.stringify(data)).slice(0, 3000).join("");
    return { data: { preview }, truncated, page };
  }
  return { data, truncated, page };
}
