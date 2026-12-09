import { db, type Database } from "../db/client.js";
import { and, eq, isNull, sql } from "drizzle-orm";
import { agentInvocationTable as inv, dataOwnerStateTable as owners } from "../db/schema.js";
import type { Invocation } from "../agent/invocation-repository.js";
import { InvocationError } from "../agent/invocation-repository.js";
import type { AgentExecutionHooks, AgentTurnOutcome } from "../agent/execution-lifecycle.js";
import { prepareGoogleImportanceInput } from "../google/importance-input.js";
import { MessagingError } from "../messaging/config.js";
import { messagingService, type MessagingService } from "../messaging/service.js";
import { loadNotificationExecution, authorizeNotificationInvocation, recordInitiativeDecision } from "./repository.js";
import { loadInitiativeContext, initiativeContextVersion, notificationContextOptions } from "./context.js";
import { judgeInitiative, type InitiativeJudgment } from "./judge.js";

export class InitiativeExecutor {
  constructor(readonly database: Database = db, readonly messaging: Pick<MessagingService, "queueInitiative"> = messagingService,
    private readonly judge = judgeInitiative, private readonly now = () => new Date()) {}

  async handles(invocation: Invocation): Promise<boolean> {
    return invocation.origin === "automation" && Boolean(await loadNotificationExecution(invocation, this.database));
  }

  async execute(invocation: Invocation, signal: AbortSignal, hooks: AgentExecutionHooks): Promise<AgentTurnOutcome> {
    await hooks.checkpoint(); signal.throwIfAborted();
    const execution = await loadNotificationExecution(invocation, this.database);
    if (!execution) throw new InvocationError("initiative_authority_lost");
    const now = this.now(), item = execution.item;
    const contextOptions = notificationContextOptions(execution);
    const context = await loadInitiativeContext(invocation.createdByUserId, contextOptions, this.database);
    let judgment: InitiativeJudgment;
    if (item && item.kind !== "conversation") {
      const prepared = prepareGoogleImportanceInput({ service: item.kind, accountEmail: item.accountEmail ?? "",
        current: item.evidence, previous: item.previous ?? undefined, change: item.change, observedAt: now });
      judgment = prepared.status === "ready" ? await this.judge({ instruction: execution.definition.instruction,
        source: "google", evidence: prepared.input as unknown as Record<string, unknown>, google: prepared.input, context, now },
      { model: invocation.model, signal, owner: invocation.createdByUserId, threadId: invocation.threadId })
        : { decision: "skip", reason: `google_evidence_${prepared.reason}` };
    } else {
      judgment = await this.judge({ instruction: execution.definition.instruction,
        source: item ? "conversation" : "schedule", evidence: item?.evidence ?? { scheduled_reminder: execution.definition.instruction }, context, now },
      { model: invocation.model, signal, owner: invocation.createdByUserId, threadId: invocation.threadId });
    }
    await hooks.checkpoint(); signal.throwIfAborted();
    if (judgment.decision === "send") {
      try {
        await this.messaging.queueInitiative({ owner: invocation.createdByUserId, invocationId: invocation.id,
          invocationFence: invocation.fence, workerId: invocation.workerId!, connectionId: execution.notification.connection_id,
          threadId: execution.notification.thread_id, text: judgment.text, reason: judgment.reason,
          contextVersion: initiativeContextVersion(context) });
        return { status: "succeeded", reason: "initiative_sent" };
      } catch (error) {
        if (!(error instanceof MessagingError) || error.code !== "initiative_context_changed") throw error;
        judgment = { decision: "unavailable", reason: "conversation_changed_during_evaluation" };
      }
    }
    if (judgment.decision === "unavailable" && !item) throw new InvocationError("initiative_evaluation_unavailable");
    // The evidence is immutable. Bounded reconsideration avoids repeatedly
    // spending on a missing provider or endlessly moving the same reminder.
    // A genuinely newer source revision is independent work, not a cooldown.
    if ((judgment.decision === "unavailable" || judgment.decision === "defer") && execution.initiativeAttempt >= 3) {
      judgment = { decision: "skip", reason: "evaluation_reconsideration_limit" };
    }
    const decision = judgment.decision === "unavailable"
      ? { decision: "defer" as const, reason: judgment.reason, deferUntil: new Date(now.getTime() + 60_000) }
      : judgment.decision === "defer" ? { decision: "defer" as const, reason: judgment.reason, deferUntil: new Date(judgment.defer_until) }
        : { decision: "skip" as const, reason: judgment.reason };
    await this.database.transaction(async tx => {
      await tx.select().from(owners).where(eq(owners.createdByUserId, invocation.createdByUserId)).for("update");
      const [currentLease] = await tx.select({ id: inv.id }).from(inv).where(and(eq(inv.id, invocation.id),
        eq(inv.createdByUserId, invocation.createdByUserId), eq(inv.origin, "automation"), eq(inv.status, "running"),
        eq(inv.fence, invocation.fence), eq(inv.workerId, invocation.workerId ?? ""), isNull(inv.cancelRequestedAt)))
        .for("update").limit(1);
      const [lease] = currentLease ? await tx.select({ valid: sql<boolean>`${inv.leaseExpiresAt} > clock_timestamp()` })
        .from(inv).where(eq(inv.id, invocation.id)).limit(1) : [];
      if (!lease?.valid) throw new InvocationError("initiative_authority_lost");
      const current = await authorizeNotificationInvocation(tx, invocation.createdByUserId, invocation.id,
        execution.notification.connection_id, execution.notification.thread_id);
      await recordInitiativeDecision(tx, current, decision);
    });
    return { status: "succeeded", reason: decision.decision === "defer" ? "initiative_deferred" : "initiative_skipped" };
  }
}

export const initiativeExecutor = new InitiativeExecutor();
