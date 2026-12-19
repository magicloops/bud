import { db, type Database } from "../db/client.js";
import { DataSources, sourcesOfScopes } from "./sources.js";
import { readVersions } from "./bud-access.js";
import { scopesOfTool, type AgentDataCeiling } from "./agent-queries.js";
import type { PersonalDataTool } from "./tool-names.js";
import { queryWindow, type AccessActor, type AccessEntry } from "./access-log.js";
import { DataRequestError } from "./contracts.js";

export async function validateAccess(owner: string, budId: string, tool: PersonalDataTool,
  store: Omit<Database, "$client"> = db, machineId?: string, ceiling?: AgentDataCeiling): Promise<string> {
  const scopes = scopesOfTool(tool);
  if (ceiling && !scopes.every(scope => ceiling.scopes.includes(scope)))
    throw new DataRequestError(403, "automation_data_scope", "Outside this automation's permissions");
  await new DataSources(store).requireOn(owner, scopes);
  const type = tool === "health_workouts" ? "workouts" : tool === "health_sleep" ? "sleep" : undefined;
  if (ceiling?.workoutsOnly && type === "sleep")
    throw new DataRequestError(403, "automation_data_scope", "Workout triggers cannot read sleep");
  return readVersions(store, owner, budId, sourcesOfScopes(scopes), machineId, type);
}

export function readEvent(owner: string, actor: AccessActor, tool: PersonalDataTool, args: unknown,
  reader: Pick<AccessEntry, "budId" | "invocationId" | "tenantId">, automationIds?: string[]): AccessEntry {
  return { owner, actor, budId: reader.budId, invocationId: reader.invocationId, tenantId: reader.tenantId,
    ...(automationIds && { automationIds }), sources: sourcesOfScopes(scopesOfTool(tool)),
    operation: tool, window: queryWindow(args) };
}
