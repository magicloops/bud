import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import { generateMessageClientId } from "../db/message-client-id.js";
import { agentInvocationTable as inv, budTable, messageTable,
  messagingConnectionTable as connections, messagingDeliveryTable as deliveries, threadTable } from "../db/schema.js";
import type { BudId, MachineId } from "../db/schema.js";
import { recordThreadAttentionMetadata, recordThreadMessageMetadata } from "../db/thread-metadata.js";
import { invocationTimingTransaction } from "../agent/invocation-timing.js";
import { config } from "../config.js";
import { daemonTransportRouter } from "../transport/composite-daemon-router.js";
import { getDefaultMachineForThread } from "../machines/grants.js";
import { insertThread } from "../routes/threads/creation-repository.js";
import { MessagingError, messagingConfig, type MessagingConfig, phoneNumberPattern } from "./config.js";
import { admitMessagingText, resolveMessagingBinding, resolveMessagingThread, type MessagingTransaction } from "./routing.js";
import type { SendblueWebhook } from "./sendblue.js";
import { authorizeNotificationInvocation, recordInitiativeDecision } from "../initiative/repository.js";
import { initiativeContextVersion, loadInitiativeContext, notificationContextOptions } from "../initiative/context.js";
import { notificationPreferenceVersion } from "../initiative/preferences.js";
import { dataOwnerStateTable as owners, automationDeliveryTable, initiativeItemTable,
  initiativeSourceTable, googleConnectionTable } from "../db/schema.js";

type Connection = typeof connections.$inferSelect;
type Inbound = Extract<SendblueWebhook, { kind: "message" }>;
export const hashMessagingValue = (value: string) => createHash("sha256").update(value).digest("hex");
export function equalMessagingSecret(value: string, expectedHash: string | null) {
  return Boolean(expectedHash && timingSafeEqual(Buffer.from(hashMessagingValue(value)), Buffer.from(expectedHash)));
}
export function messagingThreadUrl(budId: string, threadId: string) {
  return new URL(`/${encodeURIComponent(budId)}/${encodeURIComponent(threadId)}`, config.appBaseUrl).href;
}
export function deliveryText(text: string, url: string) {
  const trimmed = text.trim();
  return trimmed.length <= 4000 ? trimmed : `${trimmed.slice(0, Math.max(0, 3900 - url.length))}\n\nContinued in Bud: ${url}`;
}
function serializeConnection(connection: Connection, budId: string, threadDeleted = false) {
  return { connection_id: connection.id, status: connection.status, phone_number: connection.phoneNumber,
    thread_id: connection.threadId, thread_deleted: threadDeleted, bud_id: budId, verified_at: connection.verifiedAt?.toISOString() ?? null,
    expires_at: connection.expiresAt?.toISOString() ?? null };
}

/** Hold the selected grant stable between the final authorization read and
 * enqueue/dispatch claim. Google grant mutations use this same row lock. */
export async function lockInitiativeGoogleGrant(tx: MessagingTransaction, owner: string, invocationId: string) {
  await tx.select({ id: googleConnectionTable.id }).from(automationDeliveryTable)
    .innerJoin(initiativeItemTable, and(eq(initiativeItemTable.id, automationDeliveryTable.initiativeItemId),
      eq(initiativeItemTable.createdByUserId, owner)))
    .innerJoin(initiativeSourceTable, and(eq(initiativeSourceTable.id, initiativeItemTable.sourceId), eq(initiativeSourceTable.createdByUserId, owner)))
    .innerJoin(googleConnectionTable, and(eq(googleConnectionTable.id, initiativeSourceTable.connectionId), eq(googleConnectionTable.createdByUserId, owner)))
    .where(and(eq(automationDeliveryTable.invocationId, invocationId), eq(automationDeliveryTable.createdByUserId, owner)))
    .for("share", { of: googleConnectionTable });
}

export class MessagingService {
  constructor(readonly database: Database = db, readonly getConfig: () => MessagingConfig | null = messagingConfig,
    readonly isMachineOnline: (machineId: MachineId) => boolean = machineId => daemonTransportRouter.isMachineOnline(machineId)) {}

