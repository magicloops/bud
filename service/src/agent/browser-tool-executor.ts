import { and, eq, isNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { budTable, threadTable, type BudId, type MachineId } from "../db/schema.js";
import { threadMayUseMachine } from "../machines/grants.js";

export type BrowserAgentContext = {
  threadId: string;
  /** The thread's Bud. */
  budId: BudId;
  /** The machine whose browser is used: the Bud's default. Null when the Bud has none. */
  machineId: MachineId | null;
  ownerUserId: string;
  turnId: string;
  signal: AbortSignal;
  invocation?: { id: string; fence: number; workerId: string };
  callId?: string;
  waitClientId?: string;
  /** Service-created proof for a worker-authorized terminal call. Never parsed from script input. */
  cli?: { requestId: string; fingerprint: string; dispatchId: string; transportId: string; codeHash: string };
};
/** Internal control flow: emitted only after an atomic, pre-dispatch durable park. */
export class BrowserToolWait extends Error {
  constructor(readonly handoff: { handoff_id: string; viewer_path: string; wait_kind: "return_control"; invocation_id: string; session_id: string }) {
    super("browser_waiting_for_control");
  }
}
export type BrowserHandoffContext = BrowserAgentContext & {
  directive: { type: "tool_call"; tool: "browser_request_handoff"; callId: string; args: { reason: string } };
  clientId: string;
};
export type BrowserBackendResult = {
  ok: boolean;
  outcome: "completed" | "rejected" | "unknown";
  error?: string;
  data?: Record<string, unknown>;
};

export interface BrowserAgentBackend {
  available(context: BrowserAgentContext): Promise<boolean>;
  executeCell(context: BrowserAgentContext, code: string): Promise<BrowserBackendResult>;
}

async function authorize(context: BrowserAgentContext): Promise<boolean> {
  const [owned] = await db.select({ id: threadTable.threadId }).from(threadTable)
    .innerJoin(budTable, eq(threadTable.budId, budTable.budId))
    .where(and(eq(threadTable.threadId, context.threadId), eq(threadTable.budId, context.budId),
      eq(threadTable.createdByUserId, context.ownerUserId), isNull(threadTable.deletedAt),
      eq(budTable.createdByUserId, context.ownerUserId))).limit(1);
  return Boolean(owned && context.machineId && await threadMayUseMachine(context.threadId, context.machineId));
}

export class BrowserCellExecutor {
  constructor(private readonly backend: BrowserAgentBackend,
    private readonly authorized: (context: BrowserAgentContext) => Promise<boolean> = authorize) {}

  private async check(context: BrowserAgentContext): Promise<void> {
    context.signal.throwIfAborted();
    if (!context.ownerUserId || !await this.authorized(context)) throw new Error("browser_not_found");
    context.signal.throwIfAborted();
  }

  async available(context: BrowserAgentContext): Promise<boolean> {
    await this.check(context);
    return this.backend.available(context);
  }

  async execute(context: BrowserAgentContext, code: string): Promise<BrowserBackendResult> {
    await this.check(context);
    if (!context.cli?.requestId) throw new Error("browser_cli_required");
    let result: BrowserBackendResult;
    try {
      result = await this.backend.executeCell({ ...context, callId: "cli_" + context.cli.requestId }, code);
    } catch {
      context.signal.throwIfAborted();
      // Dispatch may already have happened. Never retry an ambiguous action.
      result = { ok: false, outcome: "unknown", error: "browser_outcome_unknown" };
    }
    await this.check(context);
    return result;
  }
}
