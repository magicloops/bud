import { and, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { db, type Database } from "../db/client.js";
import { automationTable as rules, automationRevisionTable as revisions, budTable as buds,
  threadTable as threads, messageTable as messages, messagingDeliveryTable as deliveries } from "../db/schema.js";
import type { NotificationExecution } from "./contracts.js";
import { loadNotificationPreferences, type NotificationPreference } from "./preferences.js";

export type InitiativeContext = {
  conversations: { thread_id: string; title: string | null; role: string; text: string; at: string }[];
  recent_messages: { text: string; status: string; at: string }[];
  scheduled_reminders: { name: string; instruction: string; schedule: unknown }[];
  notification_preferences?: NotificationPreference[];
};

/** Bounded context only. These reads cannot choose a source or enable a rule. */
export type InitiativeContextOptions = { conversations: boolean; historyDays: number; conversationThreadId?: string; excludeAutomationId?: string };
export function notificationContextOptions(execution: NotificationExecution): InitiativeContextOptions {
  const definition = execution.definition;
  return { conversations: definition.event_type === "initiative" ? definition.initiative.conversation_history : Boolean(definition.origin_thread_id),
    historyDays: definition.data_access.history_days,
    excludeAutomationId: execution.automationId,
    ...(definition.event_type === "schedule" && definition.origin_thread_id ? { conversationThreadId: definition.origin_thread_id } : {}) };
}
export function initiativeContextVersion(context: InitiativeContext): string {
  return createHash("sha256").update(JSON.stringify(context)).digest("hex");
}
export async function loadInitiativeContext(owner: string, options: InitiativeContextOptions,
  database: Pick<Database, "select"> = db): Promise<InitiativeContext> {
  const days = Math.max(1, Math.min(30, options.historyDays));
  const [conversationRows, sentRows, scheduleRows, preferences] = await Promise.all([
    options.conversations ? database.select({ thread_id: threads.threadId, title: threads.title,
      role: messages.role, text: sql<string>`left(${messages.content}, 600)`, at: messages.createdAt }).from(messages)
      .innerJoin(threads, and(eq(threads.threadId, messages.threadId), eq(threads.createdByUserId, owner),
        eq(threads.listed, true), isNull(threads.deletedAt)))
      .innerJoin(buds, and(eq(buds.budId, threads.budId), eq(buds.createdByUserId, owner), eq(buds.listed, true), isNull(buds.deletedAt)))
      .where(and(eq(messages.createdByUserId, owner), inArray(messages.role, ["user", "assistant"]),
        options.conversationThreadId ? eq(threads.threadId, options.conversationThreadId) : undefined,
        sql`${messages.createdAt} >= clock_timestamp() - ${days} * interval '1 day'`,
        sql`coalesce(${messages.metadata}->>'origin', 'human') = 'human'`,
        sql`coalesce(${messages.metadata}->>'initiative', 'false') <> 'true'`,
        sql`coalesce(${messages.metadata}->>'model_visible', 'true') <> 'false'`,
        sql`coalesce(${messages.metadata}->>'segment_kind', '') <> 'intermediate'`,
        sql`coalesce(${messages.metadata}->>'assistant_phase', '') <> 'commentary'`,
        sql`${messages.metadata}->>'delivery_kind' is null`,
        sql`not exists (select 1 from agent_invocation source_invocation
          where source_invocation.thread_id = ${messages.threadId}
            and source_invocation.created_by_user_id = ${owner}
            and source_invocation.turn_id = ${messages.metadata}->>'turn_id'
            and source_invocation.origin <> 'human')`))
      .orderBy(desc(messages.createdAt), desc(messages.messageId)).limit(24) : Promise.resolve([]),
    // Include uncertain sends: they may have reached the person and must not
    // be treated as permission to repeat the same notification.
    database.select({ text: sql<string>`left(${deliveries.text}, 800)`, status: deliveries.status, at: deliveries.createdAt })
      .from(deliveries).where(and(eq(deliveries.createdByUserId, owner), eq(deliveries.direction, "outbound"),
        inArray(deliveries.status, ["pending", "sending", "sent", "delivered", "read", "unknown"]),
        sql`${deliveries.createdAt} >= clock_timestamp() - ${days} * interval '1 day'`))
      .orderBy(desc(deliveries.createdAt), desc(deliveries.id)).limit(20),
    database.select({ definition: revisions.definition }).from(rules)
      .innerJoin(revisions, and(eq(revisions.automationId, rules.id), eq(revisions.revision, rules.activeRevision), eq(revisions.createdByUserId, owner)))
      .where(and(eq(rules.createdByUserId, owner), eq(rules.state, "enabled"),
        options.excludeAutomationId ? ne(rules.id, options.excludeAutomationId) : undefined,
        sql`${revisions.definition}->>'event_type' = 'schedule'`))
      .orderBy(desc(rules.updatedAt), desc(rules.id)).limit(15),
    loadNotificationPreferences(owner, database),
  ]);
  return {
    notification_preferences: preferences,
    conversations: conversationRows.map(row => ({ ...row, title: row.title?.slice(0, 120) ?? null, at: row.at.toISOString() })),
    recent_messages: sentRows.map(row => ({ ...row, at: row.at.toISOString() })),
    scheduled_reminders: scheduleRows.map(({ definition }) => {
      const value = definition as Record<string, unknown>;
      return { name: String(value.name ?? "").slice(0, 120), instruction: String(value.instruction ?? "").slice(0, 600), schedule: value.schedule };
    }),
  };
}