  async inventory(owner: string) {
    const cfg = this.getConfig();
    const buds = await this.database.select({ bud_id: budTable.budId, name: budTable.name })
      .from(budTable).where(and(eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt))).orderBy(asc(budTable.createdAt));
    const [row] = await this.database.select({ connection: connections, budId: threadTable.budId, deletedAt: threadTable.deletedAt }).from(connections)
      .innerJoin(threadTable, and(eq(threadTable.threadId, connections.threadId), eq(threadTable.createdByUserId, owner)))
      .innerJoin(budTable, and(eq(budTable.budId, threadTable.budId), eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt)))
      .where(and(eq(connections.createdByUserId, owner), inArray(connections.status, ["pending", "connected"]))).limit(1);
    const recent = row ? await this.database.select({ delivery_id: deliveries.id, status: deliveries.status,
      error_code: deliveries.errorCode, created_at: deliveries.createdAt }).from(deliveries)
      .where(and(eq(deliveries.createdByUserId, owner), eq(deliveries.connectionId, row.connection.id), eq(deliveries.direction, "outbound")))
      .orderBy(desc(deliveries.createdAt), desc(deliveries.id)).limit(10) : [];
    return { configured: Boolean(cfg), available: Boolean(cfg), buds: buds.map(bud => ({ bud_id: bud.bud_id, label: bud.name })),
      connection: row ? serializeConnection(row.connection, row.budId, Boolean(row.deletedAt)) : null, deliveries: recent };
  }

  async begin(owner: string, budId: BudId, phone: string) {
    const cfg = this.getConfig();
    if (!cfg) throw new MessagingError("imessage_unavailable");
    if (!phoneNumberPattern.test(phone) || phone === cfg.fromNumber) throw new MessagingError("imessage_invalid_phone");
    return this.database.transaction(async tx => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`imessage-owner:${owner}`}, 0))`);
      const [bud] = await tx.select().from(budTable).where(and(eq(budTable.budId, budId), eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt))).for("share").limit(1);
      if (!bud) throw new MessagingError("imessage_not_found");
      await tx.update(connections).set({ status: "disconnected", challengeHash: null, expiresAt: null, updatedAt: new Date() })
        .where(and(eq(connections.createdByUserId, owner), eq(connections.status, "pending"), sql`${connections.expiresAt} <= clock_timestamp()`));
      const [active] = await tx.select().from(connections).where(and(eq(connections.createdByUserId, owner), inArray(connections.status, ["pending", "connected"]))).limit(1);
      if (active) {
        try { await resolveMessagingBinding(tx, owner, active.threadId); }
        catch (error) {
          if (!(error instanceof MessagingError)) throw error;
          await this.disconnectInTransaction(tx, active);
          active.status = "disconnected";
        }
        if (active.status !== "disconnected") throw new MessagingError("imessage_connection_exists");
      }
      // Reconnecting the same account to the same Bud preserves its conversation.
      const [prior] = await tx.select({ thread: threadTable }).from(connections).innerJoin(threadTable,
        and(eq(threadTable.threadId, connections.threadId), eq(threadTable.createdByUserId, owner),
          eq(threadTable.budId, budId), isNull(threadTable.deletedAt)))
        .where(eq(connections.createdByUserId, owner)).orderBy(desc(connections.createdAt)).limit(1);
      const thread = prior?.thread ?? await insertThread(tx, { budId, title: "Text Bud",
        owner, modelId: null, reasoningEffort: null });
      const code = randomBytes(16).toString("hex");
      const expiresAt = new Date(Date.now() + 10 * 60_000);
      const [connection] = await tx.insert(connections).values({ id: ulid(), threadId: thread.threadId,
        fromNumber: cfg.fromNumber, phoneNumber: phone, status: "pending", challengeHash: hashMessagingValue(code),
        expiresAt, createdByUserId: owner, tenantId: bud.tenantId }).returning();
      return { connection: serializeConnection(connection, budId), number: cfg.fromNumber, code,
        message: `BUD ${code}`, expires_at: expiresAt.toISOString() };
    });
  }

  async disconnect(owner: string) {
    await this.database.transaction(async tx => {
      const rows = await tx.select().from(connections).where(and(eq(connections.createdByUserId, owner),
        inArray(connections.status, ["pending", "connected"]))).for("no key update");
      for (const row of rows) await this.disconnectInTransaction(tx, row);
    });
  }

  private async disconnectInTransaction(tx: MessagingTransaction, connection: Connection) {
    await tx.update(connections).set({ status: "disconnected", challengeHash: null, expiresAt: null, updatedAt: new Date() }).where(eq(connections.id, connection.id));
    await tx.update(deliveries).set({ status: "canceled", errorCode: "imessage_disconnected", updatedAt: new Date() })
      .where(and(eq(deliveries.connectionId, connection.id), eq(deliveries.status, "pending")));
  }

  async receive(event: Inbound) {
    const cfg = this.getConfig();
    if (!cfg || event.to !== cfg.fromNumber || !phoneNumberPattern.test(event.from) || event.from === event.to) return { ignored: true };
    return invocationTimingTransaction(this.database, async tx => {
      // Same physical address is serialized for verification, STOP and admission.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`imessage-address:${event.to}:${event.from}`}, 0))`);
      const challenge = /^BUD ([a-f0-9]{32})$/i.exec(event.text.trim());
      if (challenge) {
        const [connection] = await tx.select().from(connections).where(and(eq(connections.fromNumber, event.to),
          eq(connections.phoneNumber, event.from), eq(connections.status, "pending"),
          eq(connections.challengeHash, hashMessagingValue(challenge[1].toLowerCase())), sql`${connections.expiresAt} > clock_timestamp()`)).for("no key update").limit(1);
        if (!connection) return { ignored: true };
        await resolveMessagingThread(tx, connection.createdByUserId, connection.threadId);
        const [occupied] = await tx.select({ id: connections.id }).from(connections).where(and(eq(connections.fromNumber, event.to),
          eq(connections.phoneNumber, event.from), eq(connections.status, "connected"))).limit(1);
        if (occupied) return { ignored: true };
        const [verified] = await tx.update(connections).set({ status: "connected", verifiedAt: new Date(), challengeHash: null, expiresAt: null, updatedAt: new Date() })
          .where(and(eq(connections.id, connection.id), sql`${connections.expiresAt} > clock_timestamp()`)).returning({ id: connections.id });
        if (!verified) return { ignored: true };
        await this.createOutgoing(tx, { ...connection, status: "connected" }, { text: "You’re connected to Bud. Messages here continue in the same conversation on bud.dev. What can I help with?",
          sourceKey: `verification:${connection.id}`, kind: "verification" });
        return { verified: true };
      }
      const [connection] = await tx.select().from(connections).where(and(eq(connections.fromNumber, event.to),
        eq(connections.phoneNumber, event.from), eq(connections.status, "connected"))).for("no key update").limit(1);
      if (!connection) return { ignored: true };
      // Provider retries retain their original time. Pre-link messages cannot become fresh commands after pairing.
      const sentAt = Date.parse(event.sentAt);
      if (!Number.isFinite(sentAt) || !connection.verifiedAt || sentAt + 1000 < connection.verifiedAt.getTime() || sentAt > Date.now() + 300_000) return { ignored: true };
      if (/^(stop|unsubscribe|cancel|opt out|revoke|end|quit|cancel messages)$/i.test(event.text.trim())) {
        await this.disconnectInTransaction(tx, connection); return { disconnected: true };
      }
      const sourceKey = `sendblue:in:${hashMessagingValue(event.messageId)}`;
      const [receipt] = await tx.select({ id: deliveries.id }).from(deliveries).where(eq(deliveries.sourceKey, sourceKey)).limit(1);
      if (receipt) return { duplicate: true };
      // Only a new text can replace a deleted chat. Retries must not create one.
      const { thread: previous } = await resolveMessagingBinding(tx, connection.createdByUserId, connection.threadId);
      if (previous.deletedAt) {
        const thread = await insertThread(tx, { budId: previous.budId, title: "Text Bud",
          owner: connection.createdByUserId, modelId: null, reasoningEffort: null });
        await tx.update(deliveries).set({ status: "canceled", errorCode: "imessage_disconnected", updatedAt: new Date() })
          .where(and(eq(deliveries.connectionId, connection.id), eq(deliveries.threadId, previous.threadId), eq(deliveries.status, "pending")));
        await tx.update(connections).set({ threadId: thread.threadId, updatedAt: new Date() }).where(eq(connections.id, connection.id));
        connection.threadId = thread.threadId;
      }
      const admitted = await admitMessagingText(this.database, tx, { owner: connection.createdByUserId, threadId: connection.threadId,
        connectionId: connection.id, providerMessageId: event.messageId, sourceKey,
        text: event.text + (event.hasMedia ? "\n\n[An attachment accompanied this message; its contents are unavailable in this text-only channel.]" : "") });
      await tx.insert(deliveries).values({ id: ulid(), connectionId: connection.id, threadId: connection.threadId,
        messageId: admitted.message.messageId, invocationId: admitted.invocation.id, turnId: admitted.invocation.turnId,
        direction: "inbound", sourceKey, text: event.text, status: "received", fromNumber: event.from, toNumber: event.to,
        providerMessageId: event.messageId, createdByUserId: connection.createdByUserId, tenantId: connection.tenantId });
      const machine = await getDefaultMachineForThread(connection.threadId, tx);
      if (machine && !this.isMachineOnline(machine.machineId)) {
        await this.createOutgoing(tx, connection, {
          text: "Bud’s default computer is offline, so tools on that computer aren’t available right now. I can still chat here.",
          sourceKey: `offline:${sourceKey}`, kind: "offline", turnId: admitted.invocation.turnId,
          invocationId: admitted.invocation.id,
        });
      }
      return { admitted: true };
    });
  }

  async assertInvocationConnection(input: { id: string; createdByUserId: string; threadId: string; inputMessageId: string }) {
    const [message] = await this.database.select({ metadata: messageTable.metadata }).from(messageTable)
      .where(and(eq(messageTable.messageId, input.inputMessageId), eq(messageTable.threadId, input.threadId), eq(messageTable.createdByUserId, input.createdByUserId))).limit(1);
    if (message?.metadata.channel !== "imessage") return;
    const cfg = this.getConfig();
    const [connection] = await this.database.select({ id: connections.id }).from(connections).where(and(
      eq(connections.id, String(message.metadata.messaging_connection_id)), eq(connections.createdByUserId, input.createdByUserId),
      eq(connections.threadId, input.threadId), eq(connections.status, "connected"), eq(connections.fromNumber, cfg?.fromNumber ?? ""))).limit(1);
    if (!connection) throw new MessagingError("imessage_disconnected");
  }

  async sendFromTool(input: { owner: string; threadId: string; turnId: string; invocationId: string;
    invocationFence: number; workerId: string; callId: string; text: string }) {
    if (!input.text.trim() || input.text.length > 4000) throw new MessagingError("imessage_invalid_text");
    return this.database.transaction(async tx => {
      const connection = await this.ownedConnection(tx, input.owner, input.threadId);
      const [invocation] = await tx.select({ id: inv.id, metadata: messageTable.metadata }).from(inv)
        .innerJoin(messageTable, and(eq(messageTable.messageId, inv.inputMessageId),
          eq(messageTable.threadId, inv.threadId), eq(messageTable.createdByUserId, inv.createdByUserId)))
        .where(and(eq(inv.id, input.invocationId),
        eq(inv.threadId, input.threadId), eq(inv.turnId, input.turnId), eq(inv.createdByUserId, input.owner),
        eq(inv.origin, "human"), eq(inv.status, "running"), eq(inv.fence, input.invocationFence), eq(inv.workerId, input.workerId),
        isNull(inv.cancelRequestedAt))).for("share", { of: inv }).limit(1);
      if (!invocation) throw new MessagingError("imessage_invocation_unavailable");
      // Evaluate after the lease lock: even a clock_timestamp predicate in the
      // locking SELECT can be evaluated before PostgreSQL waits for that lock.
      const [lease] = await tx.select({ valid: sql<boolean>`${inv.leaseExpiresAt} > clock_timestamp()` })
        .from(inv).where(eq(inv.id, invocation.id)).limit(1);
      if (!lease?.valid) throw new MessagingError("imessage_invocation_unavailable");
      if (invocation.metadata.channel === "imessage" && invocation.metadata.messaging_connection_id !== connection.id) {
        throw new MessagingError("imessage_disconnected");
      }
      const row = await this.createOutgoing(tx, connection, { ...input, sourceKey: `tool:${input.invocationId}:${input.callId}`, kind: "tool" });
      return { delivery_id: row.id, message_id: row.messageId, status: row.status,
        note: row.status === "pending" ? "Queued for sending; this is not delivery confirmation." : "Existing delivery status; do not resend automatically." };
    });
  }

  async ownedConnection(tx: MessagingTransaction, owner: string, threadId: string) {
    const cfg = this.getConfig();
    if (!cfg) throw new MessagingError("imessage_unavailable");
    const [connection] = await tx.select().from(connections).where(and(eq(connections.createdByUserId, owner),
      eq(connections.threadId, threadId), eq(connections.status, "connected"), eq(connections.fromNumber, cfg.fromNumber))).for("no key update").limit(1);
    if (!connection) throw new MessagingError("imessage_not_connected");
    await resolveMessagingThread(tx, owner, threadId);
    return connection;
  }

  async createOutgoing(tx: MessagingTransaction, connection: Connection, input: {
    text: string; sourceKey: string; kind: string; turnId?: string; invocationId?: string; messageId?: string;
    initiative?: { automation_id: string; revision: number; execution_thread_id: string; preference_version: string };
  }) {
    const [existing] = await tx.select().from(deliveries).where(eq(deliveries.sourceKey, input.sourceKey)).limit(1);
    if (existing) {
      if (existing.connectionId !== connection.id || existing.text !== input.text) throw new MessagingError("imessage_idempotency_conflict");
      return existing;
    }
    const messageId = input.messageId ?? (await tx.insert(messageTable).values({ clientId: generateMessageClientId(), threadId: connection.threadId,
      role: "assistant", displayRole: "Bud Agent", content: input.text, createdByUserId: connection.createdByUserId, tenantId: connection.tenantId,
      metadata: { channel: "imessage", messaging_connection_id: connection.id, delivery_kind: input.kind,
        model_visible: input.kind === "tool" || input.kind === "initiative", ...(input.turnId ? { turn_id: input.turnId } : {}),
        ...(input.initiative ? { initiative: true, origin: "automation", initiative_source: input.initiative } : {}) } }).returning())[0].messageId;
    if (!input.messageId) {
      await recordThreadMessageMetadata(connection.threadId, input.text, tx);
      const [message] = await tx.select({ createdAt: messageTable.createdAt }).from(messageTable).where(eq(messageTable.messageId, messageId));
      await recordThreadAttentionMetadata({ threadId: connection.threadId, messageId, messageCreatedAt: message.createdAt, kind: "assistant_completed" }, tx);
    }
    const [delivery] = await tx.insert(deliveries).values({ id: ulid(), connectionId: connection.id, threadId: connection.threadId,
      messageId, invocationId: input.invocationId, turnId: input.turnId, direction: "outbound", sourceKey: input.sourceKey,
      text: input.text, status: "pending", fromNumber: connection.fromNumber, toNumber: connection.phoneNumber,
      createdByUserId: connection.createdByUserId, tenantId: connection.tenantId }).returning();
    return delivery;
  }

  /** Explicit approved automation output. It never impersonates a human invocation. */
  async queueInitiative(input: { owner: string; invocationId: string; invocationFence: number; workerId: string;
    connectionId: string; threadId: string; text: string; reason: string;
    contextVersion: string }) {
    if (!input.text.trim() || input.text.length > 1200) throw new MessagingError("imessage_invalid_text");
    return this.database.transaction(async tx => {
      await tx.select().from(owners).where(eq(owners.createdByUserId, input.owner)).for("update");
      await lockInitiativeGoogleGrant(tx, input.owner, input.invocationId);
      const connection = await this.ownedConnection(tx, input.owner, input.threadId);
      if (connection.id !== input.connectionId) throw new MessagingError("imessage_disconnected");
      const [invocation] = await tx.select().from(inv).where(and(eq(inv.id, input.invocationId),
        eq(inv.createdByUserId, input.owner), eq(inv.origin, "automation"), eq(inv.status, "running"),
        eq(inv.fence, input.invocationFence), eq(inv.workerId, input.workerId), isNull(inv.cancelRequestedAt)))
        .for("share").limit(1);
      if (!invocation) throw new MessagingError("imessage_invocation_unavailable");
      const [lease] = await tx.select({ valid: sql<boolean>`${inv.leaseExpiresAt} > clock_timestamp()` }).from(inv)
        .where(eq(inv.id, invocation.id)).limit(1);
      if (!lease?.valid) throw new MessagingError("imessage_invocation_unavailable");
      const execution = await authorizeNotificationInvocation(tx, input.owner, invocation.id, connection.id, connection.threadId);
      if (execution.executionThreadId !== invocation.threadId) throw new MessagingError("imessage_invocation_unavailable");
      const sourceKey = `initiative:${invocation.id}`;
      const [existing] = await tx.select().from(deliveries).where(eq(deliveries.sourceKey, sourceKey)).limit(1);
      if (existing) {
        if (existing.connectionId !== connection.id || existing.threadId !== connection.threadId || existing.text !== input.text)
          throw new MessagingError("imessage_idempotency_conflict");
        return existing;
      }
      const context = await loadInitiativeContext(input.owner, notificationContextOptions(execution), tx);
      if (initiativeContextVersion(context) !== input.contextVersion) throw new MessagingError("initiative_context_changed");
      const delivery = await this.createOutgoing(tx, connection, { text: input.text, sourceKey, kind: "initiative",
        invocationId: invocation.id, turnId: invocation.turnId,
        initiative: { automation_id: execution.automationId, revision: execution.revision, execution_thread_id: invocation.threadId,
          preference_version: notificationPreferenceVersion(context.notification_preferences ?? []) } });
      await recordInitiativeDecision(tx, execution, { decision: "send", reason: input.reason, text: input.text });
      return delivery;
    });
  }

  /** Called in the final transcript transaction; web-only turns do not auto-text. */
  async queueFinal(tx: MessagingTransaction, input: { owner: string; threadId: string; turnId: string; messageId: string; text: string }) {
    if (!this.getConfig()) return false;
    const [source] = await tx.select({ invocation: inv, metadata: messageTable.metadata }).from(inv)
      .innerJoin(messageTable, and(eq(messageTable.messageId, inv.inputMessageId), eq(messageTable.createdByUserId, input.owner)))
      .where(and(eq(inv.createdByUserId, input.owner), eq(inv.threadId, input.threadId), eq(inv.turnId, input.turnId))).limit(1);
    if (!source || source.invocation.origin !== "human") return false;
    const [explicit] = await tx.select({ id: deliveries.id }).from(deliveries).where(and(eq(deliveries.createdByUserId, input.owner),
      eq(deliveries.threadId, input.threadId), eq(deliveries.turnId, input.turnId), eq(deliveries.direction, "outbound"), sql`${deliveries.sourceKey} like 'tool:%'`)).limit(1);
    if (explicit) return true;
    if (source?.metadata.channel !== "imessage" || !this.getConfig()) return false;
    const [connection] = await tx.select().from(connections).where(and(eq(connections.id, String(source.metadata.messaging_connection_id)),
      eq(connections.createdByUserId, input.owner), eq(connections.threadId, input.threadId), eq(connections.status, "connected"),
      eq(connections.fromNumber, this.getConfig()!.fromNumber))).limit(1);
    if (!connection) return false;
    const { thread } = await resolveMessagingThread(tx, input.owner, input.threadId);
    await this.createOutgoing(tx, connection, { ...input, text: deliveryText(input.text || "Open Bud to continue this conversation.", messagingThreadUrl(thread.budId, thread.threadId)),
      sourceKey: `final:${input.messageId}`, kind: "final", invocationId: source.invocation.id });
    return true;
  }
}

export const messagingService = new MessagingService();
