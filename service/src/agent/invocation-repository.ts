import { lockDataOwner } from "../personal-data/grants.js";
import { DataRequestError } from "../personal-data/contracts.js";
import { getDefaultMachineForThread } from "../machines/grants.js";
import { claimCliWait, claimPermission, settlePermission } from "./terminal-cli-store.js";
import type { CliHandoff, CliPermission, WaitBoundary } from "./cli-wait.js";
import { attachInvocationReview } from "./invocation-view.js";
import { beginWorkTiming, settleWorkTiming, invalidateWorkTiming, settledTurnTiming, recordSettledTiming, recordInvocationChange, invocationTimingTransaction } from "./invocation-timing.js";
import { browserHandoffTable as browserHandoff, browserSessionTable as browserSession, browserResourceTable as browserResource } from "../db/schema.js";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import { generateMessageClientId } from "../db/message-client-id.js";
import { terminalCliActionTable as cli, agentInvocationTable as inv, agentInvocationActionTable as action, agentQuestionRequestTable as question, llmCallTable, llmCallItemTable, threadTable, budTable, messageTable } from "../db/schema.js";
import { canonicalBlockFromLedgerItem } from "../llm/provider-ledger.js";
import { parseStoredAskUserQuestionsRequest, validateAskUserQuestionsResponse, buildAskUserQuestionsToolResult } from "./user-question-contracts.js";
import { buildExecutedUserQuestionTool } from "./user-question-repository.js";
import { deferredToolResult } from "./continuation-results.js";
import { modelContextMessageCreatedAt, modelContextMessageVisible } from "./model-context-order.js";
import { automationStartEvidence } from "../personal-data/automation-contact-context.js";
import { checkAutomationPolicy } from "../personal-data/automation-policy.js";
import { dataOwnerStateTable, automationDeliveryTable, automationBootstrapGroupTable,
  dataAccessRequestTable as dataRequest, dataSourceRequestTable as sourceRequest, dataAppKeyTable as appKey, automationProposalTable as automationProposal, automationBootstrapProposalTable as bootstrapProposal } from "../db/schema.js";
import { AppKeys, APP_KEY_REQUEST_TOOL, serializeAppDataRequest, serializeAppKey } from "../personal-data/app-keys.js";
import { SourceRequests, SOURCE_REQUEST_TOOL, serializeSourceRequest, sourceRequestToolResult } from "../personal-data/source-requests.js";

import { AutomationProposals, AUTOMATION_PROPOSAL_TOOL, serializeAutomationProposal } from "../personal-data/automation-proposals.js";

import { AutomationBootstrapProposals, BOOTSTRAP_PROPOSAL_TOOL, serializeBootstrapProposal } from "../personal-data/automation-bootstrap-proposals.js";

import { FINISHED_INVOCATION_STATUSES, cancelThreadWaitsOf, deliverThreadWaits } from "./thread-waits.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/** Who sent an `agent`-origin input: another thread's agent, named so the row can be attributed. */
export type InvocationSource = { threadId: string; invocationId: string; budId: string; budName: string };
export type InvocationAdmission = {
  owner: string; threadId: string; origin: "human" | "automation" | "agent";
  /** Required for `agent` origin, absent otherwise. */
  source?: InvocationSource;
  idempotencyKey: string; clientId?: string; text: string;
  model: string; reasoningEffort: string; latestStartAt?: Date;
  metadata?: Record<string, unknown>; persistModelSelection?: boolean;
};
export type Invocation = typeof inv.$inferSelect;
export type InvocationLease = Pick<Invocation, "id" | "fence" | "workerId" | "createdByUserId">;
export class InvocationError extends Error {
  constructor(readonly code: string) { super(code); }
}

// No worker is enabled here. The legacy runner must be drained before callers
// switch to this repository and its dispatch fence at every execution boundary.
export class InvocationRepository {
  constructor(private readonly database: Database = db, private readonly automationConcurrencyPerBud = 1) {
    if (!Number.isInteger(automationConcurrencyPerBud) || automationConcurrencyPerBud < 1 || automationConcurrencyPerBud > 32) {
      throw new InvocationError("invalid_automation_concurrency");
    }
  }

  async timingsForTurns(owner: string, threadId: string, turnIds: string[]) {
    if (!turnIds.length) return [];
    const rows = await this.database.select({ turnId: inv.turnId, threadId: inv.threadId, status: inv.status,
      workDurationMs: inv.workDurationMs, workStartedAt: inv.workStartedAt }).from(inv).where(and(eq(inv.createdByUserId, owner),
      eq(inv.threadId, threadId), inArray(inv.turnId, [...new Set(turnIds)])));
    return rows.flatMap(row => { const timing = settledTurnTiming(row); return timing ? [timing] : []; });
  }

  async invalidateInterruptedTiming() {
    // Preserve healthy leases during overlapping service startup.
    await this.database.update(inv).set(invalidateWorkTiming()).where(sql`${inv.workStartedAt} is not null
      and (${inv.status} <> 'running' or ${inv.leaseExpiresAt} is null or ${inv.leaseExpiresAt} <= clock_timestamp())`);
  }

  async findByTurn(owner: string, threadId: string, turnId: string) {
    const [row] = await this.database.select().from(inv).where(and(eq(inv.createdByUserId, owner),
      eq(inv.threadId, threadId), eq(inv.turnId, turnId))).limit(1);
    return row ?? null;
  }

  async findByInput(owner: string, threadId: string, messageId: string) {
    const [row] = await this.database.select().from(inv).where(and(eq(inv.createdByUserId, owner),
      eq(inv.threadId, threadId), eq(inv.inputMessageId, messageId))).limit(1);
    return row ?? null;
  }

  async findForThread(owner: string, threadId: string, invocationId: string) {
    const [row] = await this.database.select().from(inv).where(and(eq(inv.createdByUserId,owner),
      eq(inv.threadId,threadId),eq(inv.id,invocationId))).limit(1);
    return row ?? null;
  }

  /** The invocation occupying the thread, including one running on another worker. */
  async reservedContext(owner: string, threadId: string) {
    const [row] = await this.database.select({ origin: inv.origin, model: inv.model, reasoningEffort: inv.reasoningEffort })
      .from(inv).where(and(eq(inv.createdByUserId, owner), eq(inv.threadId, threadId), eq(inv.reservesThread, true))).limit(1);
    return row;
  }

  async listForThread(owner: string, threadId: string) {
    return attachInvocationReview(this.database, await this.database.select().from(inv).where(and(eq(inv.createdByUserId, owner), eq(inv.threadId, threadId)))
      .orderBy(desc(inv.reservesThread), desc(inv.createdAt), desc(inv.id)).limit(50));
  }

  async pendingQuestionsForThread(owner: string, threadId: string) {
    return this.database.select({ request_id: question.questionRequestId, turn_id: question.turnId,
      client_id: question.clientId, call_id: question.callId, request: question.request, created_at: question.createdAt })
      .from(question).innerJoin(inv, and(eq(inv.turnId, question.turnId), eq(inv.threadId, question.threadId),
        eq(inv.createdByUserId, question.createdByUserId)))
      .where(and(eq(question.createdByUserId, owner), eq(question.threadId, threadId), eq(question.status, "pending"),
        eq(inv.reservesThread, true))).orderBy(asc(question.createdAt)).limit(20);
  }

  async pendingBrowserWaitsForThread(owner: string, threadId: string) {
    const rows = await this.database.select({handoff:browserHandoff,turnId:inv.turnId,tool:action.kind})
      .from(browserHandoff).innerJoin(inv,and(eq(inv.id,browserHandoff.invocationId),
        eq(inv.createdByUserId,browserHandoff.createdByUserId)))
      .innerJoin(action,and(eq(action.invocationId,inv.id),eq(action.callId,browserHandoff.callId),
        eq(action.status,"waiting_for_user"),sql`${action.evidence}->>'browser_handoff_id'=${browserHandoff.id}`))
      .where(and(eq(browserHandoff.threadId,threadId),eq(browserHandoff.createdByUserId,owner),
        eq(browserHandoff.status,"pending"),eq(inv.status,"waiting_for_user"),isNull(inv.cancelRequestedAt)))
      .orderBy(asc(browserHandoff.createdAt),asc(browserHandoff.id)).limit(50);
    return rows.filter(row=>row.handoff.clientId && row.handoff.callId).map(row=>({
      turn_id:row.turnId,invocation_id:row.handoff.invocationId,
      pending_tool:{client_id:row.handoff.clientId,call_id:row.handoff.callId,
      name:row.handoff.kind === "agent" || row.tool === "browser_user_handoff" ? "browser_request_handoff" : row.tool,started_at:row.handoff.createdAt.toISOString(),
      args:{reason:row.handoff.reason,handoff_id:row.handoff.id,wait_kind:row.handoff.kind,invocation_id:row.handoff.invocationId,
        session_id:row.handoff.sessionId,viewer_path:`/browser/${row.handoff.sessionId}`}}}));
  }

  async pendingBrowserHandoffForThread(owner: string, threadId: string) {
    return (await this.pendingBrowserWaitsForThread(owner,threadId))[0] ?? null;
  }

  async pendingDataRequestsForThread(owner: string, threadId: string) {
    const rows = await this.database.select({ request: dataRequest, turnId: inv.turnId, evidence: action.evidence })
      .from(dataRequest).innerJoin(inv, and(eq(inv.id, dataRequest.invocationId),
        eq(inv.threadId, dataRequest.threadId), eq(inv.createdByUserId, dataRequest.createdByUserId)))
      .innerJoin(action, and(eq(action.invocationId, inv.id), eq(action.callId, dataRequest.callId),
        eq(action.createdByUserId, dataRequest.createdByUserId), eq(action.kind, APP_KEY_REQUEST_TOOL),
        eq(action.status, "waiting_for_user"), sql`${action.evidence}->>'data_access_request_id' = ${dataRequest.id}`))
      .where(and(eq(dataRequest.createdByUserId, owner), eq(dataRequest.threadId, threadId),
        eq(dataRequest.status, "pending"), eq(inv.reservesThread, true), isNull(inv.cancelRequestedAt)))
      .orderBy(asc(dataRequest.createdAt), asc(dataRequest.id)).limit(20);
    return rows.map(row => ({ request_id: row.request.id, turn_id: row.turnId,
      client_id: typeof row.evidence?.tool_client_id === "string" ? row.evidence.tool_client_id : null,
      call_id: row.request.callId, request: serializeAppDataRequest(row.request), created_at: row.request.createdAt }));
  }

