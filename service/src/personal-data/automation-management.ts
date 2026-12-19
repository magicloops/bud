import { eq } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { agentDataGrantTable as grants, type BudId } from "../db/schema.js";
import { Automations } from "./automations.js";
import { parseAutomationToolInput } from "./automation-tool-contracts.js";
import { resolveAgentAutomationDraft } from "./automation-proposal-contracts.js";
import type { AutomationDefinition } from "./automation-contracts.js";
import { DataRequestError } from "./contracts.js";

type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
export const managementCommands = {
  "automation.list": "automations_list",
  "automation.get": "automations_get",
  "automation.history": "automations_history",
  "automation.create-draft": "automations_create_draft",
  "automation.update-draft": "automations_update_draft",
  "automation.pause": "automations_pause",
} as const;
export type ManagementOperation = keyof typeof managementCommands;
export function isManagement(operation: string): operation is ManagementOperation {
  return Object.hasOwn(managementCommands, operation);
}

// Only called inside the authorized CLI settlement transaction. The owner
// lock is already held. The acting identity comes from the bound shell and live invocation.
export async function manageAutomation(tx: Transaction,
  invocation: { createdByUserId: string; budId: BudId; threadId: string },
  operation: ManagementOperation, input: unknown): Promise<Record<string, unknown>> {
  const owner = invocation.createdByUserId;
  const name = managementCommands[operation];
  const automations = new Automations();
  let result: Record<string, unknown>;
  if (name === "automations_list") {
    const scope = parseAutomationToolInput(name, input).scope ?? "thread";
    const inventory = await automations.list(owner, scope === "all" ? {} : {
      bud_id: invocation.budId, thread_id: invocation.threadId,
    }, tx);
    // Keep the inventory bounded even with the maximum instruction size.
    // A get returns the complete draft and active revision.
    const items = inventory.items.map(({ draft, active, draft_model_resolution, model_resolution, ...item }) => {
      const definition = active?.definition ?? draft;
      return { ...item, name: definition.name, event_type: definition.event_type,
        bud_id: definition.bud_id, target: definition.target };
    });
    return { ...inventory, items, scope, current_thread_id: invocation.threadId };
  } else if (name === "automations_get") {
    const value = parseAutomationToolInput(name, input);
    result = await automations.get(owner, value.automation_id, tx);
  } else if (name === "automations_history") {
    const value = parseAutomationToolInput(name, input);
    result = { automation_id: value.automation_id,
      ...await automations.history(owner, value.automation_id, { limit: value.limit, cursor: value.cursor }, tx) };
  } else if (name === "automations_create_draft") {
    const [grant] = await tx.select().from(grants).where(eq(grants.createdByUserId, owner));
    // A draft does not grant access. Absent consent still allows drafting;
    // the request-activation step requires the human's data permission.
    const common = { name: "", instruction: "", bud_id: invocation.budId, model_mode: "inherit" as const,
      origin_thread_id: invocation.threadId, model: "", reasoning_effort: "none" as const,
      target: { mode: "existing_thread" as const, thread_id: invocation.threadId },
      latest_start_seconds: 86400, max_invocations_per_day: 10 };
    const historyDays = Math.min(grant?.historyDays ?? 30, 30);
    // Schedules default to no data access; the agent requests scopes explicitly.
    const defaults = (eventType: AutomationDefinition["event_type"]): AutomationDefinition => eventType === "schedule"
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
    const definition = resolveAgentAutomationDraft(parseAutomationToolInput(name, input), defaults);
    definition.origin_thread_id = definition.bud_id === invocation.budId ? invocation.threadId : null;
    try {
      result = await automations.createInTransaction(tx, owner, definition);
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
    const value = parseAutomationToolInput(name, input);
    result = await automations.updateInTransaction(tx, owner, value.automation_id,
      { expected_version: value.expected_version, definition: value.definition });
  } else {
    const value = parseAutomationToolInput(name, input);
    result = await automations.pauseInTransaction(tx, owner, value.automation_id,
      { expected_version: value.expected_version, cancel_pending: value.cancel_pending, cancel_active: value.cancel_active });
  }
  return result;
}
