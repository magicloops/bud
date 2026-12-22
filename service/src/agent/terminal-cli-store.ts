import { contentContext, contentFailure, contentMirror, isContent, prepareContent, type ContentCommand } from "./content-cli.js";
import { DatabaseBudContentPointer, getBudRepository } from "../bud-content/index.js";
import { DelegationError, isThreadCommand, ThreadCommands } from "./thread-cli.js";
import { lockThreadWaitOwner } from "./thread-waits.js";
import { isManagement, manageAutomation } from "../personal-data/automation-management.js";
import { invocationTimingTransaction } from "./invocation-timing.js";
import { integrationCommand, isIntegration, runIntegration, type Integration } from "./integration-cli.js";
import type { GoogleTasks } from "../google/mcp-tasks.js";
import type { BrowserAgentContext, BrowserBackendResult } from "./browser-tool-executor.js";
import { handoffTarget } from "./cli-wait.js";
import type { BrowserCliInput } from "./browser-cli.js";
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, notInArray, isNull, lt, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db, type Database } from "../db/client.js";
import {
  budMachineTable, agentDataGrantTable, agentInvocationTable as invocation, auditEventTable, budTable, machineTable, proxiedSiteTable, terminalCliActionTable as actions,
  terminalCliBindingTable as bindings, terminalCliEpochTable as epochs, terminalSessionTable as terminals,
  threadTable, threadWaitTable, transportSessionTable as transports,
} from "../db/schema.js";
import { closeDisabledSiteStreams } from "../proxy/proxied-site.js";
import { webViewCommand, deliverWebView, executeWebView, isDefaultSource, prepareWebView, type WebViewCommand } from "./web-view-cli.js";
import { getThreadMachine } from "../machines/grants.js";
import { Geoapify } from "../personal-data/geoapify.js";
import { AccessLog, GEOAPIFY } from "../personal-data/access-log.js";
import { canonicalJson, DataRequestError } from "../personal-data/contracts.js";
import { lockDataOwner } from "../personal-data/grants.js";
import { checkBudget, dataCommand, dataOperation, logRead, queryData, readError, readProof, type DataCommand } from "./data-cli.js";
import { loadAutomationDataCeiling } from "../personal-data/automation-policy.js";

type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];
export type CliAction = typeof actions.$inferSelect;
type Binding = typeof bindings.$inferSelect;
export type CliSource = Pick<Binding, "machineId" | "sessionId" | "bindingId" | "transportId" | "shellGeneration">;
export type CliInput = CliSource & Pick<CliAction, "generation" | "operation" | "requestId" | "targetRequestId" | "deadline"> & { content?: ContentCommand; delegation?: Record<string, unknown>; automation?: Record<string, unknown>; integration?: Integration; permission?: Record<string, unknown>; personalData?: DataCommand; webView?: WebViewCommand; browser?: BrowserCliInput; handoff?: { reason: string; boot: string } };
const permissions = ["app.request", "source.request", "automation.request-activation", "automation.request-existing-contacts"] as const;
const waitOperations: CliAction["operation"][] = ["browser.handoff", ...permissions];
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
  if ((input.operation.startsWith("web_view.") || input.operation.startsWith("browser.")) && !await isDefaultSource(tx, threadId, budId, input.machineId, owner)) return null;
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
  const mayPublish = turn.origin === "human" || turn.origin === "agent";
  if (input.operation === "content.publish" && !mayPublish) return null;
  if (isThreadCommand(input.operation) && turn.origin === "automation") return null;
  if ((isManagement(input.operation) || waitOperations.includes(input.operation) || input.operation.startsWith("google.")) && turn.origin !== "human") return null;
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
  return { ...scope, mayPublish, turnId: turn.turnId, invocationId: turn.id, workerId: turn.workerId, fence: turn.fence, ceiling: ceiling ?? undefined };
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

async function machineGrant(tx: Tx, scope: Authority, machine: CliAction["machineId"]) {
  const [row] = await tx.select({ id: budMachineTable.grantId }).from(budMachineTable).where(and(
    eq(budMachineTable.budId, scope.budId), eq(budMachineTable.machineId, machine),
    eq(budMachineTable.createdByUserId, scope.createdByUserId))).for("share");
  return row?.id ?? "";
}

