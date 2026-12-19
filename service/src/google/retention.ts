import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";

// Counts only. Legacy discovery may mix accounts. Model output, summaries
// and forks may derive from any prior result. Never purge a whole thread
// on the strength of a matching tool name or a string in model output.
export async function googleRetentionInventory(db: Database, owner: string): Promise<Record<string, unknown>> {
  const result = await db.execute(sql`
    with recursive evidence as (
      select m.message_id, m.thread_id, m.metadata->>'call_id' as call_id,
        case when m.metadata->>'tool'='google_call'
          then m.metadata#>>'{account,connection_id}' end as account
      from message m join thread t on t.thread_id=m.thread_id
      where t.created_by_user_id=${owner} and m.created_by_user_id=${owner}
        and m.role='tool' and m.metadata->>'tool' in ('google_search_tools','google_call')
    ), related as (
      select thread_id from evidence
      union
      select t.thread_id from thread t join related r on t.forked_from_thread_id=r.thread_id
      where t.created_by_user_id=${owner}
    )
    select count(*)::int as tool_rows, count(*) filter(where account is null)::int as unattributed_rows,
      count(distinct account)::int as attributed_accounts,
      (select count(*)::int from related) as candidate_threads,
      (select count(*)::int from llm_call_item i where i.created_by_user_id=${owner} and exists (
        select 1 from evidence e where e.thread_id=i.thread_id and
          (e.message_id=i.message_id or e.call_id=i.tool_call_id))) as linked_ledger_items,
      (select count(*)::int from agent_context_checkpoint c join related r using(thread_id)
        where c.created_by_user_id=${owner}) as candidate_checkpoints,
      (select count(*)::int from google_agent_task where created_by_user_id=${owner}
        and proposal is not null) as retained_proposals
    from evidence`);
  return result.rows[0];
}
