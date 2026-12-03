import { z } from "zod";
import { CALENDAR_TOOLS } from "./calendar.js";
import { googleConnections, type GoogleConnections } from "./connections.js";
import { GoogleError } from "./config.js";
import { GMAIL_TOOLS } from "./gmail.js";
import { classifyGoogleImportance, type GoogleImportanceResult } from "./importance-classifier.js";
import { prepareGoogleImportanceInput } from "./importance-input.js";

const common = {
  connection_id: z.string().min(1).max(80),
  threshold: z.enum(["normal", "high", "urgent"]).default("high"),
};
const itemId = z.string().min(1).max(1024).refine(value => value !== "." && value !== "..");
export const googleImportanceRequest = z.discriminatedUnion("service", [
  z.object({ ...common, service: z.literal("gmail"), message_id: z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/) }).strict(),
  z.object({ ...common, service: z.literal("calendar"), calendar_id: itemId, event_id: itemId,
    change: z.enum(["created", "updated", "cancelled"]).default("created"),
  }).strict(),
]);
export type GoogleImportanceRequest = z.infer<typeof googleImportanceRequest>;
export type GoogleImportancePreview = {
  preview: true; service: "gmail" | "calendar"; account: { connection_id: string; email: string | null };
  item_id: string; threshold: "normal" | "high" | "urgent";
} & (GoogleImportanceResult | Exclude<ReturnType<typeof prepareGoogleImportanceInput>, { status: "ready" }>);

/** A preview evaluates one owned item. It never creates a transcript or sends a notification. */
export class GoogleImportanceEvaluator {
  private readonly active = new Set<string>();
  constructor(private readonly connections: Pick<GoogleConnections, "readAuthorization" | "call"> = googleConnections,
    private readonly classify = classifyGoogleImportance, private readonly now = () => new Date()) {}

  async evaluate(owner: string, raw: unknown, signal: AbortSignal,
    // Only trusted ingestion code supplies a previous provider snapshot; the HTTP API cannot.
    previous?: Record<string, unknown>): Promise<GoogleImportancePreview> {
    const input = googleImportanceRequest.parse(raw);
    signal.throwIfAborted();
    if (this.active.has(owner)) throw new GoogleError("google_busy", true);
    this.active.add(owner);
    try {
      const account = await this.connections.readAuthorization(owner, input.connection_id, input.service);
      const check = async () => {
        signal.throwIfAborted();
        await this.connections.readAuthorization(owner, input.connection_id, input.service, account.grant_epoch);
        signal.throwIfAborted();
      };
      const tool = input.service === "gmail" ? GMAIL_TOOLS.find(tool => tool.name === "gmail_get_message")!
        : CALENDAR_TOOLS.find(tool => tool.name === "calendar_get_event")!;
      const args = input.service === "gmail" ? { message_id: input.message_id }
        : { calendar_id: input.calendar_id, event_id: input.event_id };
      const request = tool.prepare(args, "importance-preview");
      if (input.service === "calendar") {
        request.query = { ...request.query, fields: `${request.query?.fields},creator,recurrence,attendeesOmitted,hangoutLink,conferenceData,eventType,transparency,visibility` };
      }
      const current = await this.connections.call(owner, input.connection_id, request, signal, check, input.service, { access: "read" });
      await check();
      const expectedId = input.service === "gmail" ? input.message_id : input.event_id;
      if (current.id !== expectedId) throw new GoogleError("google_resource_changed", true);
      const prepared = prepareGoogleImportanceInput({ service: input.service, accountEmail: account.email ?? "",
        current, previous, observedAt: this.now(), change: input.service === "gmail" ? "received" : input.change });
      const result = prepared.status === "ready"
        ? await this.classify(prepared.input, { threshold: input.threshold, signal }) : prepared;
      // A revoke/reconnect while the model is answering invalidates its decision too.
      await check();
      return { preview: true, service: input.service, account: { connection_id: account.connection_id, email: account.email },
        item_id: expectedId, threshold: input.threshold, ...result };
    } finally { this.active.delete(owner); }
  }
}
