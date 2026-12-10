import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { isDeepStrictEqual } from "node:util";
import { db, type Database } from "../db/client.js";
import { automationTable as rules, automationRevisionTable as revisions, automationDeliveryTable as deliveries,
  initiativeSourceTable as sources, initiativeItemTable as items, dataOwnerStateTable as owners,
  messagingConnectionTable as connections, threadTable as threads, budTable as buds,
  agentInvocationTable as invocations, messageTable as messages } from "../db/schema.js";
import { googleConnections } from "../google/connections.js";
import { getCatalogEntry } from "../llm/model-catalog.js";
import { parseBudLocalModelId, isDs4ProductModel } from "../llm/local-llm-capabilities.js";
import { config } from "../config.js";
import { automationDefinitionSchema, type AutomationDefinition, type InitiativeDefinition } from "../personal-data/automation-contracts.js";
import { DataRequestError } from "../personal-data/contracts.js";
import type { InitiativeDecision, InitiativeKind, InitiativePage, InitiativeSourceLease, NotificationExecution } from "./contracts.js";

export type InitiativeTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
type Reader = Pick<Database, "select">;
type InvocationIdentity = { id: string; createdByUserId: string };
const lost = () => new DataRequestError(409, "initiative_authority_lost", "This notification is no longer authorized");
const invalid = () => new DataRequestError(400, "invalid_initiative", "Check the initiative settings");

export function notificationFor(definition: AutomationDefinition) {
  return "notification" in definition ? definition.notification ?? null : null;
}

export function validateNotificationModel(model: string) {
  if (parseBudLocalModelId(model) || getCatalogEntry(model)?.provider === "bud_local"
    || (isDs4ProductModel(model) && !config.ds4DirectBaseUrl))
    throw new DataRequestError(400, "notification_cloud_model_required", "Choose a cloud model for iMessage notifications");
}

/** Caller owns the definition. The stored phone binding and its live chat are the recipient authority. */
export async function validateNotificationTarget(reader: Reader, owner: string, definition: AutomationDefinition) {
  const notification = notificationFor(definition);
  if (!notification) return;
  if (definition.data_access.scopes.length) throw new DataRequestError(400, "notification_tools_not_supported",
    "iMessage reminders only send messages; they do not run personal-data tools");
  const [row] = await reader.select({ id: connections.id }).from(connections)
    .innerJoin(threads, and(eq(threads.threadId, connections.threadId), eq(threads.createdByUserId, owner),
      eq(threads.budId, definition.bud_id), isNull(threads.deletedAt)))
    .innerJoin(buds, and(eq(buds.budId, threads.budId), eq(buds.createdByUserId, owner), isNull(buds.deletedAt)))
    .where(and(eq(connections.id, notification.connection_id), eq(connections.threadId, notification.thread_id),
      eq(connections.createdByUserId, owner), eq(connections.status, "connected"))).limit(1);
  if (!row) throw new DataRequestError(404, "notification_destination_unavailable", "Choose the Bud with your verified Text Bud connection");
}

/** Only human draft authoring may resolve this shorthand; stored revisions always contain exact IDs. */
export async function currentNotificationDestination(reader: Reader, owner: string) {
  const [row] = await reader.select({ connection_id: connections.id, thread_id: connections.threadId, bud_id: threads.budId })
    .from(connections).innerJoin(threads, and(eq(threads.threadId, connections.threadId), eq(threads.createdByUserId, owner), isNull(threads.deletedAt)))
    .innerJoin(buds, and(eq(buds.budId, threads.budId), eq(buds.createdByUserId, owner), isNull(buds.deletedAt)))
    .where(and(eq(connections.createdByUserId, owner), eq(connections.status, "connected"))).limit(1);
  if (!row) throw new DataRequestError(409, "imessage_not_connected", "Connect and verify Text Bud in Settings first");
  return { channel: "imessage" as const, ...row };
}

