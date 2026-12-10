import { and, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { createHash } from "node:crypto";
import { z } from "zod";
import { db, type Database } from "../db/client.js";
import { agentInvocationTable as invocations, budTable as buds, dataOwnerStateTable as owners,
  messageTable as messages, threadTable as threads, messagingConnectionTable as connections,
  automationTable as rules, automationRevisionTable as revisions } from "../db/schema.js";
import type { Invocation } from "../agent/invocation-repository.js";
import { extractNotificationPreference } from "./preference-judge.js";

type Reader = Pick<Database, "select">;
const sourceSchema = z.object({ thread_id: z.string().uuid(), message_id: z.string().uuid(), invocation_id: z.string(),
  channel: z.enum(["imessage", "bud"]) }).strict();
const entrySchema = z.object({ id: z.string(), text: z.string().trim().min(1).max(300), quote: z.string().min(1).max(500),
  created_at: z.string().datetime(), updated_at: z.string().datetime(), edited: z.boolean(), source: sourceSchema }).strict();
const stateSchema = z.object({ version: z.number().int().nonnegative(), learning_enabled: z.boolean(),
  control_revision: z.number().int().nonnegative().default(0),
  entries: z.array(entrySchema).max(20) }).strict();
export type NotificationPreference = z.infer<typeof entrySchema>;
type PreferenceState = z.infer<typeof stateSchema>;
export type NotificationPreferences = Omit<PreferenceState, "control_revision">;
export function notificationPreferenceVersion(entries: NotificationPreference[]): string {
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}
const empty = (): PreferenceState => ({ version: 0, control_revision: 0, learning_enabled: true, entries: [] });
export const preferenceMutationSchema = z.discriminatedUnion("action", [
  z.object({ expected_version: z.number().int().nonnegative(), action: z.literal("set_learning"), learning_enabled: z.boolean() }).strict(),
  z.object({ expected_version: z.number().int().nonnegative(), action: z.literal("edit"), entry_id: z.string(), text: z.string().trim().min(1).max(300) }).strict(),
  z.object({ expected_version: z.number().int().nonnegative(), action: z.literal("remove"), entry_id: z.string() }).strict(),
  z.object({ expected_version: z.number().int().nonnegative(), action: z.literal("reset") }).strict(),
]);
export class PreferenceError extends Error {
  constructor(readonly code: "preferences_changed" | "preference_not_found") { super(code); }
}
async function state(owner: string, reader: Reader): Promise<PreferenceState> {
  const [row] = await reader.select({ value: owners.notificationPreferences }).from(owners).where(eq(owners.createdByUserId, owner)).limit(1);
  return row ? stateSchema.parse(row.value) : empty();
}

/** A source stays human, visible and owned. No metadata can manufacture its origin. */
async function source(owner: string, invocationId: string, reader: Reader) {
  const [row] = await reader.select({ invocation: invocations, message: messages }).from(invocations)
    .innerJoin(messages, and(eq(messages.messageId, invocations.inputMessageId), eq(messages.threadId, invocations.threadId), eq(messages.createdByUserId, owner)))
    .innerJoin(threads, and(eq(threads.threadId, invocations.threadId), eq(threads.createdByUserId, owner), eq(threads.listed, true), isNull(threads.deletedAt)))
    .innerJoin(buds, and(eq(buds.budId, threads.budId), eq(buds.createdByUserId, owner), eq(buds.listed, true), isNull(buds.deletedAt)))
    .where(and(eq(invocations.id, invocationId), eq(invocations.createdByUserId, owner), eq(invocations.origin, "human"),
      inArray(invocations.status, ["running", "succeeded"]), isNull(invocations.cancelRequestedAt), eq(messages.role, "user"),
      sql`coalesce(${messages.metadata}->>'model_visible', 'true') <> 'false'`)).limit(1);
  return row ?? null;
}

/** Learning needs a currently enabled, approved notification rule, not merely a connected phone. */
async function sourcePermission(owner: string, row: NonNullable<Awaited<ReturnType<typeof source>>>, reader: Reader) {
  const [phone] = await reader.select({ id: connections.id, threadId: connections.threadId }).from(connections)
    .where(and(eq(connections.createdByUserId, owner), eq(connections.status, "connected"),
      eq(connections.threadId, row.invocation.threadId), sql`${connections.verifiedAt} is not null`)).limit(1);
  const phoneInput = row.message.metadata.channel === "imessage";
  // A disconnected/rebound phone source cannot be rescued by another rule's history permission.
  if (phoneInput && (!phone || row.message.metadata.messaging_connection_id !== phone.id)) return null;
  const candidates = await reader.select({ definition: revisions.definition }).from(rules)
    .innerJoin(revisions, and(eq(revisions.automationId, rules.id), eq(revisions.revision, rules.activeRevision), eq(revisions.createdByUserId, owner)))
    .innerJoin(connections, and(eq(connections.id, sql<string>`${revisions.definition}->'notification'->>'connection_id'`),
      eq(connections.createdByUserId, owner), eq(connections.status, "connected"), sql`${connections.verifiedAt} is not null`,
      sql`${connections.threadId}::text = ${revisions.definition}->'notification'->>'thread_id'`))
    .innerJoin(threads, and(eq(threads.threadId, connections.threadId), eq(threads.createdByUserId, owner), isNull(threads.deletedAt)))
    .innerJoin(buds, and(eq(buds.budId, threads.budId), eq(buds.createdByUserId, owner), isNull(buds.deletedAt),
      sql`${buds.budId} = ${revisions.definition}->>'bud_id'`))
    .where(and(eq(rules.createdByUserId, owner), eq(rules.state, "enabled"),
      sql`(${revisions.definition}->>'event_type' in ('initiative','schedule'))`,
      sql`(${revisions.definition}->'notification'->>'channel') = 'imessage'`));
  for (const { definition } of candidates) {
    const notification = definition.notification as Record<string, unknown>;
    if (phone && notification.connection_id === phone.id && notification.thread_id === row.invocation.threadId) return "imessage" as const;
    if (!phoneInput && definition.event_type === "initiative" &&
      (definition.initiative as Record<string, unknown>)?.conversation_history === true) return "bud" as const;
  }
  return null;
}

async function liveEntries(owner: string, saved: NotificationPreferences, reader: Reader, requirePermission: boolean) {
  const entries: NotificationPreference[] = [];
  for (const entry of saved.entries) {
    const row = await source(owner, entry.source.invocation_id, reader);
    if (!row || row.message.messageId !== entry.source.message_id || row.invocation.threadId !== entry.source.thread_id ||
      !row.message.content.includes(entry.quote)) continue;
    if (requirePermission && !await sourcePermission(owner, row, reader)) continue;
    entries.push(entry);
  }
  return entries;
}

/** Used in the decision snapshot; preferences never carry source/recipient/threshold authority. */
export async function loadNotificationPreferences(owner: string, reader: Reader = db): Promise<NotificationPreference[]> {
  return liveEntries(owner, await state(owner, reader), reader, true);
}

export class NotificationPreferencesService {
  constructor(private readonly database: Database = db, private readonly extract = extractNotificationPreference) {}

  async inventory(owner: string): Promise<NotificationPreferences & { limit: 20 }> {
    const saved = await state(owner, this.database);
    return { version: saved.version, learning_enabled: saved.learning_enabled,
      entries: await liveEntries(owner, saved, this.database, false), limit: 20 };
  }

  async mutate(owner: string, input: z.infer<typeof preferenceMutationSchema>): Promise<NotificationPreferences & { limit: 20 }> {
    input = preferenceMutationSchema.parse(input);
    await this.database.transaction(async tx => {
      await tx.insert(owners).values({ createdByUserId: owner }).onConflictDoNothing();
      await tx.select().from(owners).where(eq(owners.createdByUserId, owner)).for("update");
      const saved = await state(owner, tx);
      if (saved.version !== input.expected_version) throw new PreferenceError("preferences_changed");
      if (input.action === "set_learning") saved.learning_enabled = input.learning_enabled;
      else if (input.action === "reset") saved.entries = [];
      else {
        const index = saved.entries.findIndex(entry => entry.id === input.entry_id);
        if (index < 0) throw new PreferenceError("preference_not_found");
        if (input.action === "remove") saved.entries.splice(index, 1);
        else {
          const visible = await liveEntries(owner, { ...saved, entries: [saved.entries[index]] }, tx, false);
          if (!visible.length) throw new PreferenceError("preference_not_found");
          saved.entries[index] = { ...saved.entries[index], text: input.text, edited: true, updated_at: new Date().toISOString() };
        }
      }
      await tx.update(owners).set({ notificationPreferences: { ...saved, version: saved.version + 1,
        control_revision: saved.control_revision + 1 } }).where(eq(owners.createdByUserId, owner));
    });
    return this.inventory(owner);
  }

  /** Awaited after the human's reply is committed, before the original lease completes. */
  async learn(invocation: Invocation, signal: AbortSignal): Promise<void> {
    if (invocation.origin !== "human" || signal.aborted) return;
    const owner = invocation.createdByUserId, saved = await state(owner, this.database);
    if (!saved.learning_enabled) return;
    const row = await source(owner, invocation.id, this.database);
    if (!row || row.message.metadata.notification_preference_receipt || row.message.content.length > 4000 ||
      row.invocation.status !== "running" || row.invocation.fence !== invocation.fence ||
      row.invocation.workerId !== invocation.workerId || !row.invocation.leaseExpiresAt || row.invocation.leaseExpiresAt <= new Date() ||
      !await sourcePermission(owner, row, this.database)) return;
    const [previous] = await this.database.select({ text: messages.content }).from(messages).where(and(
      eq(messages.createdByUserId, owner), eq(messages.threadId, invocation.threadId), eq(messages.role, "assistant"),
      sql`${messages.metadata}->>'initiative' = 'true'`, lt(messages.createdAt, row.message.createdAt),
      sql`coalesce(${messages.metadata}->>'model_visible', 'true') <> 'false'`,
      sql`${messages.createdAt} >= ${row.message.createdAt.toISOString()}::timestamptz - interval '7 days'`))
      .orderBy(desc(messages.createdAt), desc(messages.messageId)).limit(1);
    const candidate = await this.extract({ text: row.message.content, previousNotification: previous?.text.slice(0, 1200) ?? null },
      { owner, threadId: invocation.threadId, model: invocation.model, signal });
    if (signal.aborted) return;
    await this.database.transaction(async tx => {
      await tx.insert(owners).values({ createdByUserId: owner }).onConflictDoNothing();
      await tx.select().from(owners).where(eq(owners.createdByUserId, owner)).for("update");
      const current = await state(owner, tx);
      const fresh = await source(owner, invocation.id, tx);
      if (!fresh || fresh.message.metadata.notification_preference_receipt) return;
      const [lease] = await tx.select({ id: invocations.id }).from(invocations).where(and(eq(invocations.id, invocation.id),
        eq(invocations.createdByUserId, owner), eq(invocations.status, "running"), eq(invocations.fence, invocation.fence),
        eq(invocations.workerId, invocation.workerId ?? ""), isNull(invocations.cancelRequestedAt),
        sql`${invocations.leaseExpiresAt} > clock_timestamp()`)).for("update").limit(1);
      const [clock] = lease ? await tx.select({ valid: sql<boolean>`${invocations.leaseExpiresAt} > clock_timestamp()` })
        .from(invocations).where(eq(invocations.id, invocation.id)).limit(1) : [];
      if (!clock?.valid || signal.aborted) return;
      const permission = await sourcePermission(owner, fresh, tx);
      const valid = current.learning_enabled && current.control_revision === saved.control_revision && permission && candidate &&
        fresh.message.content === row.message.content && fresh.message.content.includes(candidate.quote);
      if (valid) {
        const now = fresh.message.createdAt.toISOString();
        const entry = entrySchema.parse({ id: `pref_${ulid()}`, text: candidate.text, quote: candidate.quote,
          created_at: now, updated_at: now, edited: false,
          source: { thread_id: invocation.threadId, message_id: fresh.message.messageId, invocation_id: invocation.id, channel: permission } });
        const duplicate = current.entries.find(value => value.text.toLocaleLowerCase() === entry.text.toLocaleLowerCase());
        const entries = duplicate && duplicate.updated_at > entry.updated_at ? current.entries
          : [...current.entries.filter(value => value.id !== duplicate?.id), entry];
        entries.sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.id.localeCompare(b.id));
        await tx.update(owners).set({ notificationPreferences: { ...current, version: current.version + 1,
          entries: entries.slice(-20) } }).where(eq(owners.createdByUserId, owner));
      }
      // The receipt survives forget/reset: replay of this same human input must not relearn it.
      await tx.update(messages).set({ metadata: { ...fresh.message.metadata,
        notification_preference_receipt: { version: saved.version, outcome: valid ? "learned" : "ignored" } } })
        .where(and(eq(messages.messageId, fresh.message.messageId), eq(messages.createdByUserId, owner)));
    });
  }
}
export const notificationPreferencesService = new NotificationPreferencesService();