  async pendingSourceRequestsForThread(owner: string, threadId: string) {
    const rows = await this.database.select({ request: sourceRequest, evidence: action.evidence })
      .from(sourceRequest).innerJoin(inv, and(eq(inv.id, sourceRequest.invocationId),
        eq(inv.threadId, sourceRequest.threadId), eq(inv.createdByUserId, sourceRequest.createdByUserId)))
      .innerJoin(action, and(eq(action.invocationId, inv.id), eq(action.callId, sourceRequest.callId),
        eq(action.createdByUserId, sourceRequest.createdByUserId), eq(action.kind, SOURCE_REQUEST_TOOL),
        eq(action.status, "waiting_for_user"), sql`${action.evidence}->>'data_source_request_id' = ${sourceRequest.id}`))
      .where(and(eq(sourceRequest.createdByUserId, owner), eq(sourceRequest.threadId, threadId),
        eq(sourceRequest.status, "pending"), eq(inv.reservesThread, true), isNull(inv.cancelRequestedAt)))
      .orderBy(asc(sourceRequest.createdAt), asc(sourceRequest.id)).limit(20);
    return rows.map(row => ({ request_id: row.request.id, turn_id: row.request.turnId,
      client_id: typeof row.evidence?.tool_client_id === "string" ? row.evidence.tool_client_id : null,
      call_id: row.request.callId, request: serializeSourceRequest(row.request), created_at: row.request.createdAt }));
  }

  async pendingAutomationProposalsForThread(owner: string, threadId: string) {
    const rows = await this.database.select({ proposal: automationProposal, turnId: inv.turnId, evidence: action.evidence })
      .from(automationProposal).innerJoin(inv, and(eq(inv.id, automationProposal.invocationId),
        eq(inv.threadId, automationProposal.threadId), eq(inv.createdByUserId, automationProposal.createdByUserId)))
      .innerJoin(action, and(eq(action.invocationId, inv.id), eq(action.callId, automationProposal.callId),
        eq(action.createdByUserId, owner), eq(action.kind, AUTOMATION_PROPOSAL_TOOL), eq(action.status, "waiting_for_user"),
        sql`${action.evidence}->>'automation_proposal_id' = ${automationProposal.id}`))
      .where(and(eq(automationProposal.createdByUserId, owner), eq(automationProposal.threadId, threadId),
        eq(automationProposal.status, "pending"), eq(inv.reservesThread, true), isNull(inv.cancelRequestedAt)))
      .orderBy(asc(automationProposal.createdAt), asc(automationProposal.id)).limit(20);
    return rows.map(row => ({ proposal_id: row.proposal.id, turn_id: row.turnId,
      client_id: typeof row.evidence?.tool_client_id === "string" ? row.evidence.tool_client_id : null,
      call_id: row.proposal.callId, proposal: serializeAutomationProposal(row.proposal), created_at: row.proposal.createdAt }));
  }

  async pendingBootstrapProposalsForThread(owner: string, threadId: string) {
    const rows = await this.database.select({ proposal: bootstrapProposal, turnId: inv.turnId, evidence: action.evidence })
      .from(bootstrapProposal).innerJoin(inv, and(eq(inv.id, bootstrapProposal.invocationId),
        eq(inv.threadId, bootstrapProposal.threadId), eq(inv.createdByUserId, bootstrapProposal.createdByUserId)))
      .innerJoin(action, and(eq(action.invocationId, inv.id), eq(action.callId, bootstrapProposal.callId),
        eq(action.createdByUserId, owner), eq(action.kind, BOOTSTRAP_PROPOSAL_TOOL), eq(action.status, "waiting_for_user"),
        sql`${action.evidence}->>'bootstrap_proposal_id' = ${bootstrapProposal.id}`))
      .where(and(eq(bootstrapProposal.createdByUserId, owner), eq(bootstrapProposal.threadId, threadId),
        eq(bootstrapProposal.status, "pending"), eq(inv.reservesThread, true), isNull(inv.cancelRequestedAt)))
      .orderBy(asc(bootstrapProposal.createdAt), asc(bootstrapProposal.id)).limit(20);
    return rows.map(row => ({ proposal_id: row.proposal.id, turn_id: row.turnId,
      client_id: typeof row.evidence?.tool_client_id === "string" ? row.evidence.tool_client_id : null,
      call_id: row.proposal.callId, proposal: serializeBootstrapProposal(row.proposal), created_at: row.proposal.createdAt }));
  }

  async admit(input: InvocationAdmission) {
    return invocationTimingTransaction(this.database, tx => this.admitInTransaction(tx, input));
  }

