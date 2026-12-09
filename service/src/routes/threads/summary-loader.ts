import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db } from "../../db/client.js";
import { budTable, terminalSessionTable, threadReadStateTable, threadTable } from "../../db/schema.js";
import { hasUnseenAttention } from "../../notifications/index.js";
import { serializeThreadModelSelection } from "./shared.js";
import type { ThreadListCursor } from "./list-cursor.js";
import type { BudId } from "../../db/schema.js";

export type ThreadTerminalSummary = {
  session_id: string;
  handle: string | null;
  label: string | null;
  state: string;
  is_default: boolean;
  /** The machine the terminal runs on. */
  machine_id: string;
};

/** Caller resolves the viewer; every projection repeats owner scope in SQL. */
export async function loadThreadSummaries(owner: string, options: { budId?: BudId; threadId?: string; limit?: number; cursor?: ThreadListCursor | null;
  /** Lists show listed threads only. A read of one thread by id, or of what a thread started, does not filter. */
  listedOnly?: boolean;
  /** Threads this thread's agent started, listed or not. */
  startedByThreadId?: string } = {}) {
    const threads = await db
      .select({
        threadId: threadTable.threadId,
        budId: threadTable.budId,
        title: threadTable.title,
        createdAt: threadTable.createdAt,
        lastActivityAt: threadTable.lastActivityAt,
        lastConversationAt: threadTable.lastConversationAt,
        lastMessagePreview: threadTable.lastMessagePreview,
        messageCount: threadTable.messageCount,
        pinned: threadTable.pinned,
        archived: threadTable.archived,
        forkedFromThreadId: threadTable.forkedFromThreadId,
        createdByThreadId: threadTable.createdByThreadId,
        listed: threadTable.listed,
        budListed: budTable.listed,
        modelId: threadTable.modelId,
        reasoningEffort: threadTable.reasoningEffort,
        lastAttentionMessageId: threadTable.lastAttentionMessageId,
        lastAttentionMessageCreatedAt: threadTable.lastAttentionMessageCreatedAt,
        lastAttentionKind: threadTable.lastAttentionKind,
        lastSeenMessageId: threadReadStateTable.lastSeenMessageId,
        lastSeenMessageCreatedAt: threadReadStateTable.lastSeenMessageCreatedAt,
        // Live terminals, oldest first. A subquery, not a join: a thread
        // with several terminals must still be one row.
        terminals: sql<ThreadTerminalSummary[]>`coalesce((
          select json_agg(json_build_object(
            'session_id', ${terminalSessionTable.sessionId}, 'handle', ${terminalSessionTable.handle},
            'label', ${terminalSessionTable.label}, 'state', ${terminalSessionTable.state},
            'is_default', ${terminalSessionTable.isDefault}, 'machine_id', ${terminalSessionTable.machineId})
            order by ${terminalSessionTable.createdAt}, ${terminalSessionTable.sessionId})
          from ${terminalSessionTable}
          where ${terminalSessionTable.threadId} = ${threadTable.threadId}
            and ${terminalSessionTable.createdByUserId} = ${owner}
            and ${terminalSessionTable.closedAt} is null), '[]'::json)`,
      })
      .from(threadTable)
      .innerJoin(budTable, and(eq(budTable.budId, threadTable.budId), eq(budTable.createdByUserId, owner)))
      .leftJoin(
        threadReadStateTable,
        and(
          eq(threadReadStateTable.threadId, threadTable.threadId),
          eq(threadReadStateTable.userId, owner),
        ),
      )
      .where(
        and(
          eq(threadTable.createdByUserId, owner),
          isNull(threadTable.deletedAt),
          options.threadId ? eq(threadTable.threadId, options.threadId) : undefined,
          // In SQL, never in memory: an unlisted thread, or one on an unlisted Bud, is not in a list.
          options.listedOnly ? and(eq(threadTable.listed, true), eq(budTable.listed, true)) : undefined,
          options.startedByThreadId ? eq(threadTable.createdByThreadId, options.startedByThreadId) : undefined,
          options.budId ? eq(threadTable.budId, options.budId) : undefined,
          options.cursor ? sql`(date_trunc('milliseconds', ${threadTable.lastConversationAt}),
            date_trunc('milliseconds', ${threadTable.createdAt}), ${threadTable.threadId})
            < (${options.cursor.at}::timestamptz, ${options.cursor.created}::timestamptz, ${options.cursor.id}::uuid)` : undefined,
        ),
      )
      // JSON Date serialization has millisecond precision; use the same ties as clients.
      .orderBy(
        desc(sql`date_trunc('milliseconds', ${threadTable.lastConversationAt})`),
        desc(sql`date_trunc('milliseconds', ${threadTable.createdAt})`),
        desc(threadTable.threadId),
      ).limit(options.threadId ? 1 : options.limit ?? 51);

    return threads.map((row) => ({
      thread_id: row.threadId,
      bud_id: row.budId,
      title: row.title,
      created_at: row.createdAt,
      last_activity_at: row.lastActivityAt,
      last_conversation_at: row.lastConversationAt,
      last_message_preview: row.lastMessagePreview,
      message_count: row.messageCount,
      pinned: row.pinned,
      archived: row.archived,
      forked_from_thread_id: row.forkedFromThreadId ?? null,
      created_by_thread_id: row.createdByThreadId ?? null,
      listed: row.listed ?? true,
      // Whether it shows in lists: both the thread and its Bud are listed.
      in_list: (row.listed ?? true) && (row.budListed ?? true),
      ...serializeThreadModelSelection(row),
      has_unseen_attention: hasUnseenAttention({
        lastAttentionMessageId: row.lastAttentionMessageId,
        lastAttentionMessageCreatedAt: row.lastAttentionMessageCreatedAt,
        lastSeenMessageId: row.lastSeenMessageId,
        lastSeenMessageCreatedAt: row.lastSeenMessageCreatedAt,
      }),
      last_attention_kind: row.lastAttentionKind,
      terminals: row.terminals,
    }));
}