async function receipt(tx: Tx, input: CliInput, scope: Authority) {
  if (!input.targetRequestId) return null;
  const [row] = await tx.select({ request_id: actions.requestId, operation: actions.operation,
    state: sql<string>`case
      when ${actions.operation} like 'google.%' and ${actions.state}='pending' then
        coalesce((select case when g.status='dispatching' then 'unknown'
          when g.status in ('review','approved') and g.expires_at < clock_timestamp() then 'expired'
          when g.status='review' then 'pending' else g.status end from google_agent_task g
          where g.id=${actions.outcomeRef} and g.created_by_user_id=${actions.createdByUserId}
          and g.invocation_id=${actions.invocationId}), 'canceled')
      when ${actions.operation}='automation.request-activation' and ${actions.state}='pending' then
        coalesce((select p.status from automation_proposal p where p.id=${actions.outcomeRef}
          and p.created_by_user_id=${actions.createdByUserId} and p.invocation_id=${actions.invocationId}), 'canceled')
      when ${actions.operation}='automation.request-existing-contacts' and ${actions.state}='pending' then
        coalesce((select p.status from automation_bootstrap_proposal p where p.id=${actions.outcomeRef}
          and p.created_by_user_id=${actions.createdByUserId} and p.invocation_id=${actions.invocationId}), 'canceled')
      when ${actions.operation}='app.request' and ${actions.state}='pending' then
        coalesce((select r.status from data_access_request r where r.id=${actions.outcomeRef}
          and r.created_by_user_id=${actions.createdByUserId} and r.invocation_id=${actions.invocationId}), 'canceled')
      when ${actions.operation}='source.request' and ${actions.state}='pending' then
        coalesce((select r.status from data_source_request r where r.id=${actions.outcomeRef}
          and r.created_by_user_id=${actions.createdByUserId} and r.invocation_id=${actions.invocationId}), 'canceled')
      when ${actions.operation}='browser.handoff' and ${actions.state}='pending' then
      coalesce((select case h.status when 'returned' then 'completed' else h.status end from browser_handoff h
        where h.id=${actions.outcomeRef} and h.created_by_user_id=${actions.createdByUserId}
        and h.invocation_id=${actions.invocationId}), 'canceled') else ${actions.state} end` })
    .from(actions).where(and(eq(actions.machineId, input.machineId), eq(actions.requestId, input.targetRequestId),
      eq(actions.threadId, scope.threadId), eq(actions.budId, scope.budId),
      eq(actions.createdByUserId, scope.createdByUserId))).limit(1);
  return row ?? null;
}

function fingerprint(input: CliInput, grant?: string) {
  if (input.content) return createHash("sha256").update(JSON.stringify([grant, input.content])).digest("hex");
  const local = input.automation ?? input.delegation;
  const args = local ? [grant, canonicalJson(local)] : input.permission ? [grant, canonicalJson(input.permission)] : input.handoff ? input.handoff.reason : input.browser ? [input.browser.summary, input.browser.code]
    : input.webView ? webViewCommand.parse(input.webView) : null;
  return createHash("sha256").update(JSON.stringify([input.operation, input.targetRequestId, args])).digest("hex");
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
      queued: sql<number>`count(*) filter (where ${actions.state} in ('queued','ready'))::int`,
    }).from(actions).where(and(eq(column, id), sql`${actions.createdAt} > now() - interval '75 seconds'`));
    if (count.recent >= rate || count.queued >= outstanding) return false;
  }
  return true;
}

type Outcome = { state: "ready" | "completed" | "denied" | "pending" | "unknown"; reference?: string };
type LocalEffect = (tx: Tx, action: CliAction, scope: Authority) => Promise<Outcome>;

// Effects run inside the claim transaction. No user or carrier wait here.
const dispatch: LocalEffect = async (tx, action, scope) => {
  if (isContent(action.operation) || isThreadCommand(action.operation) || isManagement(action.operation) || isIntegration(action.operation)) return { state: "ready" };
  if (dataOperation(action.operation)) {
    const code = await checkRead(tx, action, scope);
    if (!code) return { state: "ready" };
    await logRead(tx, action, scope, code);
    return { state: "denied" };
  }
  // Only the leased worker may release a browser command to the gateway.
  // The script stays on its originating connection, never in the queue.
  if (action.operation === "browser.exec") return { state: "ready" };
  if (action.operation.startsWith("web_view.")) {
    const command = webViewCommand.safeParse(action.webViewInput?.command);
    if (!command.success || action.fingerprint !== fingerprint({ ...action, webView: command.data })) return { state: "denied" };
    return executeWebView(tx, action, command.data);
  }
  if (action.operation === "context") return { state: "completed" };
  if (action.operation === "receipt" && await receipt(tx, action, scope)) return { state: "completed" };
  return { state: "denied" };
};

async function checkRead(tx: Tx, action: CliAction, scope: Authority) {
  try { return await readProof(tx, action, scope) === action.fingerprint ? null : "DENIED"; }
  catch (error) { return readError(error); }
}

async function execute(tx: Tx, action: CliAction, effect: LocalEffect) {
  const scope = await authorize(tx, action);
  const result = sameAuthority(action, scope) ? await effect(tx, action, scope) : { state: "denied" as const };
  if (result.state !== "denied" && action.invocationId && !await liveLease(tx, action.invocationId, action.deadline)) {
    // Roll back local writes. A later scan will deny or expire the claim.
    throw new Error("cli_lease_lost");
  }
  const [settled] = await tx.update(actions).set({
    state: result.state, webViewInput: null, settledAt: result.state === "ready" ? null : now, outcomeRef: result.reference ?? null,
  }).where(and(key(action), eq(actions.state, "queued"), sql`${actions.deadline} > clock_timestamp()`)).returning();
  if (!settled) throw new Error("cli_claim_lost");
  if (result.state !== "ready") await audit(tx, action, result.state);
  // PostgreSQL publishes only on commit. Listeners use the key to reload.
  await tx.execute(sql`select pg_notify('bud_terminal_cli', ${"done:" + action.requestId})`);
  return settled;
}

