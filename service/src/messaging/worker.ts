import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { agentInvocationTable as inv, budTable, threadTable, messageTable, messagingConnectionTable as connections,
  messagingDeliveryTable as deliveries, dataOwnerStateTable as owners } from "../db/schema.js";
import { MessagingError } from "./config.js";
import { resolveMessagingThread } from "./routing.js";
import { MessagingService, messagingService, hashMessagingValue, equalMessagingSecret, messagingThreadUrl, lockInitiativeGoogleGrant } from "./service.js";
import { SendblueError, SendblueProvider, type SendblueStatus, type SendblueWebhook } from "./sendblue.js";
import { authorizeNotificationInvocation } from "../initiative/repository.js";
import { InvocationError } from "../agent/invocation-repository.js";
import { DataRequestError } from "../personal-data/contracts.js";
import { GoogleError } from "../google/config.js";
import { loadNotificationPreferences, notificationPreferenceVersion } from "../initiative/preferences.js";

type StatusEvent = Extract<SendblueWebhook, { kind: "status" }>;
const waitingStatuses = ["waiting_for_user", "needs_review", "waiting_for_model", "waiting_for_machine", "failed"] as const;
function waitingNoticeState(invocation: Pick<typeof inv.$inferSelect, "origin" | "status" | "outcomeCode" | "cancelRequestedAt">) {
  if (invocation.origin !== "human" || invocation.cancelRequestedAt) return null;
  if (invocation.status === "succeeded") return invocation.outcomeCode === "waiting_for_threads" ? "waiting_for_threads" : null;
  return waitingStatuses.find(status => status === invocation.status) ?? null;
}
export function deliveryStatus(status: SendblueStatus) {
  if (status === "READ") return "read";
  if (status === "DELIVERED") return "delivered";
  if (status === "ERROR" || status === "DECLINED") return "failed";
  return "sent";
}
export function advanceDeliveryStatus(current: string, incoming: string) {
  if (current === "canceled" || current === "received" || current === "read") return current;
  if (current === "delivered") return incoming === "read" ? "read" : current;
  if (current === "failed" && incoming === "sent") return current;
  return incoming;
}

