import { sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import type { CliAction } from "./terminal-cli-store.js";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type WaitBoundary = { callId: string; tool: string; clientId?: string };
export type CliPermission = {
  permission: "source.request" | "app.request" | "automation.request-activation" | "automation.request-existing-contacts"; client_id: string; call_id: string;
  request: Record<string, unknown>;
};
export type CliHandoff = {
  handoff_id: string; viewer_path: string; client_id: string; call_id: string;
  reason: string; session_id: string; invocation_id: string; wait_kind: "agent";
};

// Bind the live workspace at admission, then lock and compare it again at
// the worker boundary. Never wait for a concurrent takeover while holding
// the invocation lock (browser transitions acquire these in reverse order).
export async function handoffTarget(tx: Tx,
  scope: Pick<CliAction, "threadId" | "machineId" | "createdByUserId" | "budId" | "invocationId">,
  input: { reason: string; boot: string }, lock = false): Promise<CliAction["handoffInput"]> {
  if (!input.reason?.trim() || input.reason.length > 500 || !input.boot || !scope.invocationId) return null;
  const result = await tx.execute<{ session: string; generation: string; control: number; browser: string; epoch: number }>(sql`
    select s.id as session,s.generation,s.control_epoch as control,r.id as browser,r.control_epoch as epoch
    from browser_session s join browser_resource r on r.id=s.browser_id and r.machine_id=s.machine_id
    where s.thread_id=${scope.threadId} and s.machine_id=${scope.machineId} and s.bud_id=${scope.budId}
      and s.created_by_user_id=${scope.createdByUserId} and r.created_by_user_id=${scope.createdByUserId}
      and s.state='ready' and s.boot_id=${input.boot} and s.closed_at is null and s.desired_state='open'
      and s.pending_until is null and r.retired_at is null and r.desired_state='open'
      and r.control_state='agent' and not r.private_content and r.override_id is null
      and not exists (select 1 from browser_handoff h where h.status='pending'
        and (h.session_id=s.id or h.invocation_id=${scope.invocationId}))
      and not exists (select 1 from thread_wait w where w.waiting_thread_id=s.thread_id and w.status='pending')
      ${lock ? sql`for update of r,s skip locked` : sql``}`);
  return result.rows[0] ? { ...result.rows[0], reason: input.reason, boot: input.boot } : null;
}
