import { inArray, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { agentInvocationActionTable as action } from "../db/schema.js";
import { settledTurnTiming } from "./invocation-timing.js";
import type { Invocation } from "./invocation-repository.js";

/** What a run that needs review is known to have dispatched. Counts only; no evidence. */
export type InvocationReview = { action_count: number; used_terminal: boolean };
export type ViewedInvocation = Invocation & { review?: InvocationReview };
type Reader = Pick<Database, "select">;

/** Attach review facts to `needs_review` rows; other rows pass through untouched. */
export async function attachInvocationReview(database: Reader, rows: Invocation[]): Promise<ViewedInvocation[]> {
  const ids = rows.filter(row => row.status === "needs_review").map(row => row.id);
  if (!ids.length) return rows;
  const facts = await database.select({ id: action.invocationId, count: sql<number>`count(*)::int`,
    terminal: sql<boolean>`coalesce(bool_or(${action.kind} like 'terminal.%'), false)` })
    .from(action).where(inArray(action.invocationId, ids)).groupBy(action.invocationId);
  const byId = new Map(facts.map(fact => [fact.id, { action_count: fact.count, used_terminal: fact.terminal }]));
  return rows.map(row => row.status === "needs_review"
    ? { ...row, review: byId.get(row.id) ?? { action_count: 0, used_terminal: false } } : row);
}

export function serializeInvocation(row: ViewedInvocation) {
  return { ...(settledTurnTiming(row) ?? {}), invocation_id: row.id, turn_id: row.turnId, input_message_id: row.inputMessageId,
    origin: row.origin, status: row.status, model: row.model, reasoning_effort: row.reasoningEffort,
    reserves_thread: row.reservesThread, attempt: row.attempt, outcome_code: row.outcomeCode,
    latest_start_at: row.latestStartAt, next_attempt_at: row.nextAttemptAt,
    cancel_requested_at: row.cancelRequestedAt, created_at: row.createdAt, updated_at: row.updatedAt,
    ...(row.status === "needs_review" && row.review ? { review: row.review } : {}) };
}