/** What an agent-started thread is doing, in words a person reads. */
export type StartedThreadState = "queued" | "working" | "waiting_for_you" | "waiting_on_thread" | "needs_review"
  | "finished" | "failed" | "stopped" | "idle";

/**
 * The state of each thread from its latest invocation, and how many threads it
 * has started itself. `waiting_for_you` is a parked turn that needs the owner
 * (a question, an approval, a browser hand-off). A thread with no turn in
 * progress that has a pending `thread_wait` is `waiting_on_thread`: its
 * results are still to be delivered.
 */
export async function loadStartedThreadStates(owner: string, threadIds: string[]):
  Promise<Map<string, { state: StartedThreadState; started_count: number }>> {
  const states = new Map<string, { state: StartedThreadState; started_count: number }>();
  if (!threadIds.length) return states;
  const ids = sql.join(threadIds.map(id => sql`${id}::uuid`), sql`, `);
  const rows = (await db.execute<{ thread_id: string; status: string | null; on_thread: boolean; started_count: number }>(sql`
    select t.thread_id, latest.status,
      exists (select 1 from thread_wait w where w.waiting_thread_id = t.thread_id
        and w.created_by_user_id = ${owner} and w.status = 'pending') as on_thread,
      (select count(*)::integer from thread c where c.created_by_thread_id = t.thread_id
        and c.created_by_user_id = ${owner} and c.deleted_at is null) as started_count
    from thread t left join lateral (
      select i.status
      from agent_invocation i where i.thread_id = t.thread_id and i.created_by_user_id = ${owner}
      order by (i.status in ('succeeded','failed','canceled','expired')) asc, i.created_at desc, i.id desc limit 1
    ) latest on true
    where t.created_by_user_id = ${owner} and t.thread_id in (${ids})`)).rows;
  for (const row of rows) {
    const settled = row.status === null || ["succeeded", "failed", "canceled", "expired"].includes(row.status);
    const state: StartedThreadState = settled && row.on_thread ? "waiting_on_thread"
      : row.status === null ? "idle"
      : row.status === "waiting_for_user" ? "waiting_for_you"
      : row.status === "running" || row.status === "leased" ? "working"
      : row.status === "succeeded" ? "finished"
      : row.status === "failed" || row.status === "expired" ? "failed"
      : row.status === "canceled" ? "stopped"
      : row.status === "needs_review" ? "needs_review" : "queued";
    states.set(row.thread_id, { state, started_count: row.started_count });
  }
  return states;
}
