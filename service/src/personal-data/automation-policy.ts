import { selectedMachines, triggerAllowed } from "./bud-access.js";
import { and, eq, isNull, sql } from "drizzle-orm";
import { db, type Database } from "../db/client.js";
import { type MachineId, automationTable as rules, automationRevisionTable as revisions, automationDeliveryTable as deliveries,
  automationBootstrapTable as requests, automationBootstrapGroupTable as groups, automationBootstrapMemberTable as members,
  agentDataGrantTable as grants, dataDomainEventTable as events, contactRevisionTable as evidence,
  contactTable as contacts, contactSourceTable as sources, dataCollectionEpochTable as epochs,
  dataInstallationTable as installations, agentInvocationTable as invocations, messageTable as messages,
  healthWorkoutTable as workouts, locationVisitTable as locationVisits } from "../db/schema.js";
import { InvocationError, type Invocation } from "../agent/invocation-repository.js";
import { automationDefinitionSchema, grantCoversDefinition, parseAutomationInput } from "./automation-contracts.js";
import type { AgentDataCeiling } from "./agent-queries.js";
import { DataRequestError } from "./contracts.js";

type PolicyRow = { state: string; definition: unknown; grantVersion: number; scopes: string[] | null;
  historyDays: number | null; currentGrantVersion: number | null; domainEventId?: string | null;
  healthTypes?: string[] | null; workoutId?: string | null; visitId?: string | null; presenceEventId?: string | null };

export async function loadAutomationDataCeiling(threadId: string, owner: string, turnId?: string,
  database: Pick<Database, "select"> = db): Promise<AgentDataCeiling | undefined> {
  if (!turnId) return undefined;
  const [current] = await database.select({ invocation: invocations,
    leased: sql<boolean>`${invocations.leaseExpiresAt} > clock_timestamp()` }).from(invocations)
    .where(and(eq(invocations.threadId, threadId), eq(invocations.turnId, turnId), eq(invocations.createdByUserId, owner))).limit(1);
  // Only an automation run is held to its rule's data ceiling. A turn another
  // thread's agent started acts for the same owner, like a turn they started.
  if (!current || current.invocation.origin !== "automation") return undefined;
  if (current.invocation.status !== "running" || !current.leased || current.invocation.cancelRequestedAt)
    throw new DataRequestError(403, "automation_not_running", "Automation execution is no longer authorized");
  try { await checkAutomationPolicy(current.invocation, false, database); }
  catch { throw new DataRequestError(403, "automation_authority_lost", "Automation data permission is no longer available"); }
  const contributors = await database.select({ definition: revisions.definition, grantVersion: revisions.grantVersion,
    automationId: revisions.automationId, revision: revisions.revision }).from(deliveries)
    .innerJoin(revisions, and(eq(revisions.automationId, deliveries.automationId), eq(revisions.revision, deliveries.revision), eq(revisions.createdByUserId, owner)))
    .where(and(eq(deliveries.invocationId, current.invocation.id), eq(deliveries.createdByUserId, owner), eq(deliveries.status, "admitted"))).orderBy(revisions.automationId);
  let [revision] = contributors;
  if (!revision) {
    [revision] = await database.select({ definition: revisions.definition, grantVersion: revisions.grantVersion,
      automationId: revisions.automationId, revision: revisions.revision }).from(groups)
      .innerJoin(requests, and(eq(requests.id, groups.bootstrapId), eq(requests.createdByUserId, owner)))
      .innerJoin(revisions, and(eq(revisions.automationId, requests.automationId), eq(revisions.revision, requests.revision), eq(revisions.createdByUserId, owner)))
      .where(and(eq(groups.invocationId, current.invocation.id), eq(groups.createdByUserId, owner))).limit(1);
  }
  if (!revision) throw new DataRequestError(403, "automation_authority_lost", "Automation data permission is no longer available");
  const definition = parseAutomationInput(automationDefinitionSchema, revision.definition);
  return { scopes: definition.data_access.scopes, historyDays: definition.data_access.history_days,
    workoutsOnly: definition.event_type === "workout.completed",
    grantVersion: revision.grantVersion, automationId: revision.automationId,
    automationIds: [...new Set((contributors.length ? contributors : [revision]).map(r => r.automationId))], binding: `${current.invocation.id}:${current.invocation.fence}:${revision.automationId}:${revision.revision}` };
}

/** Current authority for a persisted run; caller separately checks thread/Bud ownership. A
 * grouped location run (Phase 7.3) has several deliveries: every one must still be authorized,
 * and any paused rule holds the whole run. */
