import { and, eq, isNull, sql } from "drizzle-orm";
import { lockDataOwner } from "../personal-data/grants.js";
import { db, type Database } from "../db/client.js";
import { agentInvocationTable as turns, budTable, threadTable } from "../db/schema.js";
import { AccessLog, GEOAPIFY, countRecords, queryWindow, type AccessActor } from "../personal-data/access-log.js";
import { AgentDataQueries, scopesOfTool } from "../personal-data/agent-queries.js";
import { readVersions } from "../personal-data/bud-access.js";
import { DataSources, sourcesOfScopes } from "../personal-data/sources.js";
import { DataRequestError } from "../personal-data/contracts.js";
import { loadAutomationDataCeiling } from "../personal-data/automation-policy.js";
import type { ExecutedPersonalDataTool, PersonalDataToolCallDirective } from "./contracts.js";

type Store = Omit<Database, "$client">;
async function release(owner: string, run: (store: Store) => Promise<void>) {
  await db.transaction(async tx => {
    await lockDataOwner(tx, owner);
    await run(tx);
  });
}

async function resolveReader(threadId: string, owner: string, turnId?: string, store: Store = db) {
  if (!turnId) return null;
  const [row] = await store.select({ budId: budTable.budId, invocationId: turns.id, tenantId: threadTable.tenantId,
    fence: turns.fence, origin: turns.origin }).from(threadTable)
    .innerJoin(budTable, eq(threadTable.budId, budTable.budId))
    .innerJoin(turns, and(eq(turns.threadId, threadId), eq(turns.turnId, turnId), eq(turns.budId, budTable.budId),
      eq(turns.createdByUserId, owner), eq(turns.status, "running"), isNull(turns.cancelRequestedAt),
      sql`${turns.leaseExpiresAt} > clock_timestamp()`))
    .where(and(eq(threadTable.threadId, threadId), eq(threadTable.createdByUserId, owner),
      eq(budTable.createdByUserId, owner), isNull(budTable.deletedAt), isNull(threadTable.deletedAt))).limit(1);
  return row ?? null;
}

async function validateAccess(owner: string, budId: string, tool: PersonalDataToolCallDirective["tool"], store: Store = db) {
  const scopes = scopesOfTool(tool);
  await new DataSources(store).requireOn(owner, scopes);
  return readVersions(store, owner, budId, sourcesOfScopes(scopes));
}

export class PersonalDataToolExecutor {
  constructor(private readonly queries: Pick<AgentDataQueries, "execute"> = new AgentDataQueries(),
    private readonly authorize: typeof resolveReader = resolveReader,
    private readonly ceiling = loadAutomationDataCeiling,
    private readonly log: Pick<AccessLog, "record" | "recordQuietly"> = new AccessLog(),
    private readonly permissions = validateAccess,
    private readonly deliver = release) {}