/** Activation owns the same owner lock as admission. Fresh revisions always start with a silent baseline. */
export async function initializeInitiativeSources(tx: InitiativeTransaction, owner: string, automationId: string,
  revision: number, definition: InitiativeDefinition, tenantId: string | null) {
  const selections: Array<{ kind: InitiativeKind; connectionId: string | null; calendarId: string | null }> =
    definition.initiative.google.flatMap<{ kind: InitiativeKind; connectionId: string | null; calendarId: string | null }>(selection => selection.service === "gmail"
      ? [{ kind: "gmail" as const, connectionId: selection.connection_id, calendarId: null }]
      : selection.calendar_ids.map(calendarId => ({ kind: "calendar" as const, connectionId: selection.connection_id, calendarId })));
  if (definition.initiative.conversation_history) selections.push({ kind: "conversation", connectionId: null, calendarId: null });
  for (const selection of selections) {
    await tx.insert(sources).values({ id: ulid(), automationId, revision, ...selection,
      sourceKey: JSON.stringify([selection.kind, selection.connectionId, selection.calendarId]),
      createdByUserId: owner, tenantId }).onConflictDoNothing();
  }
}

async function activeDefinition(reader: Reader, owner: string, automationId: string, revision: number) {
  const [row] = await reader.select({ definition: revisions.definition }).from(rules)
    .innerJoin(revisions, and(eq(revisions.automationId, rules.id), eq(revisions.revision, revision), eq(revisions.createdByUserId, owner)))
    .where(and(eq(rules.id, automationId), eq(rules.createdByUserId, owner), eq(rules.state, "enabled"), eq(rules.activeRevision, revision))).limit(1);
  const parsed = automationDefinitionSchema.safeParse(row?.definition);
  if (!parsed.success) throw lost();
  return parsed.data;
}

/** No provider request happens here; authorization reads and decrypts the current service-owned grant only. */
async function validateSource(reader: Reader, source: typeof sources.$inferSelect, expectedEpoch?: number | null) {
  const definition = await activeDefinition(reader, source.createdByUserId, source.automationId, source.revision);
  if (definition.event_type !== "initiative") throw lost();
  await validateNotificationTarget(reader, source.createdByUserId, definition);
  if (source.kind === "conversation") {
    if (!definition.initiative.conversation_history) throw lost();
    return definition;
  }
  const selected = definition.initiative.google.some(selection => selection.connection_id === source.connectionId
    && selection.service === source.kind && (selection.service !== "calendar" || selection.calendar_ids.includes(source.calendarId!)));
  if (!selected || !source.connectionId) throw lost();
  await googleConnections.readAuthorization(source.createdByUserId, source.connectionId, source.kind,
    expectedEpoch == null ? undefined : expectedEpoch);
  return definition;
}

async function snapshot(reader: Reader, sourceId: string, owner: string, generation: number, itemId: string) {
  const [row] = await reader.select({ evidence: items.evidence }).from(items).where(and(eq(items.sourceId, sourceId),
    eq(items.createdByUserId, owner), eq(items.generation, generation), eq(items.itemId, itemId)))
    .orderBy(desc(items.createdAt), desc(items.id)).limit(1);
  return row?.evidence ?? null;
}

/** Immutable evidence is usable only while its original human conversation remains visible. */
async function validateObservation(reader: Reader, item: typeof items.$inferSelect, source: typeof sources.$inferSelect) {
  const owner = source.createdByUserId;
  const [newer] = await reader.select({ id: items.id }).from(items).where(and(eq(items.sourceId, source.id),
    eq(items.createdByUserId, owner), eq(items.generation, item.generation), eq(items.itemId, item.itemId),
    sql`(${items.createdAt}, ${items.id}) > (select created_at, id from initiative_item where id = ${item.id} and created_by_user_id = ${owner})`)).limit(1);
  if (newer) throw lost();
  if (source.kind !== "conversation") return;
  const threadId = item.evidence.thread_id;
  if (typeof threadId !== "string") throw lost();
  const [origin] = await reader.select({ id: invocations.id }).from(invocations)
    .innerJoin(threads, and(eq(threads.threadId, invocations.threadId), eq(threads.createdByUserId, owner),
      eq(threads.listed, true), isNull(threads.deletedAt)))
    .innerJoin(buds, and(eq(buds.budId, threads.budId), eq(buds.createdByUserId, owner), eq(buds.listed, true), isNull(buds.deletedAt)))
    .innerJoin(messages, and(eq(messages.messageId, invocations.inputMessageId), eq(messages.threadId, threads.threadId),
      eq(messages.createdByUserId, owner), eq(messages.role, "user"), sql`coalesce(${messages.metadata}->>'model_visible', 'true') <> 'false'`))
    .where(and(eq(invocations.id, item.itemId), eq(invocations.createdByUserId, owner), eq(invocations.threadId, threadId),
      eq(invocations.origin, "human"), eq(invocations.status, "succeeded"), isNull(invocations.cancelRequestedAt))).limit(1);
  if (!origin) throw lost();
}