  /** Caller owns the transaction so delivery, thread and input commit together. */
  async admitInTransaction(tx: Transaction, input: InvocationAdmission) {
    if (!input.owner || !input.idempotencyKey || input.idempotencyKey.length > 256 || !input.text || input.text.length > 100_000) {
      throw new InvocationError("invalid_admission");
    }
    const [thread] = await tx.select({ threadId: threadTable.threadId, budId: threadTable.budId, tenantId: threadTable.tenantId })
      .from(threadTable).innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, input.threadId), eq(threadTable.createdByUserId, input.owner),
        eq(budTable.createdByUserId, input.owner), isNull(threadTable.deletedAt)))
      .for("update", { of: threadTable }).limit(1);
    if (!thread) throw new InvocationError("thread_not_found");
    if ((input.origin === "agent") !== Boolean(input.source)) throw new InvocationError("invalid_admission");
    const [existing] = await tx.select().from(inv)
      .where(and(eq(inv.createdByUserId, input.owner), eq(inv.idempotencyKey, input.idempotencyKey))).limit(1);
    if (existing) {
      const [message] = await tx.select().from(messageTable).where(eq(messageTable.messageId, existing.inputMessageId));
      if (existing.threadId !== input.threadId || existing.origin !== input.origin || existing.model !== input.model ||
        existing.reasoningEffort !== input.reasoningEffort || (existing.origin === "automation" ? message?.metadata?.automation_admission_text ?? message?.content : message?.content) !== input.text ||
        (input.clientId && message.clientId !== input.clientId)) throw new InvocationError("admission_conflict");
      return { invocation: existing, message, duplicate: true };
    }
    if (input.origin === "human") {
      // A new instruction supersedes this thread's unanswered browser task, not
      // the resource's ownership. The new turn carries the user's actual words.
      const waits = await tx.select({id:inv.id}).from(inv).innerJoin(browserHandoff,
        and(eq(browserHandoff.invocationId,inv.id),eq(browserHandoff.createdByUserId,input.owner)))
        .where(and(eq(inv.threadId,input.threadId),eq(inv.createdByUserId,input.owner),
          eq(inv.status,"waiting_for_user"),eq(browserHandoff.kind,"agent"),eq(browserHandoff.status,"pending")));
      for (const wait of waits) {
        await this.requestCancelInTransaction(tx,input.owner,wait.id);
        await tx.update(inv).set({outcomeCode:"superseded_by_user_message"}).where(eq(inv.id,wait.id));
        await tx.update(browserHandoff).set({resolutionReason:"user_redirected"})
          .where(and(eq(browserHandoff.invocationId,wait.id),eq(browserHandoff.createdByUserId,input.owner)));
      }
    }
    // A new message also replaces an unanswered request for a data source: the waiting turn
    // resumes with `superseded`, finishes, and then this message runs.
    if (input.origin === "human") await new SourceRequests(this.database).supersedeInTransaction(tx, input.owner, input.threadId);
    const id = ulid();
    const [message] = await tx.insert(messageTable).values({
      clientId: input.clientId ?? generateMessageClientId(), threadId: thread.threadId,
      role: input.origin === "human" ? "user" : "system",
      // A message from another thread is shown under the sending Bud's name.
      displayRole: input.origin === "human" ? "User" : input.origin === "agent" ? input.source!.budName.slice(0, 120) : "Automation",
      content: input.text, createdByUserId: input.owner, tenantId: thread.tenantId,
      metadata: { ...input.metadata, invocation_id: id, origin: input.origin, model_context_at: null,
        // Attribution is written here, from the admitting invocation, never from model-supplied text.
        ...(input.source ? { source_thread_id: input.source.threadId, source_invocation_id: input.source.invocationId,
          source_bud_id: input.source.budId, source_bud_name: input.source.budName } : {}) },
    }).returning();
    if (!message) throw new InvocationError("message_insert_failed");
    const [invocation] = await tx.insert(inv).values({
      id, turnId: ulid(), threadId: thread.threadId, budId: thread.budId, inputMessageId: message.messageId,
      origin: input.origin, idempotencyKey: input.idempotencyKey, model: input.model,
      sourceThreadId: input.source?.threadId, sourceInvocationId: input.source?.invocationId,
      workDurationMs: 0, reasoningEffort: input.reasoningEffort, latestStartAt: input.latestStartAt,
      createdByUserId: input.owner, tenantId: thread.tenantId,
    }).returning();
    if (!invocation) throw new InvocationError("invocation_insert_failed");
    await tx.update(threadTable).set({ lastActivityAt: sql`clock_timestamp()`,
      ...(input.persistModelSelection ? { modelId: input.model, reasoningEffort: input.reasoningEffort } : {}),
      messageCount: sql`${threadTable.messageCount} + 1`, lastMessagePreview: input.text.slice(0, 360) })
      .where(eq(threadTable.threadId, thread.threadId));
    recordInvocationChange(tx, invocation.id);
    return { invocation, message, duplicate: false };
  }

  async claim(workerId: string, ownerFilter?: string): Promise<Invocation | null> {
    if (!workerId) throw new InvocationError("worker_required");
    return invocationTimingTransaction(this.database, async tx => {
      // Lock the thread, not just its queued item: two pending items in the
      // same thread must not be independently leased by different workers.
      const [candidate] = await tx.select({ id: inv.id }).from(inv)
        .innerJoin(threadTable, eq(threadTable.threadId, inv.threadId))
        .innerJoin(budTable, eq(budTable.budId, inv.budId))
        .where(and(
          sql`(${inv.status} in ('pending','retry_wait','waiting_for_machine','waiting_for_model') or
            (${inv.status} = 'waiting_for_user' and (exists (
              select 1 from agent_invocation_action a join agent_question_request q
                on q.question_request_id = a.evidence->>'question_request_id'
              where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user'
                and q.status = 'answered' and q.turn_id = ${inv.turnId}
                and q.thread_id = ${inv.threadId} and q.created_by_user_id = ${inv.createdByUserId}
            ) or exists (
              select 1 from agent_invocation_action a join data_access_request r
                on r.id = a.evidence->>'data_access_request_id'
              where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user'
                and a.kind = ${APP_KEY_REQUEST_TOOL} and r.status <> 'pending'
                and r.invocation_id = ${inv.id} and r.call_id = a.call_id
                and r.thread_id = ${inv.threadId} and r.created_by_user_id = ${inv.createdByUserId}
            ) or exists (
              select 1 from agent_invocation_action a join data_source_request r
                on r.id = a.evidence->>'data_source_request_id'
              where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user'
                and a.kind = ${SOURCE_REQUEST_TOOL} and r.status <> 'pending'
                and r.invocation_id = ${inv.id} and r.call_id = a.call_id
                and r.thread_id = ${inv.threadId} and r.created_by_user_id = ${inv.createdByUserId}
            ) or exists (
              select 1 from agent_invocation_action a join automation_proposal p
                on p.id = a.evidence->>'automation_proposal_id'
              where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user'
                and a.kind = ${AUTOMATION_PROPOSAL_TOOL} and p.status <> 'pending'
                and p.invocation_id = ${inv.id} and p.call_id = a.call_id
                and p.thread_id = ${inv.threadId} and p.created_by_user_id = ${inv.createdByUserId}
            ) or exists (
              select 1 from agent_invocation_action a join automation_bootstrap_proposal p
                on p.id = a.evidence->>'bootstrap_proposal_id'
              where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user'
                and a.kind = ${BOOTSTRAP_PROPOSAL_TOOL} and p.status <> 'pending'
                and p.invocation_id = ${inv.id} and p.call_id = a.call_id
                and p.thread_id = ${inv.threadId} and p.created_by_user_id = ${inv.createdByUserId}
            ) or exists (
              select 1 from agent_invocation_action a join browser_handoff h
                on h.id=a.evidence->>'browser_handoff_id'
              join browser_session s on s.id=h.session_id and s.created_by_user_id=h.created_by_user_id
              join browser_resource r on r.id=s.browser_id and r.created_by_user_id=h.created_by_user_id
              where a.invocation_id=agent_invocation.id and a.status='waiting_for_user'
                and h.thread_id=${inv.threadId} and h.bud_id=${inv.budId} and h.call_id=a.call_id
                and exists (select 1 from bud_machine g join machine m on m.machine_id=g.machine_id
                  where g.bud_id=h.bud_id and g.machine_id=s.machine_id and g.created_by_user_id=h.created_by_user_id
                    and m.created_by_user_id=h.created_by_user_id and m.deleted_at is null
                    and (not (a.evidence ? 'cli_request_id') or g.is_default))
                and h.status='returned' and r.control_state='agent' and not r.private_content
                and r.retired_at is null and r.desired_state='open' and s.closed_at is null
                and h.invocation_id=${inv.id} and h.created_by_user_id=${inv.createdByUserId}
            ))))`,
          sql`${inv.nextAttemptAt} <= clock_timestamp()`,
          isNull(inv.cancelRequestedAt), isNull(threadTable.deletedAt),
          eq(threadTable.createdByUserId, inv.createdByUserId), eq(budTable.createdByUserId, inv.createdByUserId),
          ownerFilter ? eq(inv.createdByUserId, ownerFilter) : undefined,
          sql`(${inv.origin} <> 'automation' or ${inv.reservesThread} or
            (select count(*) from agent_invocation capacity where capacity.bud_id = ${inv.budId}
              and capacity.origin = 'automation' and capacity.reserves_thread) < ${this.automationConcurrencyPerBud})`,
          sql`not exists (select 1 from agent_invocation active where active.thread_id = ${inv.threadId}
            and active.id <> ${inv.id}
            and active.reserves_thread)`,
        )).orderBy(sql`case when ${inv.origin} = 'human' then 0 else 1 end`, asc(inv.createdAt), asc(inv.id))
        .for("update", { of: threadTable, skipLocked: true }).limit(1);
      if (!candidate) return null;
      // A statement after the thread lock sees reservations committed since the
      // candidate snapshot. This avoids relying on catching unique violations.
      const [selected] = await tx.select({ invocation: inv,
        expired: sql<boolean>`${inv.latestStartAt} is not null and ${inv.latestStartAt} <= clock_timestamp()
          and not exists (select 1 from agent_invocation_action a where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user')` })
        .from(inv).where(eq(inv.id, candidate.id));
      const current = selected?.invocation;
      if (!current || current.cancelRequestedAt || !["pending", "retry_wait", "waiting_for_machine", "waiting_for_model", "waiting_for_user"].includes(current.status)) return null;
      // Private browser authority is enforced at browser dispatch, not chat claim.
      const [active] = await tx.select({ id: inv.id }).from(inv).where(and(eq(inv.threadId, current.threadId),
        sql`${inv.id} <> ${current.id}`,
        eq(inv.reservesThread, true))).limit(1);
      if (active) return null;
      if (selected.expired && current.status !== "waiting_for_user") {
        const [timed] = await tx.update(inv)
          .set({ ...settleWorkTiming(), status: "expired", reservesThread: false, outcomeCode: "latest_start_elapsed", updatedAt: sql`clock_timestamp()` })
          .where(eq(inv.id, current.id)).returning();
        recordSettledTiming(tx, timed);
        await this.deliverWaitsFor(tx, timed);
        return null;
      }
      if (current.origin === "automation" && !current.reservesThread) {
        // Serialize capacity acquisition across threads/processes. A try-lock
        // keeps this transaction short; the next poll retries contention.
        const lock = await tx.execute<{ acquired: boolean }>(sql`select pg_try_advisory_xact_lock(hashtextextended(${'bud-automation-cap:' + current.budId}, 0)) as acquired`);
        if (!lock.rows[0]?.acquired) return null;
        // This statement gets a fresh READ COMMITTED snapshot after the lock.
        const [capacity] = await tx.select({ used: sql<number>`count(*)::integer` }).from(inv)
          .where(and(eq(inv.budId, current.budId), eq(inv.origin, "automation"), eq(inv.reservesThread, true)));
        if (!capacity || capacity.used >= this.automationConcurrencyPerBud) return null;
      }
      const [leased] = await tx.update(inv).set({ status: "leased", reservesThread: true, workerId,
        fence: sql`${inv.fence} + 1`, attempt: sql`${inv.attempt} + 1`,
        leaseExpiresAt: sql`clock_timestamp() + interval '60 seconds'`, updatedAt: sql`clock_timestamp()` })
        .where(eq(inv.id, current.id)).returning();
      if (leased) {
        recordInvocationChange(tx, leased.id);
        await tx.update(action).set({ fence: leased.fence }).where(and(eq(action.invocationId, current.id), eq(action.status, "waiting_for_user")));
      }
      return leased ?? null;
    });
  }

  private async lockedLease(tx: Transaction, lease: InvocationLease, statuses = ["leased", "running"], allowCancellation = false) {
    const [row] = await tx.select().from(inv).where(and(eq(inv.id, lease.id), eq(inv.createdByUserId, lease.createdByUserId),
      eq(inv.fence, lease.fence), lease.workerId ? eq(inv.workerId, lease.workerId) : sql`false`,
      sql`${inv.leaseExpiresAt} > clock_timestamp()`)).for("update").limit(1);
    if (!row || !statuses.includes(row.status)) throw new InvocationError("lease_lost");
    if (row.cancelRequestedAt && !allowCancellation) throw new InvocationError("invocation_canceled");
    const [owned] = await tx.select({ id: threadTable.threadId }).from(threadTable)
      .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
      .where(and(eq(threadTable.threadId, row.threadId), eq(threadTable.createdByUserId, row.createdByUserId),
        eq(budTable.createdByUserId, row.createdByUserId), isNull(threadTable.deletedAt))).limit(1);
    if (!owned) throw new InvocationError("invocation_authority_lost");
    return row;
  }

  async heartbeat(lease: InvocationLease) {
    return this.database.transaction(async tx => {
      await this.lockedLease(tx, lease);
      await tx.update(inv).set({ leaseExpiresAt: sql`clock_timestamp() + interval '60 seconds'`, updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, lease.id));
    });
  }

  async start(lease: InvocationLease) {
    return invocationTimingTransaction(this.database, async tx => {
      recordInvocationChange(tx, lease.id);
      // Match rule/grant mutation lock order before locking the invocation.
      // A pause committed first must prevent the final start transition.
      await tx.select({ owner: dataOwnerStateTable.createdByUserId }).from(dataOwnerStateTable)
        .where(eq(dataOwnerStateTable.createdByUserId, lease.createdByUserId)).for("update");
      const row = await this.lockedLease(tx, lease, ["leased"]);
      if (row.origin === "automation") {
        const [delivery] = await tx.select({ id: automationDeliveryTable.id }).from(automationDeliveryTable)
          .where(and(eq(automationDeliveryTable.invocationId, row.id), eq(automationDeliveryTable.createdByUserId, row.createdByUserId))).limit(1);
        const [group] = delivery ? [] : await tx.select({ id: automationBootstrapGroupTable.bootstrapId }).from(automationBootstrapGroupTable)
          .where(and(eq(automationBootstrapGroupTable.invocationId, row.id), eq(automationBootstrapGroupTable.createdByUserId, row.createdByUserId))).limit(1);
        // Generic repository callers may use other automation origins. The
        // production executor separately requires a supported delivery policy.
        if ((delivery || group) && await checkAutomationPolicy(row, true, tx) !== "ready") throw new InvocationError("automation_paused");
        if (delivery || group) {
          const [input] = await tx.select().from(messageTable).where(and(eq(messageTable.messageId, row.inputMessageId),
            eq(messageTable.threadId, row.threadId), eq(messageTable.createdByUserId, row.createdByUserId))).limit(1);
          if (!input) throw new InvocationError("input_message_missing");
          // First start only: continuations must not replace event evidence or
          // accidentally repeat completed actions against a newer revision.
          const context = input.metadata?.model_context_at ? null : await automationStartEvidence(tx, row);
          if (context !== null) {
            await tx.update(messageTable).set({ content: input.content + context,
              metadata: { ...input.metadata, automation_admission_text: input.content, contact_evidence_version: 1 } })
              .where(and(eq(messageTable.messageId, input.messageId), eq(messageTable.createdByUserId, row.createdByUserId)));
          }
        }
      }
      const [clock] = await tx.select({ expired: sql<boolean>`${inv.latestStartAt} is not null and ${inv.latestStartAt} <= clock_timestamp()
        and not exists (select 1 from agent_invocation_action a where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user')` })
        .from(inv).where(eq(inv.id, row.id));
      if (clock?.expired) throw new InvocationError("latest_start_elapsed");
      const [contextClock] = await tx.select({ at: sql<Date>`greatest(date_trunc('milliseconds', clock_timestamp()),
        date_trunc('milliseconds', max(${modelContextMessageCreatedAt})) + interval '1 millisecond')`.mapWith(messageTable.createdAt) })
        .from(messageTable).where(and(eq(messageTable.threadId, row.threadId), modelContextMessageVisible));
      // Strictly advance at the timestamp precision used by replay/checkpoints,
      // including when human priority reverses two inputs admitted in one tick.
      await tx.update(messageTable).set({ metadata: sql`coalesce(${messageTable.metadata}, '{}'::jsonb) ||
        jsonb_build_object('model_context_at', coalesce(${messageTable.metadata}->>'model_context_at',
          ${contextClock.at.toISOString()}::text))` })
        .where(and(eq(messageTable.messageId, row.inputMessageId), eq(messageTable.createdByUserId, row.createdByUserId)));
      // Drop expired pins before the running lease protects this thread's
      // holds. Later skill loads must not expire a long-running turn's pins.
      await tx.execute(sql`with expired as (
        delete from bud_commit_hold where thread_id=${row.threadId} and bud_id=${row.budId}
          and created_by_user_id=${row.createdByUserId} and last_used_at <= now()-interval '24 hours'
      ) update bud_commit_hold set last_used_at=clock_timestamp()
        where thread_id=${row.threadId} and bud_id=${row.budId} and created_by_user_id=${row.createdByUserId}
          and last_used_at > now()-interval '24 hours'`);
      await tx.update(inv).set({ ...beginWorkTiming(), status: "running", updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, lease.id));
    });
  }

  /** Anything a started turn leaves behind: a tool intent, a provider call or a transcript row. */
  private async hasRecordedWork(tx: Transaction, row: Invocation) {
    const result = await tx.execute<{ recorded: boolean }>(sql`select (
      exists (select 1 from agent_invocation_action a where a.invocation_id = ${row.id})
      or exists (select 1 from llm_call c where c.thread_id = ${row.threadId}::uuid and c.turn_id = ${row.turnId})
      or exists (select 1 from message m where m.thread_id = ${row.threadId}::uuid and m.metadata->>'turn_id' = ${row.turnId})
    ) as recorded`);
    return result.rows[0]?.recorded !== false;
  }

  private async hasBrowserWait(tx: Transaction, invocationId: string) {
    const [wait] = await tx.select({id:action.id}).from(action).where(and(eq(action.invocationId,invocationId),
      eq(action.status,"waiting_for_user"),sql`${action.evidence}->>'browser_handoff_id' is not null`)).limit(1);
    return Boolean(wait);
  }

  async defer(lease: InvocationLease, status: "waiting_for_machine" | "waiting_for_model" | "retry_wait", delaySeconds = 15) {
    if (!Number.isInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > 300) throw new InvocationError("invalid_retry_delay");
    return invocationTimingTransaction(this.database, async tx => {
      recordInvocationChange(tx, lease.id);
      await this.lockedLease(tx, lease, ["leased"]);
      const [continuation] = await tx.select({ id: action.id }).from(action)
        .where(and(eq(action.invocationId, lease.id), eq(action.status, "waiting_for_user"))).limit(1);
      await tx.update(inv).set({ ...settleWorkTiming(), status, reservesThread: Boolean(continuation) && !await this.hasBrowserWait(tx,lease.id), workerId: null, leaseExpiresAt: null,
        nextAttemptAt: sql`clock_timestamp() + ${delaySeconds} * interval '1 second'`,
        updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, lease.id));
    });
  }

  async recordAction(lease: InvocationLease, callId: string, kind: string) {
    return this.database.transaction(async tx => {
      const row = await this.lockedLease(tx, lease, ["running"]);
      const [intent] = await tx.insert(action).values({ id: ulid(), invocationId: row.id,
        callId, kind, fence: row.fence, createdByUserId: row.createdByUserId }).onConflictDoNothing().returning();
      // Retrying an existing intent never authorizes a second dispatch.
      if (!intent) throw new InvocationError("action_already_recorded");
      return intent;
    });
  }

  async completeAction(lease: InvocationLease, callId: string, evidence: Record<string, unknown>) {
    return this.database.transaction(async tx => {
      await this.lockedLease(tx, lease, ["running"]);
      const [result] = await tx.update(action).set({ status: "completed",
        // Browser cell receipts survive normal transcript/action completion.
        evidence: sql`case when ${action.evidence} ? 'browser_cell'
          then ${JSON.stringify(evidence)}::jsonb || jsonb_build_object('browser_cell',${action.evidence}->'browser_cell')
          else ${JSON.stringify(evidence)}::jsonb end`, completedAt: sql`clock_timestamp()` })
        .where(and(eq(action.invocationId, lease.id), eq(action.fence, lease.fence), eq(action.callId, callId), sql`${action.status} in ('intent','waiting_for_user')`)).returning();
      if (!result) throw new InvocationError("action_not_pending");
    });
  }

  async finish(lease: InvocationLease, status: "succeeded" | "failed" | "needs_review", outcomeCode: string) {
    return invocationTimingTransaction(this.database, async tx => {
      const current = await this.lockedLease(tx, lease, ["leased", "running"], true);
      const [pending] = await tx.select({ id: action.id }).from(action)
        .where(and(eq(action.invocationId, lease.id), sql`${action.status} in ('intent','waiting_for_user')`)).limit(1);
      if(!pending || current.cancelRequestedAt)await tx.update(browserHandoff).set({status:"canceled",resolvedAt:sql`clock_timestamp()`})
        .where(and(eq(browserHandoff.invocationId,lease.id),eq(browserHandoff.status,"pending")));
      const [timed] = await tx.update(inv).set({
        ...(!current.cancelRequestedAt && (pending || status === "needs_review") ? invalidateWorkTiming() : settleWorkTiming()),
        status: current.cancelRequestedAt ? "canceled" : pending ? "needs_review" : status,
        reservesThread: !current.cancelRequestedAt && (Boolean(pending) || status === "needs_review"),
        outcomeCode: current.cancelRequestedAt ? "user_canceled" : pending ? "unresolved_action_intent" : outcomeCode,
        workerId: null, leaseExpiresAt: null, updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, lease.id)).returning();
      recordSettledTiming(tx, timed);
      await this.deliverWaitsFor(tx, timed);
    });
  }

  /**
   * Stop on a thread cancels its pending waits (nothing is delivered after
   * Stop) and stops the threads its agent started, and theirs,
   * except any started with `stop_with_me: false` (and everything below one).
   * Requests cancellation of each one's unfinished work and returns the
   * threads touched, so the caller can also interrupt work running in memory.
   * A follow-up message is not a Stop and never reaches here.
   */
  async cancelStartedThreads(owner: string, threadId: string): Promise<string[]> {
    return invocationTimingTransaction(this.database, tx => this.cancelDescendants(tx, owner, threadId));
  }

  private async cancelDescendants(tx: Transaction, owner: string, threadId: string) {
    const rows = (await tx.execute<{ thread_id: string; invocation_id: string }>(sql`
      with recursive down as (
        select thread_id, 1 as depth from thread where created_by_thread_id = ${threadId}::uuid
          and created_by_user_id = ${owner} and cancel_with_creator
        union all
        select child.thread_id, down.depth + 1 from thread child join down on child.created_by_thread_id = down.thread_id
          where child.created_by_user_id = ${owner} and child.cancel_with_creator and down.depth < 64
      ) select d.thread_id, i.id as invocation_id from down d join agent_invocation i on i.thread_id = d.thread_id
        where i.created_by_user_id = ${owner} and i.status not in ('succeeded','failed','canceled','expired','needs_review')`)).rows;
    // Nothing is delivered after Stop: not to this thread, and not to a thread stopped with it.
    await cancelThreadWaitsOf(tx, owner, [threadId, ...new Set(rows.map(row => row.thread_id))]);
    for (const row of rows) await this.requestCancelInTransaction(tx, owner, row.invocation_id);
    return [...new Set(rows.map(row => row.thread_id))];
  }

  /**
   * Stop a thread outright, as Stop would: cancel all its unfinished work
   * (running work is asked to stop, queued work is canceled), then the threads
   * it started with `cancel_with_creator`. Nothing is admitted to it. Returns
   * every thread touched, so the caller can also interrupt work in memory.
   * Used by `thread_stop` and by Stop on an awaited thread.
   */
  async stopThread(owner: string, threadId: string): Promise<{ threadIds: string[]; stoppedInvocations: number }> {
    return invocationTimingTransaction(this.database, tx => this.stopThreadInTransaction(tx, owner, threadId));
  }

  async stopThreadInTransaction(tx: Transaction, owner: string, threadId: string) {
    const open = await tx.select({ id: inv.id }).from(inv).where(and(eq(inv.threadId, threadId),
      eq(inv.createdByUserId, owner), sql`${inv.status} not in ('succeeded','failed','canceled','expired','needs_review')`))
      .orderBy(asc(inv.createdAt), asc(inv.id));
    for (const row of open) await this.requestCancelInTransaction(tx, owner, row.id);
    const cascaded = await this.cancelDescendants(tx, owner, threadId);
    return { threadIds: [threadId, ...cascaded.filter(id => id !== threadId)], stoppedInvocations: open.length };
  }

  async requestCancel(owner: string, invocationId: string) {
    return invocationTimingTransaction(this.database, tx => this.requestCancelInTransaction(tx, owner, invocationId));
  }

  async requestCancelInTransaction(tx: Transaction, owner: string, invocationId: string) {
      const [row] = await tx.select().from(inv).where(and(eq(inv.id, invocationId), eq(inv.createdByUserId, owner)))
        .for("update").limit(1);
      if (!row) throw new InvocationError("invocation_not_found");
      if (["succeeded", "failed", "canceled", "expired"].includes(row.status)) return row;
      // A running worker must acknowledge cancellation before its reservation
      // can be released. Fenced lease recovery also honors this explicit decision;
      // neither path claims that already dispatched terminal commands stopped.
      const running = row.status === "running";
      await tx.update(browserHandoff).set({ status: "canceled", resolvedAt: sql`clock_timestamp()` })
        .where(and(eq(browserHandoff.invocationId, row.id), eq(browserHandoff.createdByUserId, owner),
          eq(browserHandoff.status, "pending")));
      {
        await tx.update(question).set({ status: "canceled", updatedAt: sql`clock_timestamp()` })
          .where(and(eq(question.threadId, row.threadId), eq(question.turnId, row.turnId),
            eq(question.createdByUserId, owner), eq(question.status, "pending")));
        await tx.update(dataRequest).set({ status: "canceled", version: sql`${dataRequest.version} + 1`, updatedAt: sql`clock_timestamp()` })
          .where(and(eq(dataRequest.invocationId, row.id), eq(dataRequest.createdByUserId, owner), eq(dataRequest.status, "pending")));
        await tx.update(sourceRequest).set({ status: "canceled", updatedAt: sql`clock_timestamp()` })
          .where(and(eq(sourceRequest.invocationId, row.id), eq(sourceRequest.createdByUserId, owner), eq(sourceRequest.status, "pending")));
      }
      await tx.update(automationProposal).set({ status: "canceled", version: sql`${automationProposal.version} + 1`, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(automationProposal.invocationId, row.id), eq(automationProposal.createdByUserId, owner), eq(automationProposal.status, "pending")));
      await tx.update(bootstrapProposal).set({ status: "canceled", version: sql`${bootstrapProposal.version} + 1`, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(bootstrapProposal.invocationId, row.id), eq(bootstrapProposal.createdByUserId, owner), eq(bootstrapProposal.status, "pending")));
      const [updated] = await tx.update(inv).set({
        cancelRequestedAt: row.cancelRequestedAt ?? new Date(), canceledByUserId: owner,
        ...(running ? {} : { ...settleWorkTiming(), status: "canceled" as const, reservesThread: false, workerId: null, leaseExpiresAt: null,
          fence: sql`${inv.fence} + 1`, outcomeCode: "user_canceled" }),
        updatedAt: sql`clock_timestamp()`,
      }).where(eq(inv.id, row.id)).returning();
      recordSettledTiming(tx, updated);
      await this.deliverWaitsFor(tx, updated);
      return updated;
  }

  async parkBrowserHandoff(lease: InvocationLease, callId: string, handoffId: string) {
    return invocationTimingTransaction(this.database, async tx => {
      recordInvocationChange(tx, lease.id);
      const row = await this.lockedLease(tx, lease, ["running"]);
      const [handoff] = await tx.select().from(browserHandoff)
        .innerJoin(browserSession, eq(browserSession.id,browserHandoff.sessionId))
        .innerJoin(browserResource, eq(browserResource.id,browserSession.browserId))
        .where(and(eq(browserHandoff.id,handoffId),eq(browserHandoff.invocationId,row.id),
          eq(browserHandoff.callId,callId),eq(browserHandoff.createdByUserId,row.createdByUserId),
          inArray(browserHandoff.status,["pending","returned"]),isNull(browserResource.retiredAt))).limit(1);
      if (!handoff) throw new InvocationError("browser_handoff_not_available");
      const [intent] = await tx.update(action).set({status:"waiting_for_user",fence:lease.fence+1,
        evidence:{browser_handoff_id:handoffId}}).where(and(eq(action.invocationId,row.id),
          eq(action.callId,callId),eq(action.fence,lease.fence),eq(action.status,"intent"))).returning();
      if (!intent) throw new InvocationError("browser_handoff_action_not_pending");
      await tx.update(inv).set({...settleWorkTiming(),status:"waiting_for_user",reservesThread:false,workerId:null,leaseExpiresAt:null,
        fence:sql`${inv.fence}+1`,updatedAt:sql`clock_timestamp()`}).where(eq(inv.id,row.id));
    });
  }

  // Foreground and late requests use the same transaction. Only a terminal
  // call already in flight has a client ID and an existing dispatch intent.
  private async parkCliWait(tx: Transaction, row: Invocation, boundary?: WaitBoundary): Promise<CliHandoff | null> {
    const wait = await claimCliWait(tx, row);
    if (!wait) return null;
    const { id, target, action: request } = wait;
    const clientId = boundary?.clientId ?? generateMessageClientId();
    const callId = boundary?.callId ?? "browser-cli-" + id;
    const evidence = { browser_handoff_id: id, cli_request_id: request.requestId,
      cli_terminal_in_flight: !!boundary?.clientId };
    if (boundary?.clientId) {
      const [intent] = await tx.update(action).set({ status: "waiting_for_user", fence: row.fence + 1, evidence })
        .where(and(eq(action.invocationId, row.id), eq(action.callId, callId), eq(action.createdByUserId, row.createdByUserId),
          eq(action.kind, boundary.tool), inArray(action.kind, ["terminal.send","terminal.wait","terminal.observe"]),
          eq(action.status, "intent"), eq(action.fence, row.fence))).returning();
      if (!intent) throw new InvocationError("browser_handoff_action_not_pending");
    } else {
      await tx.insert(action).values({ id: ulid(), invocationId: row.id, callId, kind: boundary?.tool ?? "browser_user_handoff",
        status: "waiting_for_user", fence: row.fence + 1, createdByUserId: row.createdByUserId, evidence });
    }
    await tx.insert(browserHandoff).values({ id, sessionId: target.session, threadId: row.threadId, budId: row.budId,
      createdByUserId: row.createdByUserId, tenantId: row.tenantId, invocationId: row.id, callId, clientId,
      kind: "agent", reason: target.reason });
    const [parked] = await tx.update(inv).set({ ...settleWorkTiming(), status: "waiting_for_user", reservesThread: false,
      workerId: null, leaseExpiresAt: null, fence: row.fence + 1, updatedAt: sql`clock_timestamp()` })
      .where(and(eq(inv.id, row.id), sql`least(${inv.leaseExpiresAt}, ${request.deadline.toISOString()}::timestamptz) > clock_timestamp()`)).returning();
    if (!parked) throw new InvocationError("cli_wait_expired");
    recordInvocationChange(tx, row.id);
    return { handoff_id: id, viewer_path: "/browser/" + target.session, client_id: clientId, call_id: callId,
      reason: target.reason, session_id: target.session, invocation_id: row.id, wait_kind: "agent" };
  }

  async parkTerminalCliWait(lease: InvocationLease, boundary: WaitBoundary & { clientId: string }): Promise<CliHandoff | CliPermission | null> {
    return invocationTimingTransaction(this.database, async tx => {
      await lockDataOwner(tx, lease.createdByUserId);
      const row = await this.lockedLease(tx, lease, ["running"]);
      const queued = await claimPermission(tx, row);
      if (!queued) return this.parkCliWait(tx, row, boundary);
      const { row: cli, permission } = queued;
      const app = cli.operation === "app.request";
      const activation = cli.operation === "automation.request-activation";
      const bootstrap = cli.operation === "automation.request-existing-contacts";
      const kind = activation ? AUTOMATION_PROPOSAL_TOOL : bootstrap ? BOOTSTRAP_PROPOSAL_TOOL
        : app ? APP_KEY_REQUEST_TOOL : SOURCE_REQUEST_TOOL;
      const context = { owner: row.createdByUserId, invocationId: row.id, callId: boundary.callId,
        machineId: cli.machineId, workerId: row.workerId!, fence: row.fence };
      try {
        // A savepoint keeps the terminal intent intact for an immediate
        // response or refusal. Committed waits use the existing card ledger.
        const request = await tx.transaction(async nested => {
          const [intent] = await nested.update(action).set({ kind })
            .where(and(eq(action.invocationId, row.id), eq(action.callId, boundary.callId),
              eq(action.createdByUserId, row.createdByUserId), eq(action.kind, boundary.tool),
              inArray(action.kind, ["terminal.send", "terminal.wait", "terminal.observe"]),
              eq(action.status, "intent"), eq(action.fence, row.fence))).returning();
          if (!intent) throw new InvocationError("permission_action_not_pending");
          let review: Record<string, unknown>;
          let requestId: string;
          let reference: string;
          if (activation) {
            const proposal = await new AutomationProposals(this.database).requestInTransaction(nested, context, permission);
            review = proposal;
            requestId = proposal.proposal_id;
            reference = "automation_proposal_id";
          } else if (bootstrap) {
            const result = await new AutomationBootstrapProposals(this.database).requestInTransaction(nested, context, permission);
            if (result.kind === "no_work") {
              await nested.update(action).set({ kind: boundary.tool }).where(eq(action.id, intent.id));
              await settlePermission(nested, cli, "completed");
              return null;
            }
            review = result.proposal;
            requestId = result.proposal.proposal_id;
            reference = "bootstrap_proposal_id";
          } else {
            const result = app
              ? { kind: "request" as const, request: await new AppKeys(this.database).requestInTransaction(nested, context, permission) }
              : await new SourceRequests(this.database).requestInTransaction(nested, context, permission);
            if (result.kind === "settled") {
              await nested.update(action).set({ kind: boundary.tool }).where(eq(action.id, intent.id));
              await settlePermission(nested, cli, result.result.usable && result.result.outcome === "granted" ? "completed" : "denied");
              return null;
            }
            review = result.request;
            requestId = result.request.request_id;
            reference = app ? "data_access_request_id" : "data_source_request_id";
          }
          await nested.update(action).set({ status: "waiting_for_user", fence: row.fence + 1, evidence: {
            [reference]: requestId, tool_client_id: boundary.clientId,
            cli_request_id: cli.requestId, terminal_tool: boundary.tool,
          } }).where(eq(action.id, intent.id));
          await settlePermission(nested, cli, "pending", requestId);
          const [parked] = await nested.update(inv).set({ ...settleWorkTiming(), status: "waiting_for_user",
            reservesThread: true, workerId: null, leaseExpiresAt: null, fence: row.fence + 1, updatedAt: sql`clock_timestamp()` })
            .where(and(eq(inv.id, row.id), sql`least(${inv.leaseExpiresAt}, ${cli.deadline.toISOString()}::timestamptz) > clock_timestamp()`)).returning();
          if (!parked) throw new DataRequestError(409, "cli_wait_expired", "Permission request expired");
          return review;
        });
        if (!request) return null;
        recordInvocationChange(tx, row.id);
        return { permission: cli.operation, request,
          client_id: boundary.clientId, call_id: boundary.callId } as CliPermission;
      } catch (error) {
        if (!(error instanceof DataRequestError)) throw error;
        await settlePermission(tx, cli, "denied");
        return null;
      }
    });
  }

  async parkUserBrowserHandoff(lease:InvocationLease,nextCall?:{callId:string;tool:string}) {
    return invocationTimingTransaction(this.database, async tx=>{
      const row=await this.lockedLease(tx,lease,["running"]);
      const [handoff]=await tx.select({handoff:browserHandoff}).from(browserHandoff)
        .innerJoin(browserSession,eq(browserSession.id,browserHandoff.sessionId))
        .innerJoin(browserResource,eq(browserResource.id,browserSession.browserId))
        .where(and(eq(browserHandoff.invocationId,row.id),eq(browserHandoff.createdByUserId,row.createdByUserId),
          eq(browserHandoff.kind,"user"),eq(browserHandoff.status,"pending"),isNull(browserHandoff.callId),
          sql`${browserResource.controlState}<>'agent'`)).limit(1);
      if (!handoff) return this.parkCliWait(tx, row, nextCall && { callId: nextCall.callId, tool: nextCall.tool });
      recordInvocationChange(tx, lease.id);
      const callId=nextCall?.callId??`browser-user-${handoff.handoff.id}`;
      await tx.insert(action).values({id:ulid(),invocationId:row.id,callId,kind:nextCall?.tool??"browser_user_handoff",
        status:"waiting_for_user",fence:lease.fence+1,createdByUserId:row.createdByUserId,
        evidence:{browser_handoff_id:handoff.handoff.id}});
      await tx.update(browserHandoff).set({callId}).where(eq(browserHandoff.id,handoff.handoff.id));
      await tx.update(inv).set({...settleWorkTiming(),status:"waiting_for_user",reservesThread:false,workerId:null,leaseExpiresAt:null,
        fence:sql`${inv.fence}+1`,updatedAt:sql`clock_timestamp()`}).where(eq(inv.id,row.id));
      return {handoff_id:handoff.handoff.id,viewer_path:`/browser/${handoff.handoff.sessionId}`,
        client_id:handoff.handoff.clientId!,call_id:callId, reason:"You requested browser control."};
    });
  }

  async parkQuestion(lease: InvocationLease, callId: string, questionRequestId: string) {
    return invocationTimingTransaction(this.database, async tx => {
      recordInvocationChange(tx, lease.id);
      const row = await this.lockedLease(tx, lease, ["running"]);
      const [request] = await tx.select().from(question).where(and(
        eq(question.questionRequestId, questionRequestId), eq(question.threadId, row.threadId),
        eq(question.turnId, row.turnId), eq(question.callId, callId), eq(question.createdByUserId, row.createdByUserId),
      )).for("update").limit(1);
      if (!request || !["pending", "answered"].includes(request.status)) throw new InvocationError("question_not_available");
      const [intent] = await tx.update(action).set({ status: "waiting_for_user", evidence: { question_request_id: questionRequestId } })
        .where(and(eq(action.invocationId, row.id), eq(action.callId, callId), eq(action.fence, lease.fence),
          eq(action.kind, "ask_user_questions"), eq(action.status, "intent"))).returning();
      if (!intent) throw new InvocationError("question_action_not_pending");
      await tx.update(inv).set({ ...settleWorkTiming(), status: "waiting_for_user", reservesThread: true, workerId: null, leaseExpiresAt: null,
        fence: sql`${inv.fence} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, row.id));
    });
  }

  async parkAppDataRequest(lease: InvocationLease, callId: string, clientId: string, input: unknown) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId))
      throw new InvocationError("invalid_tool_client_id");
    return invocationTimingTransaction(this.database, async tx => {
      recordInvocationChange(tx, lease.id);
      // Request creation obtains owner then invocation locks, matching approval.
      // No request can commit without its durable parked action/reservation.
      const request = await new AppKeys(this.database).requestInTransaction(tx, {
        owner: lease.createdByUserId, invocationId: lease.id, workerId: lease.workerId ?? "",
        fence: lease.fence, callId,
      }, input);
      const row = await this.lockedLease(tx, lease, ["running"]);
      const [intent] = await tx.update(action).set({ status: "waiting_for_user",
        evidence: { data_access_request_id: request.request_id, tool_client_id: clientId } })
        .where(and(eq(action.invocationId, row.id), eq(action.callId, callId), eq(action.fence, lease.fence),
          eq(action.kind, APP_KEY_REQUEST_TOOL), eq(action.status, "intent"))).returning();
      if (!intent) throw new InvocationError("app_data_action_not_pending");
      await tx.update(inv).set({ ...settleWorkTiming(), status: "waiting_for_user", reservesThread: true, workerId: null, leaseExpiresAt: null,
        fence: sql`${inv.fence} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, row.id));
      return request;
    });
  }

  /**
   * Opens a request for a data source and parks on it, atomically. When the request is answered
   * at once (nothing to ask, or declined earlier in this turn) nothing parks and the caller
   * records an ordinary tool result.
   */
  async parkSourceRequest(lease: InvocationLease, callId: string, clientId: string, input: unknown) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId))
      throw new InvocationError("invalid_tool_client_id");
    return invocationTimingTransaction(this.database, async tx => {
      const row = await this.lockedLease(tx, lease, ["running"]);
      const result = await new SourceRequests(this.database).requestInTransaction(tx,
        { owner: lease.createdByUserId, invocationId: lease.id, callId }, input);
      if (result.kind === "settled") return result;
      recordInvocationChange(tx, lease.id);
      const [intent] = await tx.update(action).set({ status: "waiting_for_user",
        evidence: { data_source_request_id: result.request.request_id, tool_client_id: clientId } })
        .where(and(eq(action.invocationId, row.id), eq(action.callId, callId), eq(action.fence, lease.fence),
          eq(action.kind, SOURCE_REQUEST_TOOL), eq(action.status, "intent"))).returning();
      if (!intent) throw new InvocationError("source_request_action_not_pending");
      await tx.update(inv).set({ ...settleWorkTiming(), status: "waiting_for_user", reservesThread: true, workerId: null, leaseExpiresAt: null,
        fence: sql`${inv.fence} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, row.id));
      return result;
    });
  }

  // The CLI commits this marker with registration, including reuse of a
  // pending wait from an earlier turn. Delivery can win the race to the
  // step boundary, so neither pending status nor terminal output suffices.
  async hasDelegatedWait(lease: Invocation) {
    const [registration] = await this.database.select({ id: cli.requestId }).from(cli).where(and(
      eq(cli.createdByUserId, lease.createdByUserId), eq(cli.threadId, lease.threadId),
      eq(cli.invocationId, lease.id), eq(cli.fence, lease.fence), eq(cli.operation, "thread.wait"),
      eq(cli.state, "completed"), sql`${cli.outcomeRef} is not null`)).limit(1);
    return !!registration;
  }

  /**
   * A deleted thread: its pending waits are canceled, and a wait for work on
   * it counts that work as finished. Called after the thread is marked deleted.
   */
  async threadDeleted(owner: string, threadId: string) {
    return invocationTimingTransaction(this.database, async tx => {
      await cancelThreadWaitsOf(tx, owner, [threadId]);
      await deliverThreadWaits(tx, owner, { threadId }, (inner, admission) => this.admitInTransaction(inner, admission));
    });
  }

  /** A finished invocation may complete delegated waits: they are delivered in the same transaction. */
  private async deliverWaitsFor(tx: Transaction, row: Invocation | undefined) {
    if (!row || !(FINISHED_INVOCATION_STATUSES as readonly string[]).includes(row.status)) return;
    await deliverThreadWaits(tx, row.createdByUserId, { invocationIds: [row.id] },
      (inner, admission) => this.admitInTransaction(inner, admission));
  }

  async parkAutomationProposal(lease: InvocationLease, callId: string, clientId: string, input: unknown) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId))
      throw new InvocationError("invalid_tool_client_id");
    return invocationTimingTransaction(this.database, async tx => {
      recordInvocationChange(tx, lease.id);
      const proposal = await new AutomationProposals(this.database).requestInTransaction(tx, {
        owner: lease.createdByUserId, invocationId: lease.id, workerId: lease.workerId ?? "", fence: lease.fence, callId,
      }, input);
      const row = await this.lockedLease(tx, lease, ["running"]);
      const [intent] = await tx.update(action).set({ status: "waiting_for_user",
        evidence: { automation_proposal_id: proposal.proposal_id, tool_client_id: clientId } })
        .where(and(eq(action.invocationId, row.id), eq(action.callId, callId), eq(action.fence, lease.fence),
          eq(action.kind, AUTOMATION_PROPOSAL_TOOL), eq(action.status, "intent"))).returning();
      if (!intent) throw new InvocationError("automation_proposal_action_not_pending");
      await tx.update(inv).set({ ...settleWorkTiming(), status: "waiting_for_user", reservesThread: true, workerId: null, leaseExpiresAt: null,
        fence: sql`${inv.fence} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, row.id));
      return proposal;
    });
  }

  async parkBootstrapProposal(lease: InvocationLease, callId: string, clientId: string, input: unknown) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId))
      throw new InvocationError("invalid_tool_client_id");
    return invocationTimingTransaction(this.database, async tx => {
      const result = await new AutomationBootstrapProposals(this.database).requestInTransaction(tx, {
        owner: lease.createdByUserId, invocationId: lease.id, workerId: lease.workerId ?? "", fence: lease.fence, callId,
      }, input);
      if (result.kind === "no_work") return result;
      recordInvocationChange(tx, lease.id);
      const row = await this.lockedLease(tx, lease, ["running"]);
      const [intent] = await tx.update(action).set({ status: "waiting_for_user", fence: lease.fence + 1,
        evidence: { bootstrap_proposal_id: result.proposal.proposal_id, tool_client_id: clientId } })
        .where(and(eq(action.invocationId, row.id), eq(action.callId, callId), eq(action.fence, lease.fence),
          eq(action.kind, BOOTSTRAP_PROPOSAL_TOOL), eq(action.status, "intent"))).returning();
      if (!intent) throw new InvocationError("bootstrap_proposal_action_not_pending");
      await tx.update(inv).set({ ...settleWorkTiming(), status: "waiting_for_user", reservesThread: true, workerId: null, leaseExpiresAt: null,
        fence: sql`${inv.fence} + 1`, updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, row.id));
      return result;
    });
  }

  async abandonReviewed(owner: string, threadId: string, invocationId: string, expectedUpdatedAt: string) {
    return invocationTimingTransaction(this.database, async tx => {
      // Match claim's thread-first lock order so queued work cannot acquire the
      // reservation until both the owner's decision and its audit commit.
      const [thread] = await tx.select({ id: threadTable.threadId }).from(threadTable)
        .innerJoin(budTable, eq(budTable.budId, threadTable.budId))
        .innerJoin(inv, eq(inv.threadId, threadTable.threadId))
        .where(and(eq(threadTable.threadId, threadId), eq(inv.id, invocationId),
          eq(inv.createdByUserId, owner), eq(threadTable.createdByUserId, owner),
          eq(budTable.createdByUserId, owner), isNull(threadTable.deletedAt)))
        .for("update", { of: threadTable }).limit(1);
      if (!thread) throw new InvocationError("invocation_not_found");
      const [row] = await tx.select().from(inv).where(and(eq(inv.id, invocationId), eq(inv.createdByUserId, owner)))
        .for("update").limit(1);
      if (row.status === "canceled" && row.outcomeCode === "user_abandoned_after_review") return row;
      if (row.status !== "needs_review" || row.updatedAt.toISOString() !== expectedUpdatedAt) {
        throw new InvocationError("invocation_review_conflict");
      }
      await tx.update(browserHandoff).set({ status: "canceled", resolvedAt: sql`clock_timestamp()` })
        .where(and(eq(browserHandoff.invocationId, row.id), eq(browserHandoff.createdByUserId, owner),
          eq(browserHandoff.status, "pending")));
      await tx.insert(action).values({ id: ulid(), invocationId: row.id, callId: "owner-review-" + ulid(),
        kind: "owner_review", status: "completed", fence: row.fence,
        evidence: { decision: "abandon", acknowledged_possible_effects: true, prior_outcome_code: row.outcomeCode },
        completedAt: sql`clock_timestamp()`, createdByUserId: owner });
      await tx.update(question).set({ status: "canceled", updatedAt: sql`clock_timestamp()` })
        .where(and(eq(question.threadId, threadId), eq(question.turnId, row.turnId),
          eq(question.createdByUserId, owner), eq(question.status, "pending")));
      await tx.update(dataRequest).set({ status: "canceled", version: sql`${dataRequest.version} + 1`, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(dataRequest.invocationId, row.id), eq(dataRequest.createdByUserId, owner), eq(dataRequest.status, "pending")));
      await tx.update(sourceRequest).set({ status: "canceled", updatedAt: sql`clock_timestamp()` })
        .where(and(eq(sourceRequest.invocationId, row.id), eq(sourceRequest.createdByUserId, owner), eq(sourceRequest.status, "pending")));
      await tx.update(automationProposal).set({ status: "canceled", version: sql`${automationProposal.version} + 1`, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(automationProposal.invocationId, row.id), eq(automationProposal.createdByUserId, owner), eq(automationProposal.status, "pending")));
      await tx.update(bootstrapProposal).set({ status: "canceled", version: sql`${bootstrapProposal.version} + 1`, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(bootstrapProposal.invocationId, row.id), eq(bootstrapProposal.createdByUserId, owner), eq(bootstrapProposal.status, "pending")));
      const [updated] = await tx.update(inv).set({ ...invalidateWorkTiming(), status: "canceled", reservesThread: false,
        canceledByUserId: owner, cancelRequestedAt: row.cancelRequestedAt ?? sql`clock_timestamp()`,
        outcomeCode: "user_abandoned_after_review", fence: sql`${inv.fence} + 1`,
        workerId: null, leaseExpiresAt: null, updatedAt: sql`clock_timestamp()` })
        .where(eq(inv.id, row.id)).returning();
      recordSettledTiming(tx, updated);
      await this.deliverWaitsFor(tx, updated);
      return updated;
    });
  }

  async prepareQuestionContinuation(lease: InvocationLease) {
    return this.database.transaction(async tx => {
      const current = await this.lockedLease(tx, lease, ["running"]);
      const waiting = await tx.select().from(action).where(and(eq(action.invocationId, current.id), eq(action.status, "waiting_for_user")));
      const messages: (typeof messageTable.$inferSelect)[] = [];
      for (const pending of waiting) {
        let answer: { payload: Record<string, unknown>; clientId: string; createdAt: Date; answeredAt: Date; evidence: Record<string, unknown> };
        if (typeof pending.evidence?.browser_handoff_id === "string") {
          const [handoff] = await tx.select().from(browserHandoff).where(and(
            eq(browserHandoff.id,pending.evidence.browser_handoff_id),eq(browserHandoff.invocationId,current.id),
            eq(browserHandoff.createdByUserId,current.createdByUserId),eq(browserHandoff.status,"returned")));
          if (!handoff || !handoff.clientId || !handoff.resolvedAt) throw new InvocationError("browser_handoff_return_missing");
          const cli = typeof pending.evidence.cli_request_id === "string";
          const inFlight = cli && pending.evidence.cli_terminal_in_flight === true;
          if (cli) {
            const machine = await getDefaultMachineForThread(current.threadId, tx);
            if (!machine || machine.createdByUserId !== current.createdByUserId || handoff.callId !== pending.callId)
              throw new InvocationError("browser_handoff_authority_lost");
            const proof = await tx.execute(sql`select s.id from browser_session s
              join browser_resource r on r.id=s.browser_id and r.machine_id=s.machine_id
              join bud_machine g on g.bud_id=s.bud_id and g.machine_id=s.machine_id
              join terminal_cli_action c on c.machine_id=s.machine_id and c.thread_id=s.thread_id
                and c.created_by_user_id=s.created_by_user_id and c.bud_id=s.bud_id
              where c.request_id=${pending.evidence.cli_request_id} and c.invocation_id=${current.id}
                and c.operation='browser.handoff' and c.state='pending' and c.outcome_ref=${handoff.id}
                and s.machine_id=${machine.machineId} and s.id=${handoff.sessionId} and s.thread_id=${current.threadId} and s.bud_id=${current.budId}
                and s.created_by_user_id=${current.createdByUserId} and r.created_by_user_id=s.created_by_user_id
                and g.created_by_user_id=s.created_by_user_id and g.is_default
                and r.control_state='agent' and not r.private_content
                and r.retired_at is null and r.desired_state='open' and s.closed_at is null and s.desired_state='open'
              for share of s,r,g skip locked`);
            if (!proof.rowCount) throw new InvocationError("browser_handoff_authority_lost");
          }
          const restarted = handoff.resolutionReason === "runtime_replaced";
          const browserSummary = restarted
            ? "The browser runtime was lost and replaced. Private work was interrupted, not completed by the user. Observe the recovered shared page without old target IDs before acting; do not repeat completed actions."
            : `Human browser control ended (${handoff.resolutionReason ?? "returned"}). This does not confirm completion of the requested task. Observe the current page before acting; do not repeat completed actions.`;
          if(pending.kind==="browser_user_handoff") {
            // No provider tool was pending at this boundary. Do not invent a
            // tool result in provider history just to represent user control.
            const [message] = await tx.insert(messageTable).values({
              clientId: handoff.clientId, threadId: current.threadId,
              role: "system", displayRole: "Browser",
              content: browserSummary,
              createdByUserId: current.createdByUserId,
              metadata: { turn_id: current.turnId, invocation_id: current.id, continuation: true,
                browser_handoff_id: handoff.id },
            }).returning();
            messages.push(message);
            await tx.update(action).set({status:"completed",completedAt:sql`clock_timestamp()`,
              evidence:{...pending.evidence,continuation_restored:true}}).where(eq(action.id,pending.id));
            continue;
          }
          answer = {clientId:handoff.clientId,createdAt:handoff.createdAt,answeredAt:handoff.resolvedAt,
            evidence:{...pending.evidence,continuation_restored:true},
            payload:{tool:inFlight ? pending.kind : "browser_request_handoff",call_id:pending.callId,kind:"browser",ok:!restarted,
              ...(inFlight ? { cli_request_id: pending.evidence.cli_request_id, terminal_outcome: "unknown" } : {}),
              resolution_reason:handoff.resolutionReason, task_completion_confirmed:false, runtime_replaced:restarted, ...(restarted ? {error:"browser_handoff_interrupted"} : {}),
              handoff_id:handoff.id,summary:inFlight ? "A browser handoff interrupted this terminal call. Its exit status is unknown. Inspect the terminal before sending more input. " + browserSummary : browserSummary}};
        } else if (pending.kind === BOOTSTRAP_PROPOSAL_TOOL) {
          const proposalId = pending.evidence?.bootstrap_proposal_id;
          const clientId = pending.evidence?.tool_client_id;
          if (typeof proposalId !== "string" || typeof clientId !== "string") throw new InvocationError("bootstrap_proposal_reference_missing");
          const [stored] = await tx.select().from(bootstrapProposal).where(and(eq(bootstrapProposal.id, proposalId),
            eq(bootstrapProposal.invocationId, current.id), eq(bootstrapProposal.threadId, current.threadId),
            eq(bootstrapProposal.callId, pending.callId), eq(bootstrapProposal.createdByUserId, current.createdByUserId),
            sql`${bootstrapProposal.status} <> 'pending'`));
          if (!stored) throw new InvocationError("bootstrap_proposal_decision_missing");
          const approved = stored.status === "approved";
          answer = { clientId, createdAt: stored.createdAt, answeredAt: stored.decidedAt ?? stored.updatedAt,
            evidence: { bootstrap_proposal_id: proposalId, continuation_restored: true },
            payload: { tool: BOOTSTRAP_PROPOSAL_TOOL, call_id: pending.callId, kind: "existing_contact_review", ok: approved,
              proposal: serializeBootstrapProposal(stored),
              summary: approved ? "The user approved processing the reviewed contacts. Capture is complete; use the bootstrap receipt to check progress. Do not process them again."
                : "Existing-contact processing was not approved. Do not silently replace the review or start that work." } };
        } else if (pending.kind === AUTOMATION_PROPOSAL_TOOL) {
          const proposalId = pending.evidence?.automation_proposal_id;
          const clientId = pending.evidence?.tool_client_id;
          if (typeof proposalId !== "string" || typeof clientId !== "string") throw new InvocationError("automation_proposal_reference_missing");
          const [stored] = await tx.select().from(automationProposal).where(and(eq(automationProposal.id, proposalId),
            eq(automationProposal.invocationId, current.id), eq(automationProposal.threadId, current.threadId),
            eq(automationProposal.callId, pending.callId), eq(automationProposal.createdByUserId, current.createdByUserId),
            sql`${automationProposal.status} <> 'pending'`));
          if (!stored) throw new InvocationError("automation_proposal_decision_missing");
          const approved = stored.status === "approved";
          answer = { clientId, createdAt: stored.createdAt, answeredAt: stored.decidedAt ?? stored.updatedAt,
            evidence: { automation_proposal_id: proposalId, continuation_restored: true },
            payload: { tool: AUTOMATION_PROPOSAL_TOOL, call_id: pending.callId, kind: "automation_proposal", ok: approved,
              proposal: serializeAutomationProposal(stored),
              summary: approved ? "The user approved this automation revision. Activation is complete; do not activate it again."
                : "The automation proposal was not approved. Do not silently replace it or activate standing work." } };
        } else if (pending.kind === SOURCE_REQUEST_TOOL) {
          const requestId = pending.evidence?.data_source_request_id;
          const clientId = pending.evidence?.tool_client_id;
          if (typeof requestId !== "string" || typeof clientId !== "string") throw new InvocationError("source_request_reference_missing");
          const [stored] = await tx.select().from(sourceRequest).where(and(eq(sourceRequest.id, requestId),
            eq(sourceRequest.invocationId, current.id), eq(sourceRequest.threadId, current.threadId),
            eq(sourceRequest.callId, pending.callId), eq(sourceRequest.createdByUserId, current.createdByUserId),
            sql`${sourceRequest.status} <> 'pending'`));
          if (!stored) throw new InvocationError("source_request_answer_missing");
          const outcome = sourceRequestToolResult(stored);
          answer = { clientId, createdAt: stored.createdAt, answeredAt: stored.answeredAt ?? stored.updatedAt,
            evidence: { data_source_request_id: requestId, continuation_restored: true },
            payload: { tool: SOURCE_REQUEST_TOOL, call_id: pending.callId, kind: "source_access", ok: stored.status === "granted",
              request: serializeSourceRequest(stored), ...outcome, summary: String(outcome.next ?? "") } };
        } else if (pending.kind === APP_KEY_REQUEST_TOOL) {
          const requestId = pending.evidence?.data_access_request_id;
          const clientId = pending.evidence?.tool_client_id;
          if (typeof requestId !== "string" || typeof clientId !== "string") throw new InvocationError("app_data_reference_missing");
          const [stored] = await tx.select({ request: dataRequest, key: appKey }).from(dataRequest)
            .leftJoin(appKey, and(eq(appKey.requestId, dataRequest.id), eq(appKey.createdByUserId, current.createdByUserId)))
            .where(and(eq(dataRequest.id, requestId), eq(dataRequest.invocationId, current.id),
              eq(dataRequest.threadId, current.threadId), eq(dataRequest.callId, pending.callId),
              eq(dataRequest.createdByUserId, current.createdByUserId), sql`${dataRequest.status} <> 'pending'`));
          if (!stored) throw new InvocationError("app_data_decision_missing");
          const approved = stored.request.status === "approved" && !!stored.key && ["handoff_pending", "installed"].includes(stored.key.status);
          answer = { clientId, createdAt: stored.request.createdAt, answeredAt: stored.request.decidedAt ?? stored.request.updatedAt,
            evidence: { data_access_request_id: requestId, continuation_restored: true },
            payload: { tool: APP_KEY_REQUEST_TOOL, call_id: pending.callId, kind: "app_data_permission", ok: approved,
              request: serializeAppDataRequest(stored.request), key: stored.key ? serializeAppKey(stored.key) : null,
              summary: approved ? "App data access approved; finish backend setup using public request/key metadata. The credential is delivered only through the backend helper."
                : "App data access was not granted or is no longer usable. Do not silently create a replacement request." } };
        } else {
        const requestId = pending.evidence?.question_request_id;
        if (typeof requestId !== "string") throw new InvocationError("question_reference_missing");
        const [stored] = await tx.select().from(question).where(and(eq(question.questionRequestId, requestId),
          eq(question.threadId, current.threadId), eq(question.turnId, current.turnId),
          eq(question.createdByUserId, current.createdByUserId), eq(question.status, "answered"))).limit(1);
        if (!stored) throw new InvocationError("question_answer_missing");
        const request = parseStoredAskUserQuestionsRequest(stored.request);
        const response = validateAskUserQuestionsResponse(stored.clientResponse, request);
        const result = buildAskUserQuestionsToolResult(request, response, requestId);
        const execution = buildExecutedUserQuestionTool({ directive: { type: "tool_call", tool: "ask_user_questions", callId: pending.callId, request }, toolResult: result });
        answer = { payload: execution.payload, clientId: stored.clientId, createdAt: stored.createdAt,
          answeredAt: stored.answeredAt ?? new Date(), evidence: { question_request_id: requestId, continuation_restored: true } };
        }
        if (pending.evidence?.terminal_tool && pending.evidence.cli_request_id) {
          answer.payload.cli_request_id = pending.evidence.cli_request_id;
          answer.payload.terminal_outcome = "unknown";
          answer.payload.summary = String(answer.payload.summary) + " The terminal call was interrupted. Inspect it before continuing.";
          answer.evidence = { ...pending.evidence, ...answer.evidence };
        }
        const calls = await tx.select({ callId: llmCallTable.llmCallId, sequence: llmCallItemTable.sequence })
          .from(llmCallTable).innerJoin(llmCallItemTable, eq(llmCallItemTable.llmCallId, llmCallTable.llmCallId))
          .where(and(eq(llmCallTable.threadId, current.threadId), eq(llmCallTable.turnId, current.turnId),
            eq(llmCallTable.createdByUserId, current.createdByUserId), eq(llmCallItemTable.toolCallId, pending.callId),
            eq(llmCallItemTable.createdByUserId, current.createdByUserId),
            eq(llmCallItemTable.direction, "output"))).limit(2);
        if (calls.length !== 1) throw new InvocationError("question_provider_call_ambiguous");
        const call = calls[0];
        const items = await tx.select().from(llmCallItemTable).where(and(eq(llmCallItemTable.llmCallId, call.callId),
          eq(llmCallItemTable.threadId, current.threadId), eq(llmCallItemTable.createdByUserId, current.createdByUserId))).orderBy(asc(llmCallItemTable.sequence));
        let sequence = Math.max(-1, ...items.map(item => item.sequence)) + 1;
        const output = items.filter(item => item.direction === "output" && item.kind === "tool_use" && item.sequence >= call.sequence);
        for (const item of output) {
          const block = canonicalBlockFromLedgerItem(item);
          if (block?.type !== "tool_use") throw new InvocationError("continuation_tool_invalid");
          if (items.some(value => value.direction === "input" && value.toolCallId === block.id)) continue;
          const isQuestion = block.id === pending.callId;
          if (!isQuestion) {
            const [dispatched] = await tx.select({ id: action.id }).from(action)
              .where(and(eq(action.invocationId, current.id), eq(action.callId, block.id))).limit(1);
            if (dispatched) throw new InvocationError("continuation_action_ambiguous");
          }
          const userTakeover=pending.evidence?.browser_handoff_id && (pending.evidence.cli_request_id
            ? !pending.evidence.cli_terminal_in_flight : pending.kind!=="browser_request_handoff");
          const payload = isQuestion && !userTakeover ? answer.payload : deferredToolResult(block,
            pending.evidence?.browser_handoff_id ? "browser"
              : (pending.kind === AUTOMATION_PROPOSAL_TOOL || pending.kind === BOOTSTRAP_PROPOSAL_TOOL) ? "automation"
              : pending.kind === APP_KEY_REQUEST_TOOL || pending.kind === SOURCE_REQUEST_TOOL ? "permission" : "question", answer.payload.runtime_replaced === true);
          const content = JSON.stringify(payload);
          const finishedAt = isQuestion ? answer.answeredAt : new Date();
          const startedAt = isQuestion ? answer.createdAt : finishedAt;
          const [message] = await tx.insert(messageTable).values({
            clientId: isQuestion ? answer.clientId : generateMessageClientId(), threadId: current.threadId,
            role: "tool", displayRole: "Tool", content, createdByUserId: current.createdByUserId,
            metadata: { turn_id: current.turnId, invocation_id: current.id, continuation: true,
              llm_call_id: call.callId, call_id: block.id,
              started_at: startedAt.toISOString(), finished_at: finishedAt.toISOString(),
              duration_ms: Math.max(0, finishedAt.getTime() - startedAt.getTime()), duration_source: "service_wall_clock",
              model: current.model, reasoning_effort: current.reasoningEffort },
          }).returning();
          await tx.insert(llmCallItemTable).values({ llmCallItemId: ulid(), llmCallId: call.callId,
            threadId: current.threadId, direction: "input", role: "user", kind: "tool_result", sequence: sequence++,
            toolCallId: block.id, text: content, canonicalPayload: { type: "tool_result", tool_use_id: block.id, content },
            providerPayload: payload, visibility: "tool", messageId: message.messageId, createdByUserId: current.createdByUserId });
          messages.push(message);
        }
        await tx.update(action).set({ status: "completed", completedAt: sql`clock_timestamp()`,
          evidence: answer.evidence }).where(eq(action.id, pending.id));
      }
      return messages;
    });
  }

  async expireQueued(ownerFilter?: string) {
    return invocationTimingTransaction(this.database, async tx => {
      const rows = await tx.select({ id: inv.id }).from(inv).where(and(
        sql`${inv.status} in ('pending','retry_wait','waiting_for_machine','waiting_for_model')`,
        sql`${inv.latestStartAt} <= clock_timestamp()`,
        sql`not exists (select 1 from agent_invocation_action a where a.invocation_id = agent_invocation.id and a.status = 'waiting_for_user')`,
        ownerFilter ? eq(inv.createdByUserId, ownerFilter) : undefined,
      )).for("update", { skipLocked: true }).limit(100);
      for (const row of rows) {
        const [timed] = await tx.update(inv).set({ ...settleWorkTiming(), status: "expired", reservesThread: false, outcomeCode: "latest_start_elapsed", updatedAt: sql`clock_timestamp()` })
          .where(eq(inv.id, row.id)).returning();
        recordSettledTiming(tx, timed);
        await this.deliverWaitsFor(tx, timed);
      }
      return rows.length;
    });
  }

  async recoverExpired(ownerFilter?: string) {
    return invocationTimingTransaction(this.database, async tx => {
      const ended = await tx.select({id:inv.id}).from(inv).where(and(
        sql`${inv.status} in ('waiting_for_user','waiting_for_machine','waiting_for_model','retry_wait')`,
        sql`exists (select 1 from agent_invocation_action a where a.invocation_id=agent_invocation.id
          and a.status='waiting_for_user' and a.evidence ? 'browser_handoff_id')`,
        ownerFilter ? eq(inv.createdByUserId,ownerFilter) : undefined,
        sql`exists (select 1 from browser_handoff h join browser_session s on s.id=h.session_id
          join thread t on t.thread_id=h.thread_id join bud b on b.bud_id=h.bud_id
          left join browser_resource r on r.id=s.browser_id
          where h.invocation_id=agent_invocation.id and h.created_by_user_id=agent_invocation.created_by_user_id
          and h.status in ('pending','returned','canceled') and (h.status='canceled' or s.closed_at is not null or s.desired_state='closed'
            or t.deleted_at is not null or r.id is null or r.retired_at is not null
            or not exists (select 1 from bud_machine g join machine m on m.machine_id=g.machine_id
              where g.machine_id=s.machine_id and g.bud_id=h.bud_id and g.created_by_user_id=h.created_by_user_id
                and m.created_by_user_id=h.created_by_user_id and m.deleted_at is null
                and (g.is_default or not exists (select 1 from agent_invocation_action ca where ca.invocation_id=h.invocation_id
                  and ca.call_id=h.call_id and ca.evidence ? 'cli_request_id')))
            or t.created_by_user_id is distinct from h.created_by_user_id
            or b.created_by_user_id is distinct from h.created_by_user_id))`
      )).for("update",{skipLocked:true}).limit(100);
      for (const row of ended) {
        await tx.update(browserHandoff).set({status:"canceled",resolvedAt:sql`clock_timestamp()`})
          .where(and(eq(browserHandoff.invocationId,row.id),eq(browserHandoff.status,"pending")));
        const [timed] = await tx.update(inv).set({...settleWorkTiming(),status:"canceled",reservesThread:false,outcomeCode:"browser_session_ended",
          fence:sql`${inv.fence}+1`,workerId:null,leaseExpiresAt:null,updatedAt:sql`clock_timestamp()`}).where(eq(inv.id,row.id)).returning();
        recordSettledTiming(tx, timed);
        await this.deliverWaitsFor(tx, timed);
      }
      const rows = await tx.select().from(inv).where(and(sql`${inv.status} in ('leased','running')`,
        sql`${inv.leaseExpiresAt} <= clock_timestamp()`, ownerFilter ? eq(inv.createdByUserId, ownerFilter) : undefined))
        .for("update", { skipLocked: true }).limit(100);
      for (const row of rows) {
        const [continuation] = await tx.select({ id: action.id }).from(action)
          .where(and(eq(action.invocationId, row.id), eq(action.status, "waiting_for_user"))).limit(1);
        if(row.cancelRequestedAt || row.status==='running')await tx.update(browserHandoff)
          .set({status:'canceled',resolvedAt:sql`clock_timestamp()`})
          .where(and(eq(browserHandoff.invocationId,row.id),eq(browserHandoff.status,'pending')));
        // A run that lost its lease before any model call, message or tool
        // intent has nothing to review: replaying it repeats no effect. It is
        // replayed once, keeping its place in the thread; a second loss in a
        // row goes to review, so a run that kills its worker cannot loop.
        const untouched = row.status === "running" && !row.cancelRequestedAt
          && row.outcomeCode !== "untouched_lease_expired" && !await this.hasRecordedWork(tx, row);
        const [timed] = await tx.update(inv).set({
          ...(row.status === "running" ? invalidateWorkTiming() : settleWorkTiming()),
          reservesThread: !row.cancelRequestedAt && (row.status === "running" || Boolean(continuation) && !await this.hasBrowserWait(tx,row.id)),
          status: row.cancelRequestedAt ? "canceled" : row.status === "leased" || untouched ? "retry_wait" : "needs_review",
          outcomeCode: row.cancelRequestedAt ? "user_canceled" : row.status === "leased" ? "preflight_lease_expired"
            : untouched ? "untouched_lease_expired" : "execution_lease_expired",
          fence: sql`${inv.fence} + 1`, workerId: null, leaseExpiresAt: null,
          // The delay lets a stalled executor in this process observe its lost fence first.
          nextAttemptAt: untouched ? sql`clock_timestamp() + interval '15 seconds'` : sql`clock_timestamp()`,
          updatedAt: sql`clock_timestamp()` }).where(eq(inv.id, row.id)).returning();
        recordSettledTiming(tx, timed);
        await this.deliverWaitsFor(tx, timed);
      }
      return rows.length;
    });
  }
}
