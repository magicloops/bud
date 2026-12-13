import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import {
  agentDataGrantTable, agentInvocationTable as invocation, auditEventTable, budTable, machineTable, proxiedSiteTable, terminalCliActionTable as actions,
  terminalCliBindingTable as bindings, terminalCliEpochTable as epochs, terminalSessionTable as terminals,
  threadTable, threadWaitTable, transportSessionTable as transports,
} from "../db/schema.js";
import { closeDisabledSiteStreams } from "../proxy/proxied-site.js";
import { webViewCommand, deliverWebView, executeWebView, isDefaultSource, prepareWebView, type WebViewCommand } from "./web-view-cli.js";
import { getThreadMachine } from "../machines/grants.js";
import { loadAutomationDataCeiling } from "../personal-data/automation-policy.js";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type CliAction = typeof actions.$inferSelect;
type Binding = typeof bindings.$inferSelect;
export type CliSource = Pick<Binding, "machineId" | "sessionId" | "bindingId" | "transportId" | "shellGeneration">;
export type CliInput = CliSource & Pick<CliAction, "generation" | "operation" | "requestId" | "targetRequestId" | "deadline"> & { webView?: WebViewCommand };
const key = (input: Pick<CliInput, "machineId" | "requestId">) =>
  and(eq(actions.machineId, input.machineId), eq(actions.requestId, input.requestId));
const attachment = (input: CliSource) => and(eq(bindings.sessionId, input.sessionId),
  eq(bindings.bindingId, input.bindingId), eq(bindings.shellGeneration, input.shellGeneration),
  eq(bindings.machineId, input.machineId), eq(bindings.transportId, input.transportId));
const now = sql`clock_timestamp()`;

async function terminal(tx: Tx, source: CliSource) {
  // Even if another gateway still has a local tracker, only the newest
  // authenticated control connection for this machine can bind a shell.
  const [connection] = await tx.select().from(transports).where(and(
    eq(transports.machineId, source.machineId), inArray(transports.transportKind, ["websocket","h2_grpc"]),
  )).orderBy(desc(transports.connectedAt), desc(transports.transportSessionId)).limit(1).for("share");
  if (connection?.transportSessionId !== source.transportId || connection.status !== "active" || connection.closedAt) return null;
  const [row] = await tx.select({
    threadId: threadTable.threadId, budId: threadTable.budId, createdByUserId: threadTable.createdByUserId,
    tenantId: terminals.tenantId, handle: terminals.handle,
  }).from(terminals)
    .innerJoin(threadTable, and(eq(threadTable.threadId, terminals.threadId),
      eq(threadTable.createdByUserId, terminals.createdByUserId), isNull(threadTable.deletedAt)))
    .innerJoin(budTable, and(eq(budTable.budId, threadTable.budId), isNull(budTable.deletedAt),
      eq(budTable.createdByUserId, threadTable.createdByUserId)))
    .innerJoin(machineTable, and(eq(machineTable.machineId, terminals.machineId),
      eq(machineTable.createdByUserId, threadTable.createdByUserId), isNull(machineTable.deletedAt)))
    .where(and(eq(terminals.sessionId, source.sessionId), eq(terminals.machineId, source.machineId),
      isNull(terminals.closedAt), isNull(terminals.lostAt), inArray(terminals.state, ["ready","active","idle"])))
    .for("share");
  if (!row?.handle) return null;
  const machine = await getThreadMachine(row.threadId, source.machineId, tx);
  if (machine?.createdByUserId !== row.createdByUserId) return null;
  return { ...row, machine: machine.name };
}