export class InitiativeRepository {
  constructor(private readonly database: Database = db) {}

  async claimNext(workerId: string, kinds?: InitiativeKind[]): Promise<InitiativeSourceLease | null> {
    if (!workerId || workerId.length > 200) throw invalid();
    return this.database.transaction(async tx => {
      const [row] = await tx.select({ source: sources }).from(sources).innerJoin(rules, and(eq(rules.id, sources.automationId),
        eq(rules.createdByUserId, sources.createdByUserId), eq(rules.activeRevision, sources.revision), eq(rules.state, "enabled")))
        .where(and(sql`${sources.nextPollAt} <= clock_timestamp()`,
          sql`(${sources.leaseExpiresAt} is null or ${sources.leaseExpiresAt} <= clock_timestamp())`,
          kinds?.length ? inArray(sources.kind, kinds) : undefined))
        .orderBy(asc(sources.nextPollAt), asc(sources.id)).limit(1).for("update", { of: sources, skipLocked: true });
      if (!row) return null;
      const [claimed] = await tx.update(sources).set({ leaseOwner: workerId, leaseFence: row.source.leaseFence + 1,
        leaseExpiresAt: sql`clock_timestamp() + interval '120 seconds'`, updatedAt: sql`clock_timestamp()` })
        .where(eq(sources.id, row.source.id)).returning();
      return { ...claimed, leaseOwner: workerId };
    });
  }

  private async current(reader: Reader, lease: InitiativeSourceLease) {
    const [source] = await reader.select().from(sources).where(and(eq(sources.id, lease.id),
      eq(sources.createdByUserId, lease.createdByUserId), eq(sources.leaseOwner, lease.leaseOwner),
      eq(sources.leaseFence, lease.leaseFence), eq(sources.generation, lease.generation),
      sql`${sources.leaseExpiresAt} > clock_timestamp()`)).limit(1);
    if (!source) throw lost();
    return source;
  }

  async assertSourceCurrent(lease: InitiativeSourceLease) {
    await validateSource(this.database, await this.current(this.database, lease));
  }

  async getSnapshot(lease: InitiativeSourceLease, itemId: string) {
    await this.current(this.database, lease);
    return snapshot(this.database, lease.id, lease.createdByUserId, lease.generation, itemId);
  }