async function audit(tx: Tx, action: CliAction, state: CliAction["state"], target?: Record<string, unknown>) {
  await tx.insert(auditEventTable).values({
    auditEventId: "cli_" + ulid(), machineId: action.machineId, tenantId: action.tenantId,
    createdByUserId: action.createdByUserId, eventType: "terminal_cli." + action.operation,
    eventData: { thread_id: action.threadId, session_id: action.sessionId, binding_id: action.bindingId,
      request_id: action.requestId, invocation_id: action.invocationId, state, ...target },
  });
}

// Called only by the invocation worker with its running lease locked.
// Settlement and the domain's continuation are part of the same transaction.
export async function claimCliWait(tx: Tx, turn: typeof invocation.$inferSelect): Promise<{
  id: string; target: NonNullable<CliAction["handoffInput"]>; action: CliAction;
} | null> {
  if (turn.origin !== "human" || !turn.workerId) return null;
  const candidates = await tx.select().from(actions).where(and(
    eq(actions.invocationId, turn.id), eq(actions.workerId, turn.workerId), eq(actions.fence, turn.fence),
    eq(actions.createdByUserId, turn.createdByUserId), eq(actions.threadId, turn.threadId),
    eq(actions.operation, "browser.handoff"), eq(actions.state, "queued"), sql`${actions.deadline} > clock_timestamp()`))
    .orderBy(asc(actions.createdAt), asc(actions.requestId)).limit(16).for("update", { skipLocked: true });
  for (const action of candidates) {
    const expected = action.handoffInput;
    const scope = expected && action.fingerprint === fingerprint({ ...action, handoff: expected })
      ? await authorize(tx, action) : null;
    const target = expected && sameAuthority(action, scope) ? await handoffTarget(tx, action, expected, true) : null;
    const valid = target && expected && target.session === expected.session && target.generation === expected.generation &&
      target.control === expected.control && target.browser === expected.browser && target.epoch === expected.epoch;
    const id = valid ? ulid() : null;
    const state = id ? "pending" : "denied";
    const [settled] = await tx.update(actions).set({ state, handoffInput: null, outcomeRef: id, settledAt: now })
      .where(and(key(action), eq(actions.state, "queued"), sql`${actions.deadline} > clock_timestamp()`)).returning();
    if (!settled) continue;
    await audit(tx, action, state);
    await tx.execute(sql`select pg_notify('bud_terminal_cli', ${"done:" + action.requestId})`);
    if (id && target) return { id, target, action };
  }
  return null;
}

// Permission prompts attach to a dispatched terminal call only. The worker
// holds the owner and invocation locks in that order before claiming.
export async function claimPermission(tx: Tx, turn: typeof invocation.$inferSelect) {
  if (turn.origin !== "human" || !turn.workerId) return;
  const [row] = await tx.select().from(actions).where(and(eq(actions.invocationId, turn.id),
    eq(actions.workerId, turn.workerId), eq(actions.fence, turn.fence),
    eq(actions.createdByUserId, turn.createdByUserId), eq(actions.threadId, turn.threadId),
    inArray(actions.operation, [...permissions]), eq(actions.state, "queued"),
    sql`${actions.deadline} > clock_timestamp()`)).orderBy(asc(actions.createdAt), asc(actions.requestId))
    .limit(1).for("update", { skipLocked: true });
  if (!row) return;
  const permission = row.permissionInput;
  const scope = await authorize(tx, row);
  if (!permission || !sameAuthority(row, scope) ||
      row.fingerprint !== fingerprint({ ...row, permission }, await machineGrant(tx, scope, row.machineId))) {
    await settlePermission(tx, row, "denied");
    return;
  }
  return { row, permission };
}

export async function settlePermission(tx: Tx, row: CliAction, state: "pending" | "denied" | "completed", outcomeRef?: string) {
  const [saved] = await tx.update(actions).set({ state, permissionInput: null, outcomeRef, settledAt: now })
    .where(and(key(row), eq(actions.state, "queued"))).returning();
  if (!saved) throw new Error("cli_claim_lost");
  await audit(tx, row, state);
  await tx.execute(sql`select pg_notify('bud_terminal_cli', ${"done:" + row.requestId})`);
}

// The runtime owns live terminal commands. The database owns durable
// cancellation. Only interrupt after the cancellation transaction commits.
const interrupts = new WeakMap<Database, (threadId: string) => Promise<void>>();
export function registerCliInterrupt(database: Database, interrupt: (threadId: string) => Promise<void>) {
  interrupts.set(database, interrupt);
  return () => { if (interrupts.get(database) === interrupt) interrupts.delete(database); };
}

export class TerminalCliStore {
  constructor(private readonly database: Database = db, private readonly effect: LocalEffect = dispatch,
    private readonly geoapify = new Geoapify(), private readonly google?: GoogleTasks,
    private readonly contentRepository = getBudRepository) {}