  async execute(threadId: string, directive: PersonalDataToolCallDirective, owner?: string | null, signal?: AbortSignal, turnId?: string): Promise<ExecutedPersonalDataTool> {
    let response: Record<string, unknown>;
    let summary: string;
    let errorCode: string | undefined;
    let retryable = false;
    // The access log (bud-mobile `plan/data-sources-ux`, Phase 3): every call for an owned thread
    // is recorded, refused or not, against the conversation or the automation it ran for.
    let actor: AccessActor | undefined;
    let reader: Awaited<ReturnType<typeof resolveReader>> = null;
    let automationIds: string[] | undefined;
    const entry = () => ({ ...(reader && { budId: reader.budId, invocationId: reader.invocationId, tenantId: reader.tenantId }),
      ...(automationIds && { automationIds }), owner: owner!, actor: actor!, sources: sourcesOfScopes(scopesOfTool(directive.tool)),
      operation: directive.tool, window: queryWindow(directive.args) });
    try {
      signal?.throwIfAborted();
      if (!owner || !(reader = await this.authorize(threadId, owner, turnId))) throw new DataRequestError(404, "not_found", "Owned thread not found");
      actor = { kind: "agent", ref: threadId, threadId, turnId };
      const ceiling = await this.ceiling(threadId, owner, turnId);
      if (ceiling?.automationId) actor = { kind: "automation", ref: ceiling.automationId, threadId, turnId };
      if (reader.origin === "automation" && !ceiling) throw new DataRequestError(403, "automation_authority_lost", "Automation access changed");
      automationIds = ceiling?.automationIds;
      const before = await this.permissions(owner, reader.budId, directive.tool);
      response = await this.queries.execute(owner, directive.tool, directive.args, ceiling);
      signal?.throwIfAborted();
      const initial = reader;
      const permission = (response as { permission?: { version?: number } }).permission;
      // Serialize the final check with consent edits. A refusal rolls back
      // the success event, so the log only records the actual outcome.
      await this.deliver(owner, async store => {
        await this.log.record({ ...entry(), recordCount: countRecords(response.data), policyVersion: permission?.version }, store);
        if (before !== await this.permissions(owner, initial.budId, directive.tool, store))
          throw new DataRequestError(409, "data_permission_changed", "Access changed during the query");
        const current = await this.ceiling(threadId, owner, turnId, store);
        if (current?.binding !== ceiling?.binding) throw new DataRequestError(409, "automation_changed", "Automation execution changed during the query");
        const live = await this.authorize(threadId, owner, turnId, store);
        if (!live || live.budId !== initial.budId || live.invocationId !== initial.invocationId || live.fence !== initial.fence)
          throw new DataRequestError(404, "not_found", "Owned thread not found");
        signal?.throwIfAborted();
      });
      // These two send a location (or a place the owner asked about) to Geoapify.
      if (directive.tool === "places_nearby" || directive.tool === "place_details")
        await this.log.recordQuietly({ owner, actor: { kind: "processor", ref: GEOAPIFY, threadId, turnId }, sources: ["location"],
          operation: directive.tool === "places_nearby" ? "nearby_search" : "place_details", recordCount: 1 });
      signal?.throwIfAborted();
      summary = "Queried approved personal data";
    } catch (error) {
      if (signal?.aborted) throw error;
      if (actor) await this.log.recordQuietly({ ...entry(), outcome: error instanceof DataRequestError ? error.code : "failed" });
      errorCode = error instanceof DataRequestError ? error.code : "data_query_failed";
      retryable = error instanceof DataRequestError ? error.retryable || error.statusCode === 409 : true;
      summary = error instanceof DataRequestError ? error.message : "Personal data is temporarily unavailable";
      // `reason` says who can fix it (bud-mobile `plan/data-sources-ux`): the user, never the agent.
      response = { error: errorCode, message: summary, retryable,
        ...(errorCode === "data_permission_required" ? { reason: "agent_not_allowed", permission_settings_path: "/data", approval_required: true } : {}),
        ...(errorCode === "source_off" ? { reason: "source_off", ...(error as DataRequestError).details, permission_settings_path: "/data" } : {}) };
      // Names the source for clients, which offer "Turn on" under a read refused for a setting
      // (plan phase 2b). The user can then fix it without the agent asking.
      const unavailable = errorCode === "source_off" ? (error as DataRequestError).details?.source
        : errorCode === "data_permission_required" ? (error as DataRequestError).details?.source ?? sourcesOfScopes(scopesOfTool(directive.tool))[0] : undefined;
      if (typeof unavailable === "string") {
        response.unavailable_source = unavailable;
        // For the model: the refusal alone reads as a dead end, and it then sends the user to settings.
        response.next_step = "If you have data_source_request, call it now to ask the user to turn this on. Otherwise tell the user what is missing.";
      }
    }
    return { directive, args: directive.args, summary, outputTruncationReason: null,
      result: { kind: "personal_data", ok: !errorCode, error: errorCode, retryable },
      payload: { tool: directive.tool, call_id: directive.callId, args: directive.args, kind: "personal_data",
        ok: !errorCode, summary, ...response } };
  }
}