export async function checkAutomationPolicy(invocation: Invocation, checkPause = true, database: Pick<Database, "select"> = db,
  cliAvailable?: (id: MachineId) => boolean): Promise<"ready" | "retry_wait" | "waiting_for_machine"> {
  if (invocation.origin !== "automation") return "ready";
  const owner = invocation.createdByUserId;
  // Grants are optional: a rule without data scopes needs none.
  const rows: PolicyRow[] = await database.select({ state: rules.state, definition: revisions.definition,
    grantVersion: revisions.grantVersion, scopes: grants.scopes, historyDays: grants.historyDays,
    currentGrantVersion: grants.version, domainEventId: deliveries.domainEventId, healthTypes: grants.healthTypes,
    workoutId: events.workoutId, visitId: events.visitId, presenceEventId: events.presenceEventId }).from(deliveries)
    .innerJoin(rules, and(eq(rules.id, deliveries.automationId), eq(rules.createdByUserId, owner)))
    .innerJoin(revisions, and(eq(revisions.automationId, rules.id), eq(revisions.revision, deliveries.revision), eq(revisions.createdByUserId, owner)))
    .leftJoin(grants, eq(grants.createdByUserId, owner))
    .leftJoin(events, and(eq(events.id, deliveries.domainEventId), eq(events.createdByUserId, owner)))
    .where(and(eq(deliveries.invocationId, invocation.id), eq(deliveries.createdByUserId, owner), eq(deliveries.status, "admitted")));
  const policies = rows.length ? rows : [await bootstrapPolicy(invocation, database)];
  const [input] = await database.select({ metadata: messages.metadata }).from(messages).where(and(
    eq(messages.messageId, invocation.inputMessageId), eq(messages.threadId, invocation.threadId), eq(messages.createdByUserId, owner))).limit(1);
  const snapshot = input?.metadata?.model_resolution as { model?: string; reasoning_effort?: string } | undefined;
  // Pre-cutover invocations have no resolution metadata. Their persisted model
  // remains frozen; never compare it with the newly inherited revision policy.
  if (snapshot && (snapshot.model !== invocation.model || snapshot.reasoning_effort !== invocation.reasoningEffort))
    throw new InvocationError("automation_target_changed");
  let paused = false;
  const required = new Set<"contacts" | "location" | "health">();
  for (const policy of policies) {
    if (!policy || policy.state === "deleted") throw new InvocationError("automation_authority_lost");
    const definition = parseAutomationInput(automationDefinitionSchema, policy.definition);
    if (definition.bud_id !== invocation.budId ||
      (definition.target.mode === "existing_thread" && definition.target.thread_id !== invocation.threadId)) {
      throw new InvocationError("automation_target_changed");
    }
    const grant = policy.currentGrantVersion === null ? null
      : { version: policy.currentGrantVersion, scopes: policy.scopes ?? [], historyDays: policy.historyDays ?? 0 };
    if (!grantCoversDefinition(grant, definition, policy.grantVersion) || !await triggerAllowed(database, owner, definition))
      throw new InvocationError("data_permission_changed");
    if (definition.data_access.scopes.includes("contacts.read")) required.add("contacts");
    if (definition.data_access.scopes.includes("health.read")) required.add("health");
    // Location enrichment on a workout is optional.
    if (definition.event_type !== "workout.completed" && definition.data_access.scopes.includes("location.read")) required.add("location");
    if (rows.length) await checkEvidence(policy, owner, database, definition.data_access.history_days);
    // Pause gates starts/continuations. Already-running work follows explicit
    // cancel-active semantics; revocation still applies at every checkpoint.
    if (policy.state !== "enabled") paused = true;
  }
  if (checkPause && paused) return "retry_wait";
  if (cliAvailable) for (const source of required) {
    const selected = await selectedMachines(database, owner, invocation.budId, source);
    if (!selected.length) throw new InvocationError("data_permission_changed");
    if (!selected.some(m => cliAvailable(m.id))) return "waiting_for_machine";
  }
  return "ready";
}

