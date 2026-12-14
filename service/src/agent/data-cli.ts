import { createHash } from "node:crypto";
import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import type { Database } from "../db/client.js";
import { terminalCliActionTable as actions } from "../db/schema.js";
import { countRecords, AccessLog } from "../personal-data/access-log.js";
import { readEvent, validateAccess } from "../personal-data/agent-access.js";
import { AgentDataQueries, type AgentDataCeiling } from "../personal-data/agent-queries.js";
import { CLI_VERSION } from "./cli-version.js";
import { DataRequestError } from "../personal-data/contracts.js";
import type { CliAction } from "./terminal-cli-store.js";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const page = { limit: z.number().int().min(1).max(200).optional(), cursor: z.string().regex(/^[A-Za-z0-9_-]{1,512}$/).optional() };
export const contactCommand = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("contacts.search"), args: z.object({ ...page,
    search: z.string().max(200).refine(s => !s.includes("\0")).optional(),
    visibility: z.enum(["visible", "hidden", "all"]).optional() }).strict() }),
  z.object({ operation: z.literal("contacts.get"), args: z.object({ contact_id: id, revision_id: id.optional() }).strict() }),
  z.object({ operation: z.literal("contacts.history"), args: z.object({ ...page, contact_id: id }).strict() }),
]);
export type ContactCommand = z.infer<typeof contactCommand>;
const tools = { "contacts.search": "contacts_search", "contacts.get": "contacts_get", "contacts.history": "contacts_history" } as const;
export function contactOperation(value: string): value is ContactCommand["operation"] {
  return Object.hasOwn(tools, value);
}

type ReadScope = { createdByUserId: string; budId: string; threadId: string; tenantId: string | null;
  invocationId: string | null; turnId?: string; ceiling?: AgentDataCeiling };
type Request = Pick<CliAction, "machineId" | "sessionId" | "requestId" | "operation">;

// No search strings, contact IDs or hashes of either in the action. The
// worker only needs a stable proof of the effective permission at admission.
export async function readProof(tx: Tx, input: Request, scope: ReadScope): Promise<string | null> {
  if (!scope.invocationId || !contactOperation(input.operation)) return null;
  const version = await validateAccess(scope.createdByUserId, scope.budId, tools[input.operation], tx, input.machineId, scope.ceiling);
  return createHash("sha256").update(JSON.stringify([scope.createdByUserId, scope.budId,
    input.machineId, version, scope.ceiling ?? null])).digest("hex");
}

export async function logRead(tx: Tx, input: Request, scope: ReadScope, outcome: string,
  recordCount?: number, policyVersion?: number): Promise<void> {
  if (!contactOperation(input.operation) || !scope.invocationId) return;
  const automation = scope.ceiling?.automationId;
  const event = readEvent(scope.createdByUserId, { kind: automation ? "automation" : "agent",
    ref: automation ?? scope.threadId, threadId: scope.threadId, turnId: scope.turnId },
    tools[input.operation], undefined, { ...scope, invocationId: scope.invocationId }, scope.ceiling?.automationIds);
  await new AccessLog(tx).record({ ...event, channel: "cli", requestId: input.requestId, machineId: input.machineId,
    terminalSessionId: input.sessionId, outcome, recordCount, policyVersion }, tx);
}

export function readError(error: unknown): string {
  if (!(error instanceof DataRequestError)) throw error;
  switch (error.code) {
    case "not_found": case "invalid_cursor": case "projection_too_large": case "source_off":
    case "read_budget_exceeded": case "data_permission_required": return error.code;
    default: return "DENIED";
  }
}

// Only the gateway holding the original request ever sees the filter and
// result. Reserve space for the bounded metadata and both wire envelopes.
export async function queryContacts(tx: Tx, action: CliAction, command: ContactCommand, ceiling?: AgentDataCeiling) {
  const queries = AgentDataQueries.forContacts(tx);
  const response = await queries.execute(action.createdByUserId, tools[command.operation], command.args, ceiling,
    { cursorBinding: "cli:" + action.fingerprint, pageBytes: 252 * 1024 });
  const result = { ...response, operation: command.operation };
  const rows = countRecords(response.data) ?? 0;
  const bytes = Buffer.byteLength(JSON.stringify({ version: CLI_VERSION, request_id: action.requestId, result, code: null }));
  if (bytes > 255 * 1024) throw new DataRequestError(413, "projection_too_large", "Contact exceeds CLI limit");
  return { result, rows, bytes };
}

// Called under the owner's release lock, shared by all terminals and gateways.
// Only committed successful deliveries count. Never refund a lost response.
export async function checkBudget(tx: Tx, invocationId: string, rows: number, bytes: number): Promise<void> {
  const [used] = await tx.select({ rows: sql<number>`coalesce(sum(${actions.readRows}),0)::int`,
    bytes: sql<number>`coalesce(sum(${actions.readBytes}),0)::int` }).from(actions)
    .where(eq(actions.invocationId, invocationId));
  if (used.rows + rows > 1000 || used.bytes + bytes > 2 * 1024 * 1024)
    throw new DataRequestError(403, "read_budget_exceeded", "Turn read limit reached");
}