  // One-shot capability keyed by the original in-memory admission. A row
  // loaded by another connection, a receipt or a retry cannot redeem it.
  private readonly contentCommands = new WeakMap<CliAction, { command: ContentCommand; grant: string }>();
  private readonly localCommands = new WeakMap<CliAction, Record<string, unknown>>();
  private readonly integrations = new WeakMap<CliAction, { command: Integration; grant: string; turnId: string }>();
  private readonly reads = new WeakMap<CliAction, DataCommand>();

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
    // 0099 extends only constraints. A column probe alone cannot distinguish
    // 0098, which rejects Health actions after the CLI has already bound.
    const health = await this.database.execute(sql`
      select count(*)::int as installed from pg_constraint
      where conrelid = 'terminal_cli_action'::regclass
        and conname in ('cli_action_operation', 'cli_action_read_budget', 'cli_action_state')
        and pg_get_constraintdef(oid) like '%health.workouts%'
        and pg_get_constraintdef(oid) like '%health.sleep%'`);
    if (health.rows[0].installed !== 3) throw new Error("terminal_cli_requires_migration_0099");
    const permission = await this.database.execute(sql`select 1 from pg_constraint
      where conrelid='terminal_cli_action'::regclass and conname='cli_action_operation'
      and pg_get_constraintdef(oid) like '%app.request%' and pg_get_constraintdef(oid) like '%source.request%'`);
    if (!permission.rowCount) throw new Error("terminal_cli_requires_migration_0100");
    const integrations = await this.database.execute(sql`select count(*)::int as installed from pg_constraint
      where conrelid='terminal_cli_action'::regclass and conname in ('cli_action_state','cli_action_operation')
      and pg_get_constraintdef(oid) like '%web.read%' and pg_get_constraintdef(oid) like '%google.resume%'`);
    if (integrations.rows[0].installed !== 2) throw new Error("terminal_cli_requires_migration_0101");
    const management = await this.database.execute(sql`select count(*)::int as installed from pg_constraint
      where conrelid='terminal_cli_action'::regclass and conname in ('cli_action_state','cli_action_operation')
      and pg_get_constraintdef(oid) like '%automation.list%'
      and (conname='cli_action_state' or pg_get_constraintdef(oid) like '%automation.request-existing-contacts%')`);
    if (management.rows[0].installed !== 2) throw new Error("terminal_cli_requires_migration_0102");
    const delegation = await this.database.execute(sql`select count(*)::int as installed from pg_constraint
      where conrelid='terminal_cli_action'::regclass and conname in ('cli_action_state','cli_action_operation')
      and pg_get_constraintdef(oid) like '%thread.list-buds%thread.start%thread.send%thread.wait%thread.stop%'`);
    if (delegation.rows[0].installed !== 2) throw new Error("terminal_cli_requires_migration_0103");
    const content = await this.database.execute(sql`select count(*)::int as installed from pg_constraint
      where conrelid='terminal_cli_action'::regclass and conname in ('cli_action_state','cli_action_operation')
      and pg_get_constraintdef(oid) like '%content.read%content.publish%'`);
    if (content.rows[0].installed !== 2) throw new Error("terminal_cli_requires_migration_0104");
    await this.database.execute(sql`select can_save_places from bud_data_grant limit 0`);
    await this.database.execute(sql`select a.generation, a.read_rows, a.read_bytes, a.web_view_input, a.handoff_input, a.browser_images, b.shell_generation, e.generation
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

  admit(input: CliInput, current: () => boolean): Promise<CliAction | "denied" | "busy" | "data_permission_required" | "source_off" | "place_save_required"> {
    return this.transaction(async tx => {
      const scope = await authorize(tx, input);
      if (!scope || !current()) return "denied" as const;
      if (!await capacity(tx, input, scope)) return "busy" as const;
      if (!current()) return "denied" as const;
      const { content, delegation, automation, integration, webView, browser, handoff, permission, personalData, ...source } = input;
      if (!!integration !== isIntegration(input.operation) || integration && integration.operation !== input.operation) return "denied" as const;
      const external = integration && scope.invocationId ? { command: integrationCommand.parse(integration),
        grant: await machineGrant(tx, scope, input.machineId), turnId: scope.turnId } : null;
      if (integration && !external?.grant) return "denied" as const;
      if (!!permission !== permissions.some(op => op === input.operation) || !!automation !== isManagement(input.operation)) return "denied" as const;
      if (!!delegation !== isThreadCommand(input.operation)) return "denied" as const;
      if (!!content !== isContent(input.operation) || content && content.operation !== input.operation) return "denied" as const;
      const grant = permission || automation || delegation || content ? await machineGrant(tx, scope, input.machineId) : undefined;
      if (grant === "") return "denied" as const;
      if (content?.operation === "content.publish" && (!grant || content.args.expected_context !== contentContext(input, grant)))
        return "denied" as const;
      if (personalData ? personalData.operation !== input.operation : dataOperation(input.operation)) return "denied" as const;
      const command = personalData ? dataCommand.parse(personalData) : null;
      let proof: string | null = null;
      if (command) {
        try { proof = await readProof(tx, input, scope); }
        catch (error) {
          const code = readError(error);
          await logRead(tx, input, scope, code);
          if (code === "data_permission_required" || code === "source_off" || code === "place_save_required") return code;
        }
        if (!proof) return "denied" as const;
      }
      if (!!handoff !== (input.operation === "browser.handoff")) return "denied" as const;
      const handoffInput = handoff ? await handoffTarget(tx, { ...scope, machineId: input.machineId }, handoff) : null;
      if (handoff && !handoffInput) return "denied" as const;
      if (!!browser !== (input.operation === "browser.exec")) return "denied" as const;
      if (webView ? webView.operation !== input.operation : input.operation.startsWith("web_view.")) return "denied" as const;
      const webViewInput = webView ? await prepareWebView(tx, { ...scope, machineId: input.machineId }, webView) : null;
      if (!current()) return "denied" as const;
      const [action] = await tx.insert(actions).values({
        ...source, webViewInput, handoffInput, permissionInput: permission, createdByUserId: scope.createdByUserId, tenantId: scope.tenantId,
        threadId: scope.threadId, budId: scope.budId, invocationId: scope.invocationId,
        workerId: scope.workerId, fence: scope.fence, fingerprint: proof ?? fingerprint(input, grant), state: "queued",
      }).onConflictDoNothing().returning();
      // The CLI never retransmits a command. Even an identical duplicate
      // must recover through a separately authorized receipt lookup.
      if (!action) return "denied" as const;
      const local = automation ?? delegation;
      if (local) this.localCommands.set(action, local);
      if (content && grant) this.contentCommands.set(action, { command: content, grant });
      if (external) this.integrations.set(action, external);
      if (command) this.reads.set(action, command);
      if (action.workerId) {
        await tx.execute(sql`select pg_notify('bud_terminal_cli', ${handoff || permission ? "wait:" + action.invocationId : "work:" + action.workerId})`);
        return action;
      }
      return execute(tx, action, this.effect);
    });
  }

  async deliverContent(action: CliAction, current: () => boolean): Promise<{
    code: string; result?: Record<string, unknown>; head?: string | null;
  }> {
    const input = this.contentCommands.get(action);
    this.contentCommands.delete(action);
    if (!input || !action.invocationId || !current()) return { code: "DENIED" };
    const { command, grant } = input;
    const proof = fingerprint({ ...action, content: command }, grant);

    const authorized = async (tx: Tx, settle: boolean) => {
      if (settle) {
        // Lock the lease before the epoch, as in invocation transitions.
        // Two publishers must not both take SHARE and then upgrade the Bud.
        await tx.select({ id: invocation.id }).from(invocation)
          .where(eq(invocation.id, action.invocationId!)).for("share");
        if (command.operation === "content.publish") {
          await tx.select({ id: budTable.budId }).from(budTable).where(and(eq(budTable.budId, action.budId),
            eq(budTable.createdByUserId, action.createdByUserId))).for("no key update");
        }
      }
      const [row] = await tx.select().from(actions).where(and(key(action), eq(actions.state, "ready"),
        eq(actions.bindingId, action.bindingId), eq(actions.generation, action.generation),
        eq(actions.transportId, action.transportId), eq(actions.operation, command.operation),
        eq(actions.fingerprint, proof))).for(settle ? "update" : "share");
      if (!row) return false;
      const scope = await authorize(tx, row);
      if (!sameAuthority(action, scope) || !sameAuthority(row, scope) || !scope.invocationId ||
          grant !== await machineGrant(tx, scope, row.machineId) || !current() ||
          !await liveLease(tx, scope.invocationId, row.deadline)) return false;
      return scope;
    };

    // No lease, grant or action row stays locked during Git and blob I/O.
    if (!await this.transaction(tx => authorized(tx, false))) {
      await this.cancel(action);
      return { code: "DENIED" };
    }
    const prepared = await prepareContent(this.database, this.contentRepository(), action, command)
      .catch(error => ({ failure: contentFailure(error) }));
    return this.transaction(async tx => {
      const allowed = await authorized(tx, true);
      let failure = !allowed ? { code: "DENIED" } : "failure" in prepared ? prepared.failure : null;
      let result: Record<string, unknown> | undefined;
      if (allowed && !("failure" in prepared)) {
        const pointer = new DatabaseBudContentPointer(tx);
        if (prepared.publish) {
          try { await prepared.publish(pointer); }
          catch (error) { failure = contentFailure(error); }
        }
        if (!failure) {
          const mirror = command.operation === "content.read"
            ? { ...await contentMirror(tx, action, prepared.commit, !!command.args.hold),
                scope: { bud_id: action.budId, thread_id: action.threadId, machine_id: action.machineId, session_id: action.sessionId },
                context_id: contentContext(action, grant), can_publish: allowed.mayPublish } : {};
          result = { kind: "content", operation: command.operation.slice("content.".length),
            ok: true, ...prepared.result, ...mirror };
          if (Buffer.byteLength(JSON.stringify(result)) > 240 * 1024) throw new Error("cli_content_too_large");
        }
      }
      const state = result ? "completed" : "denied";
      const [saved] = await tx.update(actions).set({ state, settledAt: now,
        outcomeRef: typeof result?.commit === "string" ? result.commit : null })
        .where(and(key(action), eq(actions.state, "ready"))).returning();
      if (!saved) {
        if (allowed) throw new Error("cli_content_claim_lost");
        return { code: "DENIED" };
      }
      await audit(tx, action, state, { bud_id: action.budId, commit: result?.commit, change_count: result?.change_count });
      if (allowed && (!await liveLease(tx, action.invocationId!, action.deadline) || !current())) {
        throw new Error("cli_content_authority_changed");
      }
      return failure ?? { code: "OK", result };
    });
  }

  async deliverLocal(action: CliAction, current: () => boolean): Promise<{ code: string; result?: Record<string, unknown> }> {
    const args = this.localCommands.get(action);
    this.localCommands.delete(action);
    if (!args || !current() || !action.invocationId) return { code: "DENIED" };
    const interrupted: string[] = [];
    try {
      const response = await invocationTimingTransaction(this.database, async tx => {
        await tx.execute(sql`set local statement_timeout = '1500ms'`);
        // Serialize caps, mutual waits and opposing sends before either
        // caller takes an invocation lock.
        if (isThreadCommand(action.operation)) await lockThreadWaitOwner(tx, action.createdByUserId);
        else await lockDataOwner(tx, action.createdByUserId);
        const [caller] = await tx.select({ origin: invocation.origin }).from(invocation)
          .where(and(eq(invocation.id, action.invocationId!), eq(invocation.createdByUserId, action.createdByUserId),
            eq(invocation.threadId, action.threadId), eq(invocation.budId, action.budId))).for("update");
        const [row] = await tx.select().from(actions).where(and(key(action), eq(actions.state, "ready"))).for("update");
        if (!row || row.operation !== action.operation || row.bindingId !== action.bindingId ||
            row.generation !== action.generation || row.transportId !== action.transportId) return { code: "DENIED" };
        const scope = await authorize(tx, row);
        const command = isManagement(row.operation) ? { automation: args } : { delegation: args };
        if (!caller || !sameAuthority(action, scope) || row.fingerprint !== action.fingerprint ||
            row.fingerprint !== fingerprint({ ...row, ...command }, await machineGrant(tx, scope, row.machineId)) || !current())
          throw new DataRequestError(403, "DENIED", "CLI authority changed");
        let value: Record<string, unknown>;
        let reference: unknown;
        if (isThreadCommand(row.operation)) {
          const threads = new ThreadCommands(tx, this.database);
          value = await threads.execute({ threadId: row.threadId, ownerUserId: row.createdByUserId, invocationId: action.invocationId! },
            { operation: row.operation, args, requestId: row.requestId });
          interrupted.push(...threads.interrupted);
          reference = value.thread_wait_id ?? value.thread_id;
        } else if (isManagement(row.operation)) {
          value = await manageAutomation(tx, row, row.operation, args);
          reference = value.automation_id;
        } else return { code: "DENIED" };
        const [kind, operation] = row.operation.split(".");
        const result = { ...value, kind, operation, ok: true };
        if (Buffer.byteLength(JSON.stringify(result)) > 240 * 1024)
          throw new DataRequestError(400, kind + "_too_large", "Narrow the request");
        await tx.update(actions).set({ state: "completed", settledAt: now,
          outcomeRef: typeof reference === "string" ? reference : null }).where(key(row));
        await audit(tx, row, "completed", kind === "thread" ? {
          bud_id: row.budId, origin: caller.origin, target_bud_id: value.bud_id, target_thread_id: value.thread_id,
          target_invocation_id: value.invocation_id, thread_wait_id: value.thread_wait_id,
        } : undefined);
        if (!await liveLease(tx, action.invocationId!, row.deadline) || !current())
          throw new DataRequestError(403, "DENIED", "CLI authority changed");
        // A wait insert rotates the epoch. Only acknowledge registration
        // across that boundary, never release another thread's output.
        return row.operation === "thread.wait" && reference ? { code: "PENDING" } : { code: "OK", result };
      });
      const interrupt = interrupts.get(this.database);
      if (interrupt) await Promise.allSettled(interrupted.map(interrupt));
      return response;
    } catch (error) {
      if (!(error instanceof DataRequestError || error instanceof DelegationError)) throw error;
      // The entire change, including any pause cancellations, rolled back.
      await this.transaction(async tx => {
        const [row] = await tx.update(actions).set({ state: "denied", settledAt: now })
          .where(and(key(action), eq(actions.state, "ready"))).returning();
        if (row) await audit(tx, row, "denied");
      });
      if (error instanceof DelegationError) {
        const known = ["thread_not_found", "bud_not_found", "invocation_not_found", "nothing_to_wait_for",
          "machine_not_granted", "depth_limit", "live_thread_limit", "self_send", "self_wait", "self_stop", "fork_requires_same_bud"];
        return { code: known.includes(error.code) ? error.code : "invalid_thread" };
      }
      if (error.code === "thread_too_large") return { code: error.code };
      return { code: error.code === "automation_conflict" || error.code === "automation_too_large" ? error.code
        : error.statusCode === 400 ? "invalid_automation" : "DENIED" };
    }
  }

  async deliverIntegration(action: CliAction, abort: AbortSignal, current: () => boolean): Promise<{ code: string; result?: Record<string, unknown> }> {
    const input = this.integrations.get(action);
    this.integrations.delete(action);
    if (!input || !current()) return { code: "DENIED" };
    const signal = AbortSignal.any([abort, AbortSignal.timeout(Math.max(1, action.deadline.getTime() - Date.now()))]);
    const check = async (tx: Tx) => {
      const [row] = await tx.select().from(actions).where(and(key(action), eq(actions.state, "ready"),
        eq(actions.bindingId, action.bindingId), eq(actions.generation, action.generation),
        eq(actions.transportId, action.transportId), eq(actions.operation, input.command.operation))).for("share");
      const scope = row && await authorize(tx, row);
      return sameAuthority(action, scope) && !!scope.invocationId && scope.turnId === input.turnId &&
        await machineGrant(tx, scope, action.machineId) === input.grant &&
        await liveLease(tx, action.invocationId!, action.deadline) && current() && !signal.aborted;
    };
    const reply = await runIntegration(this.database, action, input.turnId, input.command, check, signal, this.google);
    return this.transaction(async tx => {
      const [row] = await tx.select().from(actions).where(and(key(action), eq(actions.state, "ready"))).for("update");
      if (!row) return { code: "DENIED" };
      const allowed = await check(tx) && (!reply.release || await reply.release(tx)) && current() && !signal.aborted;
      // Never encourage replay of a possible or confirmed external effect.
      const confirmed = reply.result?.effect_confirmed === true;
      const code = allowed || reply.code === "UNKNOWN" || confirmed ? reply.code : "DENIED";
      const state = code === "OK" ? "completed" : code === "PENDING" ? "pending" : code === "UNKNOWN" ? "unknown" : "denied";
      await tx.update(actions).set({ state, settledAt: now, outcomeRef: reply.task }).where(key(row));
      await audit(tx, row, state);
      if (!allowed && confirmed) return { code, result: { kind: "google", operation: "resume", ok: true,
        effect_confirmed: true, details_withheld: true } };
      return { code, result: code === "OK" ? reply.result : undefined };
    });
  }

  async deliverRead(action: CliAction, current: () => boolean): Promise<{ code: string; result?: Record<string, unknown> }> {
    const command = this.reads.get(action);
    this.reads.delete(action);
    if (!command || !current() || command.operation !== action.operation) return { code: "DENIED" };
    const approved = async (tx: Tx) => {
      const [row] = await tx.select().from(actions).where(and(key(action), eq(actions.state, "ready")));
      if (!row || row.fingerprint !== action.fingerprint || row.bindingId !== action.bindingId ||
          row.generation !== action.generation || row.operation !== command.operation || row.transportId !== action.transportId) return null;
      const scope = await authorize(tx, row);
      return sameAuthority(action, scope) && current() && !await checkRead(tx, row, scope) ? scope : null;
    };
    const saving = command.operation === "places.save";
    const external = command.operation === "places.nearby" || command.operation === "places.details";
    const prepare = async () => {
      if (saving) return null;
      try {
        if (!external) return await this.transaction(async tx => {
          const scope = await approved(tx);
          return scope ? queryData(tx, action, command, scope.ceiling) : null;
        });
        // Never wait for the provider while holding SQL locks. Independently
        // commit the outbound record even if a later lookup or release fails.
        const initial = await this.transaction(approved);
        if (!initial) return null;
        const provider = this.geoapify.guarded(async operation => {
          await this.transaction(async tx => {
            await lockDataOwner(tx, action.createdByUserId);
            const scope = await approved(tx);
            if (!scope?.invocationId) throw new DataRequestError(403, "DENIED", "Lookup no longer authorized");
            await new AccessLog(tx).record({ owner: scope.createdByUserId, tenantId: scope.tenantId, operation,
              actor: { kind: "processor", ref: GEOAPIFY, threadId: scope.threadId, turnId: scope.turnId },
              sources: ["location"], requestId: action.requestId, channel: "processor", recordCount: 1,
              budId: scope.budId, machineId: action.machineId, invocationId: action.invocationId!,
              terminalSessionId: action.sessionId, automationIds: scope.ceiling?.automationIds }, tx);
            if (!await approved(tx)) throw new DataRequestError(403, "DENIED", "Lookup no longer authorized");
          });
          if (!current()) throw new DataRequestError(403, "DENIED", "Caller disconnected");
        });
        return await queryData(this.database, action, command, initial.ceiling, provider);
      } catch (error) { return { code: readError(error) }; }
    };
    let page = await prepare();
    return this.transaction(async tx => {
      await lockDataOwner(tx, action.createdByUserId);
      const [row] = await tx.select().from(actions).where(and(key(action), eq(actions.state, "ready"))).for("update");
      if (!row || row.operation !== command.operation || row.fingerprint !== action.fingerprint ||
        row.bindingId !== action.bindingId || row.generation !== action.generation || row.transportId !== action.transportId)
        return { code: "DENIED" };
      const scope = await authorize(tx, row);
      const valid = sameAuthority(action, scope) && scope.invocationId && current();
      const blocked = valid && scope ? await checkRead(tx, row, scope) : "DENIED";
      if (saving && !blocked && scope) {
        // A failed projection or quota check must roll the insert back too.
        try {
          page = await tx.transaction(async nested => {
            const saved = await queryData(nested, row, command, scope.ceiling);
            await checkBudget(nested, row.invocationId!, saved.rows, saved.bytes);
            return saved;
          });
        } catch (error) { page = { code: readError(error) }; }
      }
      let code = blocked ?? (!page ? "DENIED" : "code" in page ? page.code : "OK");
      const ready = page && "result" in page ? page : null;
      if (!saving && ready && code === "OK") {
        try { await checkBudget(tx, row.invocationId!, ready.rows, ready.bytes); }
        catch (error) { code = readError(error); }
      }
      const success = code === "OK" && ready ? ready : null;
      const state = success ? "completed" : "denied";
      if (scope && sameAuthority(action, scope)) {
        await logRead(tx, row, scope, success ? "ok" : code, success?.rows, success?.result.permission.version);
      }
      await tx.update(actions).set({ state, settledAt: now,
        outcomeRef: saving && success ? (success.result.data as { id: string }).id : null, readRows: success?.rows, readBytes: success?.bytes }).where(key(row));
      await audit(tx, row, state);
      if (success) {
        const live = await authorize(tx, row);
        if (!sameAuthority(action, live) || await checkRead(tx, row, live) ||
          !await liveLease(tx, row.invocationId!, row.deadline) || !current()) throw new Error("cli_read_lost");
        return { code, result: success.result };
      }
      return { code };
    });
  }

  async cancel(input: CliInput): Promise<void> {
    await this.database.update(actions).set({ state: "canceled", webViewInput: null, handoffInput: null, permissionInput: null, settledAt: now }).where(and(
      key(input), eq(actions.bindingId, input.bindingId), eq(actions.transportId, input.transportId),
      eq(actions.generation, input.generation), inArray(actions.state, ["queued","ready"])));
  }

  async waitingInvocations(workerId: string): Promise<(string | null)[]> {
    const rows = await this.database.selectDistinct({ id: actions.invocationId }).from(actions)
      .where(and(eq(actions.workerId, workerId), inArray(actions.operation, waitOperations),
        eq(actions.state, "queued"), sql`${actions.deadline} > clock_timestamp()`));
    return rows.map(row => row.id);
  }

  async work(workerId: string): Promise<boolean> {
    return this.transaction(async tx => {
      const [next] = await tx.select().from(actions).where(and(eq(actions.workerId, workerId),
        notInArray(actions.operation, waitOperations),
        eq(actions.state, "queued"), sql`${actions.deadline} > clock_timestamp()`))
        .orderBy(asc(actions.createdAt)).limit(1).for("update", { skipLocked: true });
      if (!next) return false;
      await execute(tx, next, this.effect);
      return true;
    });
  }

  async expire(): Promise<void> {
    await this.google?.cleanup();
    await this.database.update(actions).set({ state: "expired", webViewInput: null, handoffInput: null, permissionInput: null, settledAt: now })
      .where(and(inArray(actions.state, ["queued","ready"]), lt(actions.deadline, now)));
  }

  browserContext(action: CliAction, input: BrowserCliInput, signal: AbortSignal): Promise<BrowserAgentContext | null> {
    return this.transaction(async tx => {
      const [row] = await tx.select().from(actions).where(and(key(action), eq(actions.state, "ready")));
      if (!row || row.operation !== "browser.exec" || row.fingerprint !== fingerprint({ ...action, browser: input })) return null;
      const scope = await authorize(tx, row);
      if (!sameAuthority(action, scope) || !scope.invocationId || signal.aborted) return null;
      return { threadId: row.threadId, ownerUserId: row.createdByUserId, machineId: row.machineId,
        budId: row.budId, turnId: scope.turnId, signal,
        invocation: { id: scope.invocationId, fence: scope.fence, workerId: scope.workerId },
        cli: { requestId: row.requestId, fingerprint: row.fingerprint, dispatchId: ulid(), transportId: row.transportId,
          codeHash: createHash("sha256").update(input.code).digest("hex") } };
    });
  }

  finishBrowser(action: CliAction, dispatchId: string, result: BrowserBackendResult, images: string[], current: () => boolean): Promise<boolean> {
    return this.transaction(async tx => {
      const [row] = await tx.select().from(actions).where(and(key(action), eq(actions.operation, "browser.exec"))).for("update");
      if (!row || row.fingerprint !== action.fingerprint || !sameAuthority(action, await authorize(tx, row)) || !current()) return false;
      // Before a send the broker consumes ready and writes an unknown outcome.
      // Only a correlated dispatch can release output or screenshot references.
      const dispatched = row.state === "unknown" && row.outcomeRef !== null;
      if (dispatched) {
        // Control may have changed while reading artifacts after the broker returned.
        // Lock the original workspace and resource through settlement.
        const proof = JSON.parse(row.outcomeRef!);
        if (proof.dispatch !== dispatchId) return false;
        const evidence = await tx.execute(sql`select s.id from browser_session s
          join browser_resource r on r.id=s.browser_id and r.machine_id=s.machine_id
          where s.id=${proof.session} and s.thread_id=${row.threadId} and s.machine_id=${row.machineId}
            and s.created_by_user_id=${row.createdByUserId} and r.created_by_user_id=${row.createdByUserId}
            and s.generation=${proof.generation} and s.control_epoch=${proof.control}
            and s.closed_at is null and s.desired_state='open' and r.id=${proof.browser}
            and r.control_epoch=${proof.epoch} and r.control_state='agent' and not r.private_content
            and r.retired_at is null and r.desired_state='open' for share of s,r`);
        if (!evidence.rowCount || !current() || !await liveLease(tx, row.invocationId!, row.deadline)) return false;
      }
      if (!dispatched && (row.state !== "ready" || result.outcome === "completed")) return false;
      const state = result.outcome === "rejected" ? "denied" : result.outcome;
      await tx.update(actions).set({ state, settledAt: now,
        browserImages: dispatched && state !== "denied" && !result.data?.output_withheld && images.length ? images : null,
        outcomeRef: null }).where(key(action));
      await audit(tx, row, state);
      return true;
    });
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
      if (isContent(action.operation) || dataOperation(action.operation) || isIntegration(action.operation)) return null;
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