  /** Observations and the cursor commit together; a crash can replay a page but cannot lose its work. */
  async persistPage(lease: InitiativeSourceLease, page: InitiativePage, pollAfterMs = 60_000) {
    if (page.observations.length > 100 || Buffer.byteLength(JSON.stringify(page.cursor)) > 128 * 1024
      || !Number.isFinite(pollAfterMs) || pollAfterMs < 0 || pollAfterMs > 86_400_000) throw invalid();
    await this.database.transaction(async tx => {
      await tx.select().from(owners).where(eq(owners.createdByUserId, lease.createdByUserId)).for("update");
      await tx.select().from(sources).where(eq(sources.id, lease.id)).for("update");
      const source = await this.current(tx, lease);
      const definition = await validateSource(tx, source, page.grantEpoch);
      if (source.kind !== "conversation" && page.grantEpoch === null) throw lost();
      const epochChanged = source.grantEpoch !== null && source.grantEpoch !== page.grantEpoch;
      if (epochChanged && !page.reset) throw lost();
      const generation = source.generation + (page.reset ? 1 : 0);
      if (page.reset) {
        await tx.update(deliveries).set({ status: "canceled", outcomeCode: "initiative_source_reset", updatedAt: sql`clock_timestamp()` })
          .where(and(eq(deliveries.createdByUserId, source.createdByUserId), eq(deliveries.status, "pending"),
            sql`${deliveries.initiativeItemId} in (select id from initiative_item where source_id = ${source.id} and created_by_user_id = ${source.createdByUserId})`));
      }
      for (const observation of page.observations) {
        if (!observation.itemId || observation.itemId.length > 2048 || !observation.revision || observation.revision.length > 2048
          || !Number.isFinite(observation.observedAt.getTime())) throw invalid();
        const prior = await snapshot(tx, source.id, source.createdByUserId, generation, observation.itemId);
        // Large evidence fails closed in the evaluator, but still has a durable receipt before the cursor advances.
        const evidence = Buffer.byteLength(JSON.stringify(observation.resource)) <= 256 * 1024 ? observation.resource
          : { id: observation.itemId, initiative_evidence_omitted: "source_size_limit" };
        const [item] = await tx.insert(items).values({ id: ulid(), sourceId: source.id, generation,
          itemId: observation.itemId, itemRevision: observation.revision, evidence, previous: prior,
          change: observation.change, observedAt: observation.observedAt, baseline: observation.baseline,
          grantEpoch: page.grantEpoch, createdByUserId: source.createdByUserId, tenantId: source.tenantId })
          .onConflictDoNothing().returning({ id: items.id });
        if (!item || observation.baseline) continue;
        await tx.insert(deliveries).values({ id: ulid(), automationId: source.automationId, revision: source.revision,
          initiativeItemId: item.id, latestStartAt: new Date(Date.now() + definition.latest_start_seconds * 1000),
          createdByUserId: source.createdByUserId, tenantId: source.tenantId }).onConflictDoNothing();
      }
      await tx.update(sources).set({ cursor: page.cursor, generation, grantEpoch: page.grantEpoch,
        accountEmail: page.accountEmail ?? source.accountEmail, ready: page.ready, lastError: null,
        nextPollAt: new Date(Date.now() + (page.ready ? pollAfterMs : 0)), leaseOwner: null, leaseExpiresAt: null,
        updatedAt: sql`clock_timestamp()` }).where(eq(sources.id, source.id));
    });
  }

  async failSource(lease: InitiativeSourceLease, code: string, retryAfterMs = 60_000) {
    if (!/^[a-z0-9_]{1,100}$/.test(code)) code = "initiative_source_failed";
    await this.database.transaction(async tx => {
      await tx.select().from(owners).where(eq(owners.createdByUserId, lease.createdByUserId)).for("update");
      const [source] = await tx.select().from(sources).where(and(eq(sources.id, lease.id),
        eq(sources.createdByUserId, lease.createdByUserId), eq(sources.leaseOwner, lease.leaseOwner),
        eq(sources.leaseFence, lease.leaseFence), eq(sources.generation, lease.generation))).for("update").limit(1);
      if (!source) return;
      const accessLost = code === "initiative_source_access_lost";
      if (accessLost) await tx.update(deliveries).set({ status: "canceled", outcomeCode: code, updatedAt: sql`clock_timestamp()` })
        .where(and(eq(deliveries.createdByUserId, source.createdByUserId), eq(deliveries.status, "pending"),
          sql`${deliveries.initiativeItemId} in (select id from initiative_item where source_id = ${source.id} and created_by_user_id = ${source.createdByUserId})`));
      // A source-specific ACL loss may leave account OAuth valid. Retire its evidence now;
      // a successful retry must establish a silent baseline before producing fresh work.
      await tx.update(sources).set({ lastError: code, leaseOwner: null, leaseExpiresAt: null,
        ...(accessLost ? { generation: source.generation + 1, cursor: null, ready: false } : {}),
        nextPollAt: new Date(Date.now() + Math.max(1000, Math.min(retryAfterMs, 86_400_000))), updatedAt: sql`clock_timestamp()` })
        .where(eq(sources.id, source.id));
    });
  }
}

