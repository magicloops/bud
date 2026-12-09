import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { db, type Database } from "../db/client.js";
import { agentInvocationTable as invocations, budTable as buds, messageTable as messages, threadTable as threads } from "../db/schema.js";
import type { InitiativePage, InitiativeSourceLease } from "./contracts.js";

/** A completed human turn is a new opportunity; historical chats are context, not a backlog. */
export async function collectConversationSourcePage(source: InitiativeSourceLease, signal: AbortSignal,
  database: Database = db): Promise<InitiativePage> {
  signal.throwIfAborted();
  if (source.kind !== "conversation") throw new Error("initiative_source_kind_mismatch");
  const after = source.cursor?.after;
  const baseline = typeof after !== "string" || !Number.isFinite(Date.parse(after));
  if (baseline) {
    const clock = await database.execute<{ at: string }>(sql`select clock_timestamp()::text as at`);
    signal.throwIfAborted();
    return { cursor: { after: clock.rows[0].at }, grantEpoch: null, ready: true, observations: [] };
  }
  const owner = source.createdByUserId;
  const rows = await database.select({
    id: invocations.id, at: sql<string>`${invocations.updatedAt}::text`, threadId: threads.threadId,
    title: sql<string | null>`left(${threads.title}, 120)`,
    request: sql<string>`left(${messages.content}, 4000)`, requestTruncated: sql<boolean>`length(${messages.content}) > 4000`,
    reply: sql<string | null>`(select left(reply.content, 4000) from message reply
      where reply.thread_id = ${threads.threadId} and reply.created_by_user_id = ${owner}
        and reply.role = 'assistant' and reply.metadata->>'turn_id' = ${invocations.turnId}
        and coalesce(reply.metadata->>'segment_kind', 'final') = 'final'
        and coalesce(reply.metadata->>'model_visible', 'true') <> 'false'
        and reply.metadata->>'delivery_kind' is null
      order by reply.created_at desc, reply.message_id desc limit 1)`,
  }).from(invocations)
    .innerJoin(messages, and(eq(messages.messageId, invocations.inputMessageId), eq(messages.threadId, invocations.threadId), eq(messages.createdByUserId, owner)))
    .innerJoin(threads, and(eq(threads.threadId, invocations.threadId), eq(threads.createdByUserId, owner), eq(threads.listed, true), isNull(threads.deletedAt)))
    .innerJoin(buds, and(eq(buds.budId, threads.budId), eq(buds.createdByUserId, owner), eq(buds.listed, true), isNull(buds.deletedAt)))
    .where(and(eq(invocations.createdByUserId, owner), eq(invocations.origin, "human"), eq(invocations.status, "succeeded"),
      isNull(invocations.cancelRequestedAt), eq(messages.role, "user"),
      sql`coalesce(${messages.metadata}->>'model_visible', 'true') <> 'false'`,
      sql`${invocations.updatedAt} >= ${after}::timestamptz`,
      sql`not exists (select 1 from initiative_item receipt where receipt.source_id = ${source.id}
        and receipt.created_by_user_id = ${owner} and receipt.generation = ${source.generation}
        and receipt.item_id = ${invocations.id} and receipt.item_revision = 'completed')`))
    .orderBy(asc(invocations.updatedAt), asc(invocations.id)).limit(50);
  signal.throwIfAborted();
  // A moving timestamp cursor could skip a transaction that commits late.
  // The fixed activation boundary plus atomically persisted receipts handles it.
  return { cursor: source.cursor!, grantEpoch: null, ready: rows.length < 50,
    observations: rows.map(row => ({ itemId: row.id, revision: "completed", change: "created", baseline: false,
      observedAt: new Date(row.at), resource: { thread_id: row.threadId, title: row.title,
        request: row.request, request_truncated: row.requestTruncated, reply_excerpt: row.reply,
        reply_is_excerpt: true, completed_at: new Date(row.at).toISOString() } })) };
}