async function authorize(tx: Tx, input: CliInput) {
  const scope = await terminal(tx, input);
  if (!scope) return null;
  const { threadId, budId, createdByUserId: owner } = scope;
  if (input.operation.startsWith("web_view.") && !await isDefaultSource(tx, threadId, budId, input.machineId, owner)) return null;
  // Hold this generation through commit. Transitions rotate it in the same
  // transaction as the invocation change, including transitions back to idle.
  const [current] = await tx.select({ generation: epochs.generation }).from(bindings)
    .innerJoin(epochs, and(eq(epochs.threadId, bindings.threadId), eq(epochs.createdByUserId, owner)))
    .where(and(attachment(input), eq(bindings.threadId, threadId), eq(bindings.budId, budId),
      eq(bindings.createdByUserId, owner), eq(epochs.generation, input.generation),
      sql`${input.deadline.toISOString()}::timestamptz > clock_timestamp()`)).for("share");
  if (!current) return null;

  const turns = await tx.select({ turn: invocation, live: sql<boolean>`${invocation.leaseExpiresAt} > clock_timestamp()` })
    .from(invocation).where(and(eq(invocation.threadId, threadId), eq(invocation.createdByUserId, owner),
      eq(invocation.budId, budId), sql`(${invocation.reservesThread} or ${invocation.status} not in ('succeeded','failed','expired','canceled'))`))
    .orderBy(desc(invocation.reservesThread)).limit(2);
  const active = turns[0];
  if (!active) {
    const [wait] = await tx.select({ id: threadWaitTable.id }).from(threadWaitTable).where(and(
      eq(threadWaitTable.waitingThreadId, threadId), eq(threadWaitTable.createdByUserId, owner),
      eq(threadWaitTable.status, "pending"))).limit(1);
    if (wait || !["context","receipt","web_view.list","web_view.open","web_view.close"].includes(input.operation)) return null;
    return { ...scope, invocationId: null, workerId: null, fence: null, ceiling: undefined };
  }
  const { turn, live } = active;
  if (!turn.reservesThread || turn.status !== "running" || !turn.workerId || !live || turn.cancelRequestedAt) return null;
  // Reuse the complete automation evidence and grant checks. No missing
  // ceiling or suspended run may downgrade to the idle path.
  if (turn.origin === "automation") {
    await tx.select({ version: agentDataGrantTable.version }).from(agentDataGrantTable)
      .where(eq(agentDataGrantTable.createdByUserId, owner)).for("share");
  }
  const ceiling = turn.origin === "automation"
    ? await loadAutomationDataCeiling(threadId, owner, turn.turnId, tx).catch(() => null) : undefined;
  if (turn.origin === "automation" && !ceiling) return null;
  // Policy and evidence reads can wait on other transactions. A lease can
  // time out without a write or notification while those queries run.
  if (!await liveLease(tx, turn.id, input.deadline)) return null;
  return { ...scope, invocationId: turn.id, workerId: turn.workerId, fence: turn.fence, ceiling };
}

async function liveLease(tx: Tx, id: string, deadline: Date) {
  const [live] = await tx.select({ id: invocation.id }).from(invocation).where(and(eq(invocation.id, id),
    sql`least(${invocation.leaseExpiresAt}, ${deadline.toISOString()}::timestamptz) > clock_timestamp()`));
  return !!live;
}

type Authority = NonNullable<Awaited<ReturnType<typeof authorize>>>;
function sameAuthority(action: CliAction, scope: Authority | null): scope is Authority {
  return !!scope && scope.createdByUserId === action.createdByUserId && scope.threadId === action.threadId &&
    scope.budId === action.budId && scope.tenantId === action.tenantId && scope.invocationId === action.invocationId &&
    scope.workerId === action.workerId && scope.fence === action.fence;
}

async function receipt(tx: Tx, input: CliInput, scope: Authority) {
  if (!input.targetRequestId) return null;
  const [row] = await tx.select({ request_id: actions.requestId, operation: actions.operation, state: actions.state })
    .from(actions).where(and(eq(actions.machineId, input.machineId), eq(actions.requestId, input.targetRequestId),
      eq(actions.threadId, scope.threadId), eq(actions.budId, scope.budId),
      eq(actions.createdByUserId, scope.createdByUserId))).limit(1);
  return row ?? null;
}

function fingerprint(input: CliInput) {
  return createHash("sha256").update(JSON.stringify([input.operation, input.targetRequestId, input.webView ? webViewCommand.parse(input.webView) : null])).digest("hex");
}

