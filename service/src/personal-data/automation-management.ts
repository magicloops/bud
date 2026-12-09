import { invocationTimingTransaction } from "../agent/invocation-timing.js";
import { and, eq, isNull, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { db, type Database } from "../db/client.js";
import { agentInvocationTable as invocations, agentInvocationActionTable as actions,
  dataOwnerStateTable as owners, agentDataGrantTable as grants, threadTable as threads, budTable as buds } from "../db/schema.js";
import { Automations } from "./automations.js";
import { parseAutomationToolInput } from "./automation-tool-contracts.js";
import { resolveAgentAutomationDraft } from "./automation-proposal-contracts.js";
import type { AutomationDefinition } from "./automation-contracts.js";
import type { AutomationProposalContext } from "./automation-proposals.js";
import { DataRequestError } from "./contracts.js";
import { currentNotificationDestination } from "../initiative/repository.js";

type Mutation = "automations_create_draft" | "automations_update_draft" | "automations_pause";
type Read = "automations_list" | "automations_get" | "automations_history";

/** Service-only management authority, inherited from the active human turn. */
export class AutomationManagement {
  constructor(private readonly database: Database = db) {}

  private async assertReadAuthority(context: AutomationProposalContext, name: Read) {
    const [row] = await this.database.select({ origin: invocations.origin, threadId: invocations.threadId, budId: invocations.budId }).from(invocations)
      .innerJoin(threads, and(eq(threads.threadId, invocations.threadId), eq(threads.createdByUserId, context.owner), isNull(threads.deletedAt)))
      .innerJoin(buds, and(eq(buds.budId, invocations.budId), eq(buds.createdByUserId, context.owner)))
      .innerJoin(actions, and(eq(actions.invocationId, invocations.id), eq(actions.createdByUserId, context.owner),
        eq(actions.callId, context.callId), eq(actions.kind, name), eq(actions.status, "intent"), eq(actions.fence, context.fence)))
      .where(and(eq(invocations.id, context.invocationId), eq(invocations.createdByUserId, context.owner),
        eq(invocations.workerId, context.workerId), eq(invocations.fence, context.fence), eq(invocations.status, "running"),
        isNull(invocations.cancelRequestedAt), sql`${invocations.leaseExpiresAt} > clock_timestamp()`));
    if (!row) throw new DataRequestError(409, "invocation_unavailable", "Invocation no longer owns this operation");
    if (row.origin !== "human") throw new DataRequestError(403, "automation_management_origin_denied", "Automated runs cannot manage standing work");
    return row;
  }

  async read(context: AutomationProposalContext, name: Read, input: unknown) {
    const args = parseAutomationToolInput(name, input);
    const invocation = await this.assertReadAuthority(context, name);
    const automations = new Automations(this.database);
    let result: Record<string, unknown>;
    if (name === "automations_list") {
      const scope = parseAutomationToolInput(name, args).scope ?? "thread";
      result = { ...await automations.list(context.owner, scope === "all" ? {} : {
        bud_id: invocation.budId, thread_id: invocation.threadId,
      }), scope, current_thread_id: invocation.threadId };
    }
    else if (name === "automations_get") {
      const value = parseAutomationToolInput(name, args);
      result = await automations.get(context.owner, value.automation_id);
    } else {
      const value = parseAutomationToolInput(name, args);
      result = await automations.history(context.owner, value.automation_id, { limit: value.limit, cursor: value.cursor });
    }
    // A canceled/fenced/deleted conversation cannot receive a late read result.
    await this.assertReadAuthority(context, name);
    return result;
  }

  async mutate(context: AutomationProposalContext, name: Mutation, input: unknown) {
    const args = parseAutomationToolInput(name, input);
    return invocationTimingTransaction(this.database, async tx => {
      await tx.insert(owners).values({ createdByUserId: context.owner }).onConflictDoNothing();
      await tx.select().from(owners).where(eq(owners.createdByUserId, context.owner)).for("update");
      const [row] = await tx.select({ invocation: invocations }).from(invocations)
        .innerJoin(threads, and(eq(threads.threadId, invocations.threadId), eq(threads.createdByUserId, context.owner), isNull(threads.deletedAt)))
        .innerJoin(buds, and(eq(buds.budId, invocations.budId), eq(buds.createdByUserId, context.owner)))
        .where(and(eq(invocations.id, context.invocationId), eq(invocations.createdByUserId, context.owner),
          eq(invocations.workerId, context.workerId), eq(invocations.fence, context.fence), eq(invocations.status, "running"),
          isNull(invocations.cancelRequestedAt), sql`${invocations.leaseExpiresAt} > clock_timestamp()`)).for("update", { of: invocations });
      if (!row) throw new DataRequestError(409, "invocation_unavailable", "Invocation no longer owns this operation");
      if (row.invocation.origin !== "human") throw new DataRequestError(403, "automation_management_origin_denied", "Automated runs cannot manage standing work");
      const [action] = await tx.select().from(actions).where(and(eq(actions.invocationId, context.invocationId), eq(actions.callId, context.callId),
        eq(actions.createdByUserId, context.owner), eq(actions.fence, context.fence), eq(actions.kind, name), eq(actions.status, "intent")));
      if (!action) throw new DataRequestError(409, "automation_management_intent_required", "A current management tool intent is required");
      if (action.evidence?.automation_management_receipt) {
        if (!isDeepStrictEqual(action.evidence.args, args)) throw new DataRequestError(409, "automation_management_conflict", "The recorded operation has different arguments");
        return action.evidence.result as Record<string, unknown>;
      }
      const automations = new Automations(this.database);
      let result: Record<string, unknown>;
      if (name === "automations_create_draft") {
        let draft = parseAutomationToolInput("automations_create_draft", args);
        if ("notification" in draft && draft.notification && !draft.notification.connection_id) {
          const destination = await currentNotificationDestination(tx, context.owner);
          draft = parseAutomationToolInput("automations_create_draft", { ...draft, bud_id: draft.bud_id ?? destination.bud_id,
            target: draft.target ?? (draft.event_type === "initiative" ? { mode: "new_thread" as const }
              : { mode: "existing_thread" as const, thread_id: destination.thread_id }),
            notification: { channel: "imessage", connection_id: destination.connection_id, thread_id: destination.thread_id } });
        }
        const [grant] = await tx.select().from(grants).where(eq(grants.createdByUserId, context.owner));
        // A draft does not grant access. Absent consent still allows drafting;
        // the request-activation step requires the human's data permission.
        const common = { name: "", instruction: "", bud_id: row.invocation.budId, model_mode: "inherit" as const,
          origin_thread_id: row.invocation.threadId, model: "", reasoning_effort: "none" as const,
          target: { mode: "existing_thread" as const, thread_id: row.invocation.threadId },
          latest_start_seconds: 86400, max_invocations_per_day: 10 };
        const historyDays = Math.min(grant?.historyDays ?? 30, 30);
        // Schedules default to no data access; the agent requests scopes explicitly.
        const defaults = (eventType: AutomationDefinition["event_type"]): AutomationDefinition => eventType === "initiative"
          ? { ...common, event_type: "initiative", target: { mode: "new_thread" }, max_invocations_per_day: 100,
            initiative: { google: [], conversation_history: true },
            notification: { channel: "imessage", connection_id: "", thread_id: row.invocation.threadId },
            data_access: { scopes: [], history_days: historyDays } }
          : eventType === "schedule"
          ? { ...common, event_type: "schedule", schedule: { local_time: "09:00", weekdays: [1, 2, 3, 4, 5, 6, 7], timezone: "UTC" },
            data_access: { scopes: [], history_days: historyDays } }
          : eventType === "workout.completed"
          ? { ...common, event_type: "workout.completed", workout_filter: { activity_types: [], min_duration_minutes: 0 },
            max_event_age_seconds: 21_600, data_access: { scopes: ["health.read"], history_days: historyDays } }
          : eventType === "place.arrived" || eventType === "place.departed"
          ? { ...common, event_type: eventType, place_trigger: { place_ids: [] }, max_event_age_seconds: 3600,
            data_access: { scopes: ["location.read"], history_days: historyDays } }
          : eventType === "visit.ended"
          ? { ...common, event_type: "visit.ended", visit_filter: { place_ids: [], min_duration_minutes: 0 }, max_event_age_seconds: 21_600,
            data_access: { scopes: ["location.read"], history_days: historyDays } }
          : { ...common, event_type: "contact.added", sources: { source_ids: [] },
            data_access: { scopes: ["contacts.read"], history_days: historyDays } };
        const definition = resolveAgentAutomationDraft(draft, defaults);
        definition.origin_thread_id = definition.bud_id === row.invocation.budId ? row.invocation.threadId : null;
        try {
          result = await automations.createInTransaction(tx, context.owner, definition);
        } catch (error) {
          if (error instanceof DataRequestError && error.code === "invalid_automation_model") {
            throw new DataRequestError(400, error.code,
              `Unsupported automation selection: model=${definition.model}, reasoning_effort=${definition.reasoning_effort}. ` +
              "Omit model and reasoning_effort to follow the conversation model, or set model_mode=inherit. " +
              "Preserve explicit user choices; if an override was requested, select a supported model/reasoning combination instead of silently substituting.");
          }
          throw error;
        }
      } else if (name === "automations_update_draft") {
        const value = parseAutomationToolInput(name, args);
        result = await automations.updateInTransaction(tx, context.owner, value.automation_id,
          { expected_version: value.expected_version, definition: value.definition });
      } else {
        const value = parseAutomationToolInput(name, args);
        result = await automations.pauseInTransaction(tx, context.owner, value.automation_id,
          { expected_version: value.expected_version, cancel_pending: value.cancel_pending, cancel_active: value.cancel_active });
      }
      // Keep the intent unresolved until transcript persistence. A crash retains
      // the receipt for review; a same-lease retry returns it without mutating.
      // Normalize dates to JSON before both storage and first result delivery.
      const receipt = JSON.parse(JSON.stringify(result)) as Record<string, unknown>;
      await tx.update(actions).set({ evidence: { automation_management_receipt: true, args, result: receipt } })
        .where(eq(actions.id, action.id));
      return receipt;
    });
  }
}