/** Admission checks a concrete observation; it never manufactures a contact or schedule trigger. */
export async function prepareInitiativeDelivery(reader: Reader, owner: string, delivery: typeof deliveries.$inferSelect) {
  if (!delivery.initiativeItemId) throw lost();
  const [row] = await reader.select({ item: items, source: sources }).from(items)
    .innerJoin(sources, and(eq(sources.id, items.sourceId), eq(sources.createdByUserId, owner),
      eq(sources.automationId, delivery.automationId), eq(sources.revision, delivery.revision), eq(sources.generation, items.generation)))
    .where(and(eq(items.id, delivery.initiativeItemId), eq(items.createdByUserId, owner), eq(items.baseline, false))).limit(1);
  if (!row || row.item.grantEpoch !== row.source.grantEpoch || row.item.decision === "send" || row.item.decision === "skip") throw lost();
  await validateObservation(reader, row.item, row.source);
  await validateSource(reader, row.source, row.item.grantEpoch);
  return { event: `Review a new ${row.source.kind === "conversation" ? "Bud conversation opportunity" : row.source.kind === "gmail" ? "Gmail message" : "Calendar update"}.`,
    at: row.item.observedAt, reference: ["Only send a useful, non-redundant message within the approved notification settings."],
    metadata: { initiative_item_id: row.item.id, initiative_source_id: row.source.id } };
}

/** Resolves authority from relational delivery/revision rows, never message metadata. */
export async function loadNotificationExecution(invocation: InvocationIdentity, reader: Reader = db): Promise<NotificationExecution | null> {
  const [row] = await reader.select({ invocation: invocations, delivery: deliveries, definition: revisions.definition }).from(invocations)
    .innerJoin(deliveries, and(eq(deliveries.invocationId, invocations.id), eq(deliveries.createdByUserId, invocation.createdByUserId), eq(deliveries.status, "admitted")))
    .innerJoin(revisions, and(eq(revisions.automationId, deliveries.automationId), eq(revisions.revision, deliveries.revision), eq(revisions.createdByUserId, invocation.createdByUserId)))
    .where(and(eq(invocations.id, invocation.id), eq(invocations.createdByUserId, invocation.createdByUserId), eq(invocations.origin, "automation"))).limit(1);
  if (!row) return null;
  const parsed = automationDefinitionSchema.safeParse(row.definition);
  if (!parsed.success) throw lost();
  const definition = parsed.data;
  const notification = notificationFor(definition);
  if (!notification) return null;
  if (definition.event_type !== "initiative" && definition.event_type !== "schedule") throw lost();
  if (row.invocation.cancelRequestedAt || ["canceled", "failed", "expired", "needs_review"].includes(row.invocation.status)) throw lost();
  await activeDefinition(reader, invocation.createdByUserId, row.delivery.automationId, row.delivery.revision);
  await validateNotificationTarget(reader, invocation.createdByUserId, definition);
  const [executionThread] = await reader.select({ id: threads.threadId }).from(threads)
    .innerJoin(rules, and(eq(rules.id, row.delivery.automationId), eq(rules.createdByUserId, invocation.createdByUserId),
      eq(rules.executionThreadId, threads.threadId)))
    .where(and(
    eq(threads.threadId, row.invocation.threadId), eq(threads.createdByUserId, invocation.createdByUserId),
    eq(threads.budId, definition.bud_id), eq(threads.listed, false), isNull(threads.deletedAt))).limit(1);
  if (!executionThread) throw lost();
  let item: NotificationExecution["item"] = null;
  if (definition.event_type === "initiative") {
    if (!row.delivery.initiativeItemId) throw lost();
    const [observed] = await reader.select({ item: items, source: sources }).from(items)
      .innerJoin(sources, and(eq(sources.id, items.sourceId), eq(sources.createdByUserId, invocation.createdByUserId),
        eq(sources.automationId, row.delivery.automationId), eq(sources.revision, row.delivery.revision), eq(sources.generation, items.generation)))
      .where(and(eq(items.id, row.delivery.initiativeItemId), eq(items.createdByUserId, invocation.createdByUserId), eq(items.baseline, false))).limit(1);
    if (!observed || observed.item.grantEpoch !== observed.source.grantEpoch) throw lost();
    if (observed.item.decision === "skip" || (observed.item.decision === "send" && observed.item.decisionInvocationId !== invocation.id)
      || (observed.item.decision === "defer" && observed.item.decisionInvocationId === invocation.id)) throw lost();
    await validateObservation(reader, observed.item, observed.source);
    await validateSource(reader, observed.source, observed.item.grantEpoch);
    item = { id: observed.item.id, kind: observed.source.kind, evidence: observed.item.evidence, previous: observed.item.previous,
      change: observed.item.change, observedAt: observed.item.observedAt, connectionId: observed.source.connectionId,
      calendarId: observed.source.calendarId, grantEpoch: observed.item.grantEpoch, accountEmail: observed.source.accountEmail };
  } else if (!row.delivery.scheduledFor || row.delivery.initiativeItemId) throw lost();
  return { automationId: row.delivery.automationId, revision: row.delivery.revision, deliveryId: row.delivery.id,
    invocationId: invocation.id, invocationFence: row.invocation.fence, workerId: row.invocation.workerId, initiativeAttempt: row.delivery.initiativeAttempt,
    owner: invocation.createdByUserId, executionThreadId: row.invocation.threadId,
    definition, notification, item };
}