/** A delivery's trigger evidence must still exist (and, for workouts, the grant's type). */
async function checkEvidence(policy: PolicyRow, owner: string, database: Pick<Database, "select">, historyDays: number) {
  if (policy.presenceEventId) {
    // Presence changes are kept; the place is checked at admission and evidence. Places are labels, not authority.
  } else if (policy.visitId) {
    // Visit deliveries need the visit to still exist; places are labels, not authority.
    const [visit] = await database.select({ id: locationVisits.id }).from(locationVisits)
      .where(and(eq(locationVisits.id, policy.visitId), eq(locationVisits.createdByUserId, owner))).limit(1);
    if (!visit) throw new InvocationError("automation_authority_lost");
  } else if (policy.workoutId) {
    // Workout deliveries need the workout, its source and the grant's workouts type.
    if (!(policy.healthTypes ?? []).includes("workouts")) throw new InvocationError("data_permission_changed");
    const [lineage] = await database.select({ id: workouts.id }).from(workouts)
      .innerJoin(epochs, and(eq(epochs.id, workouts.epochId), eq(epochs.createdByUserId, owner), isNull(epochs.revokedAt)))
      .innerJoin(installations, and(eq(installations.id, epochs.installationId), eq(installations.createdByUserId, owner), isNull(installations.revokedAt)))
      .where(and(eq(workouts.id, policy.workoutId), eq(workouts.createdByUserId, owner),
        sql`${workouts.startAt} >= clock_timestamp() - ${Math.min(historyDays, policy.historyDays ?? 0)} * interval '24 hours'`,
        sql`not exists (select 1 from health_sample_deletion d where d.created_by_user_id = ${owner} and d.hk_uuid = ${workouts.hkUuid})`)).limit(1);
    if (!lineage) throw new InvocationError("automation_authority_lost");
  } else if (policy.domainEventId) {
    // Event deliveries keep their source lineage requirement.
    const [lineage] = await database.select({ id: events.id }).from(events)
      .innerJoin(evidence, and(eq(evidence.id, events.revisionId), eq(evidence.createdByUserId, owner)))
      .innerJoin(contacts, and(eq(contacts.id, evidence.contactId), eq(contacts.createdByUserId, owner)))
      .innerJoin(sources, and(eq(sources.id, contacts.sourceId), eq(sources.createdByUserId, owner)))
      .innerJoin(epochs, and(eq(epochs.id, sources.epochId), eq(epochs.createdByUserId, owner), isNull(epochs.revokedAt)))
      .innerJoin(installations, and(eq(installations.id, epochs.installationId), eq(installations.createdByUserId, owner), isNull(installations.revokedAt)))
      .where(and(eq(events.id, policy.domainEventId), eq(events.createdByUserId, owner))).limit(1);
    if (!lineage) throw new InvocationError("automation_authority_lost");
  }
}

async function bootstrapPolicy(invocation: Invocation, database: Pick<Database, "select">) {
  const owner = invocation.createdByUserId;
  const [policy] = await database.select({ state: rules.state, definition: revisions.definition,
    grantVersion: revisions.grantVersion, scopes: grants.scopes, historyDays: grants.historyDays,
    currentGrantVersion: grants.version, requestStatus: requests.status,
    bootstrapId: requests.id, groupIndex: groups.groupIndex, memberCount: requests.memberCount,
    groupSize: requests.groupSize }).from(groups)
    .innerJoin(requests, and(eq(requests.id, groups.bootstrapId), eq(requests.createdByUserId, owner)))
    .innerJoin(rules, and(eq(rules.id, requests.automationId), eq(rules.createdByUserId, owner)))
    .innerJoin(revisions, and(eq(revisions.automationId, rules.id), eq(revisions.revision, requests.revision), eq(revisions.createdByUserId, owner)))
    .innerJoin(grants, eq(grants.createdByUserId, owner))
    .where(and(eq(groups.invocationId, invocation.id), eq(groups.createdByUserId, owner), eq(groups.status, "admitted"))).limit(1);
  if (!policy || policy.requestStatus !== "pending") throw new InvocationError("automation_authority_lost");
  const definition = parseAutomationInput(automationDefinitionSchema, policy.definition);
  if (!await triggerAllowed(database, owner, definition)) throw new InvocationError("data_permission_changed");
  const [available] = await database.select({ count: sql<number>`count(*)::integer` }).from(members)
    .innerJoin(evidence, and(eq(evidence.id, members.contactRevisionId), eq(evidence.createdByUserId, owner)))
    .innerJoin(contacts, and(eq(contacts.id, evidence.contactId), eq(contacts.createdByUserId, owner), eq(contacts.visible, true)))
    .innerJoin(sources, and(eq(sources.id, contacts.sourceId), eq(sources.createdByUserId, owner)))
    .innerJoin(epochs, and(eq(epochs.id, sources.epochId), eq(epochs.createdByUserId, owner), isNull(epochs.revokedAt)))
    .innerJoin(installations, and(eq(installations.id, epochs.installationId), eq(installations.createdByUserId, owner), isNull(installations.revokedAt)))
    .where(and(eq(members.bootstrapId, policy.bootstrapId), eq(members.groupIndex, policy.groupIndex), eq(members.createdByUserId, owner),
      sql`${evidence.observedAt} >= clock_timestamp() - ${definition.data_access.history_days} * interval '1 day'`));
  const expected = Math.min(policy.groupSize, policy.memberCount - policy.groupIndex * policy.groupSize);
  if (expected <= 0 || available.count !== expected) throw new InvocationError("contact_evidence_unavailable");
  return policy;
}