// Serialize admission counts even across concurrent gateways or a reconnect.
// Locks are released before the gateway waits for the owning worker.
async function capacity(tx: Tx, input: CliInput, scope: Authority) {
  for (const [kind, id, column, rate, outstanding] of [
    ["machine", input.machineId, actions.machineId, 64, 32],
    ["terminal", input.sessionId, actions.sessionId, 16, 8],
    ["invocation", scope.invocationId, actions.invocationId, 32, 16],
  ] as const) {
    if (!id) continue;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${"terminal-cli:" + kind + ":" + id},0))`);
    const [count] = await tx.select({
      recent: sql<number>`count(*) filter (where ${actions.createdAt} > now() - interval '1 second')::int`,
      queued: sql<number>`count(*) filter (where ${actions.state} = 'queued')::int`,
    }).from(actions).where(and(eq(column, id), sql`${actions.createdAt} > now() - interval '11 seconds'`));
    if (count.recent >= rate || count.queued >= outstanding) return false;
  }
  return true;
}

type Outcome = { state: "completed" | "denied" | "pending" | "unknown"; reference?: string };
type LocalEffect = (tx: Tx, action: CliAction, scope: Authority) => Promise<Outcome>;

// Effects run inside the claim transaction. No user or carrier wait here.
const dispatch: LocalEffect = async (tx, action, scope) => {
  if (action.operation.startsWith("web_view.")) {
    const command = webViewCommand.safeParse(action.webViewInput?.command);
    if (!command.success || action.fingerprint !== fingerprint({ ...action, webView: command.data })) return { state: "denied" };
    return executeWebView(tx, action, command.data);
  }
  if (action.operation === "context") return { state: "completed" };
  if (action.operation === "receipt" && await receipt(tx, action, scope)) return { state: "completed" };
  return { state: "denied" };
};

async function execute(tx: Tx, action: CliAction, effect: LocalEffect) {
  const scope = await authorize(tx, action);
  const result = sameAuthority(action, scope) ? await effect(tx, action, scope) : { state: "denied" as const };
  if (result.state !== "denied" && action.invocationId && !await liveLease(tx, action.invocationId, action.deadline)) {
    // Roll back local writes. A later scan will deny or expire the claim.
    throw new Error("cli_lease_lost");
  }
  const [settled] = await tx.update(actions).set({
    state: result.state, webViewInput: null, settledAt: now, outcomeRef: result.reference ?? null,
  }).where(and(key(action), eq(actions.state, "queued"), sql`${actions.deadline} > clock_timestamp()`)).returning();
  if (!settled) throw new Error("cli_claim_lost");
  await tx.insert(auditEventTable).values({
    auditEventId: "cli_" + ulid(), machineId: action.machineId, tenantId: action.tenantId,
    createdByUserId: action.createdByUserId, eventType: "terminal_cli." + action.operation,
    eventData: { thread_id: action.threadId, session_id: action.sessionId, binding_id: action.bindingId,
      request_id: action.requestId, invocation_id: action.invocationId, state: result.state },
  });
  // PostgreSQL publishes only on commit. Listeners use the key to reload.
  await tx.execute(sql`select pg_notify('bud_terminal_cli', ${"done:" + action.requestId})`);
  return settled;
}

export class TerminalCliStore {
  constructor(private readonly database: Database = db, private readonly effect: LocalEffect = dispatch) {}

  async verifySchema(): Promise<void> {
    // A partial local schema push without the triggers could otherwise
    // accept a delayed frame when a thread returns to idle.
    const check = await this.database.execute(sql`
      select count(*)::int as installed from pg_trigger
      where tgenabled in ('O', 'A') and (tgrelid, tgname) in (
        ('agent_invocation'::regclass,'cli_invocation_epoch'),
        ('thread_wait'::regclass,'cli_wait_epoch'),
        ('terminal_session'::regclass,'cli_terminal_retired'),
        ('transport_session'::regclass,'cli_transport_retired')
      )`);
    if (check.rows[0].installed !== 4) throw new Error("terminal_cli_requires_migration_0091");
    await this.database.execute(sql`select a.generation, a.web_view_input, b.shell_generation, e.generation
      from terminal_cli_action a, terminal_cli_binding b, terminal_cli_epoch e limit 0`);
  }

  private transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.database.transaction(async tx => {
      await tx.execute(sql`set local statement_timeout = '1500ms'`);
      return fn(tx);
    });
  }

  bind(source: CliSource): Promise<typeof epochs.$inferSelect | null> {
    return this.transaction(async tx => {
      const scope = await terminal(tx, source);
      if (!scope) return null;
      const { threadId, createdByUserId, tenantId, budId } = scope;
      await tx.insert(epochs).values({ threadId, createdByUserId, tenantId }).onConflictDoNothing();
      const data = { ...source, threadId, createdByUserId, tenantId, budId };
      await tx.insert(bindings).values(data).onConflictDoUpdate({ target: bindings.sessionId, set: data });
      const [row] = await tx.select().from(epochs).where(and(eq(epochs.threadId, threadId),
        eq(epochs.createdByUserId, createdByUserId)));
      return row ?? null;
    });
  }

  async isDisabled(id: string): Promise<boolean> {
    const [site] = await this.database.select({ enabled: proxiedSiteTable.enabled }).from(proxiedSiteTable)
      .where(eq(proxiedSiteTable.proxiedSiteId, id));
    return site?.enabled === false;
  }

  async retire(source: CliSource): Promise<void> {
    await this.database.delete(bindings).where(attachment(source));
  }

  async generations(transportId: string): Promise<Array<{ sessionId: string; bindingId: string; generation: string }>> {
    return this.database.select({ sessionId: bindings.sessionId, bindingId: bindings.bindingId,
      generation: epochs.generation }).from(bindings)
      .innerJoin(epochs, eq(epochs.threadId, bindings.threadId)).where(eq(bindings.transportId, transportId));
  }

  admit(input: CliInput, current: () => boolean): Promise<CliAction | "denied" | "busy"> {
    return this.transaction(async tx => {
      const scope = await authorize(tx, input);
      if (!scope || !current()) return "denied" as const;
      if (!await capacity(tx, input, scope)) return "busy" as const;
      if (!current()) return "denied" as const;
      const { webView, ...source } = input;
      if (webView ? webView.operation !== input.operation : input.operation.startsWith("web_view.")) return "denied" as const;
      const webViewInput = webView ? await prepareWebView(tx, { ...scope, machineId: input.machineId }, webView) : null;
      if (!current()) return "denied" as const;
      const [action] = await tx.insert(actions).values({
        ...source, webViewInput, createdByUserId: scope.createdByUserId, tenantId: scope.tenantId,
        threadId: scope.threadId, budId: scope.budId, invocationId: scope.invocationId,
        workerId: scope.workerId, fence: scope.fence, fingerprint: fingerprint(input), state: "queued",
      }).onConflictDoNothing().returning();
      // The CLI never retransmits a command. Even an identical duplicate
      // must recover through a separately authorized receipt lookup.
      if (!action) return "denied" as const;
      if (action.workerId) {
        await tx.execute(sql`select pg_notify('bud_terminal_cli', ${"work:" + action.workerId})`);
        return action;
      }
      return execute(tx, action, this.effect);
    });
  }

  async cancel(input: CliInput): Promise<void> {
    await this.database.update(actions).set({ state: "canceled", webViewInput: null, settledAt: now }).where(and(
      key(input), eq(actions.bindingId, input.bindingId), eq(actions.transportId, input.transportId),
      eq(actions.generation, input.generation), eq(actions.state, "queued")));
  }

  async work(workerId: string): Promise<boolean> {
    return this.transaction(async tx => {
      const [next] = await tx.select().from(actions).where(and(eq(actions.workerId, workerId),
        eq(actions.state, "queued"), sql`${actions.deadline} > clock_timestamp()`))
        .orderBy(asc(actions.createdAt)).limit(1).for("update", { skipLocked: true });
      if (!next) return false;
      await execute(tx, next, this.effect);
      return true;
    });
  }

  async expire(): Promise<void> {
    await this.database.update(actions).set({ state: "expired", webViewInput: null, settledAt: now })
      .where(and(eq(actions.state, "queued"), lt(actions.deadline, now)));
  }

  async outcome(action: CliAction): Promise<CliAction["state"] | undefined> {
    const [row] = await this.database.select({ state: actions.state, ref: actions.outcomeRef }).from(actions).where(key(action));
    // The gateway can observe completion by polling even if its LISTEN connection dropped.
    if (action.operation === "web_view.disable" && row?.state === "completed" && row.ref) {
      const { site } = JSON.parse(row.ref);
      if (typeof site === "string" && await this.isDisabled(site)) closeDisabledSiteStreams(site);
    }
    return row?.state;
  }

  deliver(action: CliAction, webView?: WebViewCommand): Promise<{ code: string; result?: Record<string, unknown> } | null> {
    return this.transaction(async tx => {
      const [record] = await tx.select().from(actions).where(key(action));
      if (!record || record.fingerprint !== fingerprint({ ...action, webView }) || record.bindingId !== action.bindingId ||
        record.generation !== action.generation || record.transportId !== action.transportId) return null;
      const scope = await authorize(tx, record);
      if (!sameAuthority(record, scope)) return null;
      if (record.state === "pending" || record.state === "unknown") return { code: record.state.toUpperCase() };
      if (webView && record.state === "denied" && record.outcomeRef) return { code: record.outcomeRef };
      if (record.state !== "completed") return null;
      if (webView) {
        const result = await deliverWebView(tx, record, webView);
        if (Buffer.byteLength(JSON.stringify(result)) > 60_000) return { code: "web_view_list_too_large" };
        return { code: "OK", result };
      }
      const result = record.operation === "receipt" ? await receipt(tx, record, scope)
        : { machine: scope.machine, terminal: scope.handle, available: true };
      return result ? { code: "OK", result } : null;
    });
  }
}