export class MessagingWorker {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = true;
  constructor(readonly service: MessagingService = messagingService,
    private readonly provider?: Pick<SendblueProvider, "sendText">,
    private readonly report: (code: string) => void = () => {}) {}

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    const tick = () => {
      if (this.running || this.stopped) return;
      this.running = this.drain().catch(() => this.report("imessage_worker_failed")).finally(() => { this.running = undefined; });
    };
    this.timer = setInterval(tick, 2000); this.timer.unref(); tick();
  }
  async stop() { this.stopped = true; clearInterval(this.timer); await this.running; }

  async drain() {
    const cfg = this.service.getConfig();
    if (!cfg) return;
    const database = this.service.database;
    // A process may have died after the provider accepted a send. Never resend it blindly.
    await database.update(deliveries).set({ status: "unknown", errorCode: "send_outcome_unknown", updatedAt: new Date() })
      .where(and(eq(deliveries.status, "sending"), sql`${deliveries.startedAt} < now() - interval '60 seconds'`));
    await this.queueWaitingNotices();
    // Known blocked successors must not fill the bounded batch ahead of other
    // connections. Ready successors remain eligible to drain in the same batch.
    const candidates = await database.select({ id: deliveries.id, connectionId: deliveries.connectionId,
      owner: deliveries.createdByUserId, sourceKey: deliveries.sourceKey, invocationId: deliveries.invocationId }).from(deliveries)
      .where(and(eq(deliveries.direction, "outbound"), eq(deliveries.status, "pending"),
        sql`(${deliveries.attempts} = 0 or ${deliveries.updatedAt} < now() - interval '15 seconds')`,
        sql`not exists (select 1 from ${deliveries} blocker
          where blocker.connection_id = ${deliveries.connectionId} and blocker.direction = 'outbound'
            and (blocker.status = 'sending' or (blocker.status = 'pending' and blocker.attempts > 0
              and blocker.updated_at >= now() - interval '15 seconds'
              and (blocker.created_at, blocker.id) < (${deliveries.createdAt}, ${deliveries.id}))))`))
      .orderBy(asc(deliveries.createdAt), asc(deliveries.id)).limit(20);
    for (const candidate of candidates) {
      const token = randomBytes(32).toString("hex");
      const claimed = await database.transaction(async tx => {
        if (candidate.sourceKey.startsWith("initiative:")) {
          await tx.select().from(owners).where(eq(owners.createdByUserId, candidate.owner)).for("update");
          if (candidate.invocationId) await lockInitiativeGoogleGrant(tx, candidate.owner, candidate.invocationId);
        }
        const [connection] = await tx.select().from(connections).where(eq(connections.id, candidate.connectionId)).for("no key update").limit(1);
        const [row] = await tx.select().from(deliveries).where(and(eq(deliveries.id, candidate.id), eq(deliveries.status, "pending"))).for("no key update").limit(1);
        if (!row || !connection) return null;
        if (row.attempts > 0 && row.updatedAt.getTime() > Date.now() - 15_000) return null;
        if (row.invocationId && row.sourceKey === `initiative:${row.invocationId}`) {
          try {
            await authorizeNotificationInvocation(tx, row.createdByUserId, row.invocationId, connection.id, row.threadId);
            const [origin] = await tx.select().from(inv).where(and(eq(inv.id, row.invocationId),
              eq(inv.createdByUserId, row.createdByUserId), eq(inv.turnId, row.turnId ?? ""))).limit(1);
            if (!origin || origin.origin !== "automation" || origin.cancelRequestedAt || !["running", "succeeded"].includes(origin.status))
              throw new MessagingError("initiative_authority_lost");
            const [message] = await tx.select({ metadata: messageTable.metadata }).from(messageTable).where(and(
              eq(messageTable.messageId, row.messageId), eq(messageTable.createdByUserId, row.createdByUserId),
              eq(messageTable.threadId, row.threadId))).limit(1);
            const snapshot = message?.metadata.initiative_source as Record<string, unknown> | undefined;
            if (snapshot?.preference_version !== notificationPreferenceVersion(await loadNotificationPreferences(row.createdByUserId, tx))) {
              await tx.update(deliveries).set({ status: "canceled", errorCode: "initiative_preferences_changed", updatedAt: new Date() })
                .where(eq(deliveries.id, row.id));
              return null;
            }
          } catch (error) {
            if (!(error instanceof MessagingError || error instanceof InvocationError || error instanceof DataRequestError || error instanceof GoogleError)) throw error;
            await tx.update(deliveries).set({ status: "canceled", errorCode: "initiative_authority_lost", updatedAt: new Date() }).where(eq(deliveries.id, row.id));
            return null;
          }
        } else if (row.invocationId) {
          const [origin] = await tx.select({ origin: inv.origin, status: inv.status, cancelRequestedAt: inv.cancelRequestedAt }).from(inv)
            .where(and(eq(inv.id, row.invocationId), eq(inv.createdByUserId, row.createdByUserId),
              eq(inv.threadId, row.threadId), eq(inv.turnId, row.turnId ?? ""))).limit(1);
          if (!origin || origin.origin !== "human" || origin.cancelRequestedAt || origin.status === "canceled") {
            await tx.update(deliveries).set({ status: "canceled", errorCode: "invocation_canceled", updatedAt: new Date() }).where(eq(deliveries.id, row.id));
            return null;
          }
        }
        if (row.sourceKey.startsWith("waiting:") && row.invocationId) {
          const [current] = await tx.select().from(inv).where(and(eq(inv.id, row.invocationId),
            eq(inv.threadId, row.threadId), eq(inv.createdByUserId, row.createdByUserId))).limit(1);
          if (!current || row.sourceKey !== `waiting:${row.invocationId}:${waitingNoticeState(current)}`) {
            await tx.update(deliveries).set({ status: "canceled", errorCode: "notice_superseded", updatedAt: new Date() }).where(eq(deliveries.id, row.id));
            return null;
          }
        }
        let authorized = connection.status === "connected" && connection.createdByUserId === row.createdByUserId &&
          connection.threadId === row.threadId && connection.fromNumber === cfg.fromNumber &&
          row.fromNumber === connection.fromNumber && row.toNumber === connection.phoneNumber;
        try { await resolveMessagingThread(tx, row.createdByUserId, row.threadId); }
        catch (error) { if (!(error instanceof MessagingError)) throw error; authorized = false; }
        if (!authorized) {
          await tx.update(deliveries).set({ status: "canceled", errorCode: "imessage_disconnected", updatedAt: new Date() }).where(eq(deliveries.id, row.id));
          return null;
        }
        const [earlier] = await tx.select({ id: deliveries.id }).from(deliveries).where(and(
          eq(deliveries.connectionId, connection.id), eq(deliveries.direction, "outbound"),
          sql`(${deliveries.status} = 'sending' or (${deliveries.status} = 'pending' and (${deliveries.createdAt}, ${deliveries.id}) < (${row.createdAt}, ${row.id})))`)).limit(1);
        if (earlier) return null;
        const [claimedRow] = await tx.update(deliveries).set({ status: "sending", callbackTokenHash: hashMessagingValue(token),
          startedAt: new Date(), attempts: sql`${deliveries.attempts} + 1`, errorCode: null, updatedAt: new Date() }).where(eq(deliveries.id, row.id)).returning();
        return claimedRow;
      });
      if (!claimed) continue;
      const transport = this.provider ?? new SendblueProvider(cfg);
      try {
        const result = await transport.sendText({ to: claimed.toNumber, text: claimed.text, idempotencyKey: claimed.id,
          statusCallbackUrl: new URL(`/api/imessage/sendblue/status/${claimed.id}/${token}`, cfg.publicBaseUrl).href });
        await this.recordStatus({ kind: "status", messageId: result.messageId, status: result.status,
          from: claimed.fromNumber, to: claimed.toNumber, service: result.service, updatedAt: null }, { id: claimed.id, token });
      } catch (error) {
        const known = error instanceof SendblueError && error.outcome === "not_sent";
        const retry = known && error.retryable && claimed.attempts < 3;
        // A callback may have won the race: never overwrite its positive result.
        await database.update(deliveries).set({ status: retry ? "pending" : known ? "failed" : "unknown",
          errorCode: known ? "provider_rejected" : "send_outcome_unknown", updatedAt: new Date() })
          .where(and(eq(deliveries.id, claimed.id), eq(deliveries.status, "sending")));
      }
    }
  }

  async recordStatus(event: StatusEvent, receipt?: { id: string; token: string }) {
    return this.service.database.transaction(async tx => {
      const [row] = await tx.select().from(deliveries).where(receipt ? eq(deliveries.id, receipt.id)
        : eq(deliveries.providerMessageId, event.messageId)).for("no key update").limit(1);
      if (!row || row.direction !== "outbound" || row.fromNumber !== event.from || row.toNumber !== event.to ||
        (receipt && !equalMessagingSecret(receipt.token, row.callbackTokenHash)) ||
        (row.providerMessageId && row.providerMessageId !== event.messageId) || !row.startedAt) return { ignored: true };
      const status = advanceDeliveryStatus(row.status, deliveryStatus(event.status));
      await tx.update(deliveries).set({ providerMessageId: event.messageId, status,
        errorCode: status === "failed" ? "provider_rejected" : null, updatedAt: new Date() }).where(eq(deliveries.id, row.id));
      return { accepted: true };
    });
  }

  /** Structured consent remains in authenticated Bud; text is never an implicit approval. */
  async queueWaitingNotices() {
    const cfg = this.service.getConfig(); if (!cfg) return;
    const noticeState = sql`case when ${inv.status} = 'succeeded' then ${inv.outcomeCode} else ${inv.status} end`;
    const rows = await this.service.database.select({ invocation: inv, metadata: messageTable.metadata, connection: connections }).from(inv)
      .innerJoin(threadTable, and(eq(threadTable.threadId, inv.threadId),
        eq(threadTable.createdByUserId, inv.createdByUserId), isNull(threadTable.deletedAt)))
      .innerJoin(budTable, and(eq(budTable.budId, threadTable.budId), eq(budTable.createdByUserId, inv.createdByUserId), isNull(budTable.deletedAt)))
      .innerJoin(messageTable, and(eq(messageTable.messageId, inv.inputMessageId), eq(messageTable.createdByUserId, inv.createdByUserId)))
      .innerJoin(connections, and(eq(connections.threadId, inv.threadId), eq(connections.createdByUserId, inv.createdByUserId),
        eq(connections.status, "connected"), eq(connections.fromNumber, cfg.fromNumber)))
      .where(and(eq(inv.origin, "human"), isNull(inv.cancelRequestedAt), or(inArray(inv.status, waitingStatuses),
        and(eq(inv.status, "succeeded"), eq(inv.outcomeCode, "waiting_for_threads"))),
        sql`${messageTable.metadata}->>'channel' = 'imessage'`, sql`${messageTable.metadata}->>'messaging_connection_id' = ${connections.id}`,
        sql`(${inv.status} <> 'failed' or not exists (select 1 from ${deliveries} where ${deliveries.invocationId} = ${inv.id} and ${deliveries.sourceKey} like 'final:%'))`,
        sql`not exists (select 1 from ${deliveries} where ${deliveries.sourceKey} = 'waiting:' || ${inv.id} || ':' || ${noticeState})`))
      .orderBy(asc(inv.createdAt), asc(inv.id)).limit(50);
    for (const row of rows) {
      await this.service.database.transaction(async tx => {
        let connection;
        try { connection = await this.service.ownedConnection(tx, row.invocation.createdByUserId, row.invocation.threadId); }
        catch (error) { if (error instanceof MessagingError) return; throw error; }
        if (connection.id !== row.connection.id) return;
        const [current] = await tx.select().from(inv).where(and(eq(inv.id, row.invocation.id),
          eq(inv.createdByUserId, connection.createdByUserId), eq(inv.threadId, connection.threadId))).limit(1);
        const state = current && waitingNoticeState(current);
        if (!state || state !== waitingNoticeState(row.invocation)) return;
        const { thread } = await resolveMessagingThread(tx, connection.createdByUserId, connection.threadId);
        const text = state === "waiting_for_user" ? "I need your input or approval in Bud to continue."
          : state === "needs_review" ? "This task needs review in Bud before it can continue."
          : state === "failed" ? "I couldn’t finish that request. Open Bud to check the task before trying again."
          : state === "waiting_for_threads" ? "Bud is working in another chat. Follow the results in Bud:"
          : "I’m waiting for the selected model or computer to become available. You can check this conversation in Bud.";
        await this.service.createOutgoing(tx, connection, { text: `${text}\n${messagingThreadUrl(thread.budId, thread.threadId)}`,
          sourceKey: `waiting:${row.invocation.id}:${state}`, kind: "waiting", turnId: row.invocation.turnId, invocationId: row.invocation.id });
      });
    }
  }
}