export async function authorizeNotificationInvocation(reader: Reader, owner: string, invocationId: string,
  connectionId: string, destinationThreadId: string) {
  const execution = await loadNotificationExecution({ id: invocationId, createdByUserId: owner }, reader);
  if (!execution || execution.notification.connection_id !== connectionId || execution.notification.thread_id !== destinationThreadId) throw lost();
  return execution;
}

/** Caller reauthorizes under its transaction and owns the invocation lease. Receipt and outbox share that commit. */
export async function recordInitiativeDecision(tx: InitiativeTransaction, execution: NotificationExecution, decision: InitiativeDecision) {
  if (!decision.reason.trim() || decision.reason.length > 2000 || (decision.text?.length ?? 0) > 4000) throw invalid();
  if (!execution.workerId) throw lost();
  const [invocation] = await tx.select().from(invocations).where(and(eq(invocations.id, execution.invocationId),
    eq(invocations.createdByUserId, execution.owner), eq(invocations.status, "running"), eq(invocations.workerId, execution.workerId),
    eq(invocations.fence, execution.invocationFence), isNull(invocations.cancelRequestedAt),
    sql`${invocations.leaseExpiresAt} > clock_timestamp()`)).for("update").limit(1);
  if (!invocation) throw lost();
  const [message] = await tx.select({ metadata: messages.metadata }).from(messages).where(and(
    eq(messages.messageId, invocation.inputMessageId), eq(messages.createdByUserId, execution.owner))).limit(1);
  const receipt = message?.metadata?.initiative_decision;
  const normalized = JSON.parse(JSON.stringify({ ...decision, deferUntil: decision.deferUntil?.toISOString() }));
  if (receipt) { if (!isDeepStrictEqual(receipt, normalized)) throw lost(); return; }
  if (decision.decision === "defer" && (!decision.deferUntil || !Number.isFinite(decision.deferUntil.getTime())
    || decision.deferUntil.getTime() <= Date.now() || decision.deferUntil.getTime() > Date.now() + 30 * 86_400_000)) throw invalid();
  if (decision.decision === "defer" && !execution.item) throw new DataRequestError(400, "scheduled_reminder_defer_unsupported", "A scheduled reminder can be sent or skipped");
  if (execution.item) {
    await tx.select().from(items).where(and(eq(items.id, execution.item.id), eq(items.createdByUserId, execution.owner))).for("update");
    await tx.update(items).set({ decision: decision.decision, decisionReason: decision.reason,
      decisionInvocationId: execution.invocationId, reconsiderAt: decision.deferUntil ?? null })
      .where(and(eq(items.id, execution.item.id), eq(items.createdByUserId, execution.owner)));
    if (decision.decision === "defer") {
      const [delivery] = await tx.select().from(deliveries).where(and(eq(deliveries.id, execution.deliveryId), eq(deliveries.createdByUserId, execution.owner))).limit(1);
      await tx.insert(deliveries).values({ id: ulid(), automationId: execution.automationId, revision: execution.revision,
        initiativeItemId: execution.item.id, initiativeAttempt: delivery.initiativeAttempt + 1,
        nextAttemptAt: decision.deferUntil, latestStartAt: new Date(decision.deferUntil!.getTime() + execution.definition.latest_start_seconds * 1000),
        createdByUserId: execution.owner, tenantId: invocation.tenantId }).onConflictDoNothing();
    }
  }
  await tx.update(messages).set({ metadata: { ...message?.metadata,
    initiative_decision: normalized } })
    .where(and(eq(messages.messageId, invocation.inputMessageId), eq(messages.createdByUserId, execution.owner)));
}
