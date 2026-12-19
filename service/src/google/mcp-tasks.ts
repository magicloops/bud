import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { CliAction } from "../agent/terminal-cli-store.js";
import type { Check, IntegrationReply } from "../agent/integration-cli.js";
import { googleAgentTaskTable as tasks, googleAgentAccountTable as accounts, agentInvocationTable as turns,
  terminalCliActionTable as actions, terminalCliEpochTable as epochs, terminalCliBindingTable as bindings, budMachineTable as machines } from "../db/schema.js";
import { openGoogleData, sealGoogleData } from "./credentials.js";
import { AgentAccounts, type Tx } from "./mcp-accounts.js";
import { GoogleMcp, type Challenge } from "./mcp.js";
import { prepare, project, starCheck, type GoogleCommand, type Proposal } from "./mcp-commands.js";

type Task = typeof tasks.$inferSelect;
type State = { command: Proposal; page?: string; step: "before" | "main" | "after";
  challenge?: Challenge; answer?: string };
const denied = { code: "google_denied" };
const active = sql`${tasks.expiresAt} > clock_timestamp()`;
const key = (owner: string, id: string) => and(eq(tasks.createdByUserId, owner), eq(tasks.id, id));
const aad = (t: Task) => JSON.stringify(["task", t.createdByUserId, t.id, t.accountId, t.version, t.invocationId,
  t.bindingId, t.generation, t.operation, t.revision]);
const same = (task: Task, a: CliAction) => task.budId === a.budId && task.invocationId === a.invocationId &&
  task.bindingId === a.bindingId && task.sessionId === a.sessionId && task.generation === a.generation;

export class GoogleTasks {
  constructor(readonly accounts: AgentAccounts, readonly client: GoogleMcp) {}
  private open(row: Task) {
    return openGoogleData(row.proposal!, aad(row), this.accounts.key()) as State;
  }
  private seal(row: Task, state: State) {
    return sealGoogleData(state, aad(row), this.accounts.key());
  }

  // A human decision is never an MCP dispatch. The original live shell must
  // redeem it, with a new CLI action and the exact same invocation binding.
  async reviews(owner: string): Promise<Array<{ id: string; revision: string; email: string | null; machine_id: string;
    bud_id: string; invocation_id: string; expires_at: Date; command: Proposal; step: State["step"];
    prompt?: Omit<Challenge, "state"> }>> {
    const rows = await this.accounts.db.select({ row: tasks, email: accounts.email, machine: machines.machineId })
      .from(tasks).innerJoin(accounts, and(eq(accounts.id, tasks.accountId), eq(accounts.createdByUserId, owner)))
      .innerJoin(machines, and(eq(machines.grantId, tasks.grantId), eq(machines.budId, tasks.budId),
        eq(machines.createdByUserId, owner)))
      .where(and(eq(tasks.createdByUserId, owner), eq(tasks.status, "review"), active, this.live(owner)));
    return rows.map(({ row, email, machine }) => {
      const { command, challenge, step } = this.open(row);
      return { id: row.id, revision: row.revision, email, machine_id: machine, bud_id: row.budId,
        invocation_id: row.invocationId, expires_at: row.expiresAt, command, step,
        prompt: challenge && { title: challenge.title, message: challenge.message, options: challenge.options } };
    });
  }

  private live(owner: string | typeof tasks.createdByUserId) {
    return sql`exists(select 1 from ${turns} i join ${epochs} e on i.thread_id=e.thread_id
      join ${bindings} b on e.thread_id=b.thread_id
      where i.id=${tasks.invocationId} and i.created_by_user_id=${owner} and i.bud_id=${tasks.budId}
      and i.origin='human' and i.status='running' and i.reserves_thread and i.cancel_requested_at is null
      and i.lease_expires_at>clock_timestamp() and e.generation=${tasks.generation}
      and b.binding_id=${tasks.bindingId} and b.session_id=${tasks.sessionId})`;
  }

  async decide(owner: string, id: string, revision: string, choice: string): Promise<boolean> {
    return this.accounts.db.transaction(async tx => {
      const match = and(key(owner, id), eq(tasks.revision, revision), eq(tasks.status, "review"), active, this.live(owner));
      const [row] = await tx.select().from(tasks).where(match).for("update");
      if (!row) return false;
      const state = this.open(row);
      if (state.challenge) {
        if (!state.challenge.options.some(item => item.value === choice)) return false;
        state.answer = choice;
      } else if (!["allow", "deny"].includes(choice)) return false;
      const approved = choice !== "deny";
      const [saved] = await tx.update(tasks).set({ decidedBy: owner, status: approved ? "approved" : "denied",
        proposal: approved ? this.seal(row, state) : null }).where(match).returning();
      return !!saved;
    });
  }

  async run(action: CliAction, command: GoogleCommand, check: Check, signal: AbortSignal): Promise<IntegrationReply> {
    const owner = action.createdByUserId;
    const db = this.accounts.db;
    if (command.operation === "google.resume") return this.resume(action, command.args.request_id, check, signal);
    return db.transaction(async tx => {
      if (!await check(tx) || !action.invocationId) return denied;
      if (command.operation === "google.accounts") {
        const service = command.args.service;
        const list = async (tx: Tx) => (await this.accounts.permitted(tx, action, service, false))
          .map(r => ({ id: r.account.id, email: r.account.email, write: r.write, version: r.version }))
          .sort((a,b) => a.id.localeCompare(b.id));
        const rows = await list(tx);
        if (Buffer.byteLength(JSON.stringify(rows)) > 30000) return denied;
        return { code: "OK", result: { kind: "google", ok: true, operation: "accounts", service,
          accounts: rows.map(({ id, email, write }) => ({ id, email, write })) },
          release: async (tx: Tx) => JSON.stringify(await list(tx)) === JSON.stringify(rows) };
      }
      const op = prepare(command);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${owner}, 7101))`);
      const [pending] = await tx.select({ count: sql<number>`count(*)::int` }).from(tasks)
        .where(and(eq(tasks.createdByUserId, owner), isNotNull(tasks.proposal), active));
      if (pending.count >= 16) return denied;
      const rows = await this.accounts.permitted(tx, action, op.service, op.write);
      const selected = command.args.account ? rows.find(r => r.account.id === command.args.account)
        : rows.length === 1 ? rows[0] : undefined;
      if (!selected) return denied;
      const row: Task = { id: action.requestId, requestId: action.requestId, accountId: selected.account.id,
        grantId: selected.grantId, version: selected.version, createdByUserId: owner, tenantId: action.tenantId,
        budId: action.budId, invocationId: action.invocationId, sessionId: action.sessionId, generation: action.generation,
        bindingId: action.bindingId, operation: command.operation, revision: randomUUID(), status: "review",
        decidedBy: null, proposal: null, expiresAt: new Date(Date.now() + 300000) };
      row.proposal = this.seal(row, { command, step: command.operation === "google.star" ? "before" : "main" });
      await tx.insert(tasks).values(row);
      return { code: "PENDING", task: row.id };
    });
  }

  private async resume(action: CliAction, id: string, check: Check, signal: AbortSignal): Promise<IntegrationReply> {
    const owner = action.createdByUserId;
    const db = this.accounts.db;
    const match = key(owner, id);
    // Keep the original status-only receipt useful even after the account,
    // task or resume transport is gone. No provider IDs or account identity.
    const original = and(eq(actions.machineId, action.machineId), eq(actions.requestId, id),
      eq(actions.createdByUserId, owner), eq(actions.invocationId, action.invocationId!),
      eq(actions.sessionId, action.sessionId), eq(actions.generation, action.generation));
    const settle = (tx: Tx, status: "completed" | "unknown" | "denied" | "pending") =>
      tx.update(actions).set({ state: status, settledAt: new Date() }).where(original);
    const issued = await db.transaction(async tx => {
      if (!await check(tx)) return;
      const [row] = await tx.select().from(tasks).where(and(match, active, eq(tasks.status, "approved"),
        eq(tasks.decidedBy, owner))).for("update", { skipLocked: true });
      if (!row || !same(row, action)) return;
      const state = this.open(row);
      const op = prepare(state.command, state.page);
      const permitted = async (tx: Tx) => (await this.accounts.permitted(tx, action, op.service, op.write))
        .find(r => r.account.id === row.accountId && r.grantId === row.grantId && r.version === row.version);
      const selected = await permitted(tx);
      if (!selected) return;
      if (op.write) await settle(tx, "unknown");
      // Consume the proposal before any network I/O. A crash leaves no replayable input.
      await tx.update(tasks).set({ status: "dispatching", proposal: null, requestId: action.requestId }).where(match);
      return { row, state, op, permitted, account: selected.account };
    });
    if (!issued) return denied;
    const { row, state, op, account, permitted } = issued;
    const claimed = and(match, eq(tasks.status, "dispatching"), eq(tasks.requestId, action.requestId));
    const allowed = async (tx: Tx) => !!await permitted(tx) && await check(tx) &&
      row.expiresAt > new Date() && !signal.aborted;
    let sent = false, confirmed = state.step === "after";
    const record = async (status: "denied" | "unknown" | "completed") => db.transaction(async tx => {
      await tx.update(tasks).set({ status, proposal: null }).where(claimed);
      await settle(tx, status);
    });
    const finish = async (status: "denied" | "unknown" | "completed") => {
      await record(status);
      return { code: status === "denied" ? "google_denied" : status === "unknown" ? "UNKNOWN" : "OK",
        task: id, ...(status === "completed" && { result: { kind: "google", operation: "resume", ok: true,
          effect_confirmed: true, details_withheld: true } }) };
    };
    const save = async (status: "approved" | "review", next: State) => db.transaction(async tx => {
      const revision = randomUUID();
      if (!await allowed(tx)) throw new Error("google_revoked");
      const [saved] = await tx.update(tasks).set({ status, revision, proposal: this.seal({ ...row, revision }, next),
        decidedBy: status === "review" ? null : owner }).where(and(claimed, active)).returning();
      if (!saved) throw new Error("google_claim_lost");
      if (op.write) await settle(tx, "pending");
    });
    try {
      const token = await this.accounts.token(account, signal);
      const command = state.command;
      for (;;) {
        const request = state.step !== "main" && command.operation === "google.star" ? starCheck(command.args.message_id) : op;
        if (!await db.transaction(allowed)) throw new Error("google_revoked");
        signal.throwIfAborted();
        if (request.write && state.answer !== "DENY_ONCE") sent = true;
        const reply = await this.client.invoke(request, token, signal, state.challenge && state.answer
          ? { state: state.challenge.state, answer: state.answer } : undefined);
        if ("prompt" in reply) {
          // A confirmation for a verification read cannot undo a committed mutation.
          if (confirmed) return finish("completed");
          sent = false;
          if (state.challenge) throw new Error("google_repeated_challenge");
          await save("review", { ...state, challenge: reply.prompt, answer: undefined });
          return { code: "PENDING", task: id };
        }
        if (state.answer === "DENY_ONCE") throw new Error("google_declined");
        state.challenge = undefined;
        state.answer = undefined;
        if (command.operation === "google.star") {
          if (state.step === "main") {
            if (reply.data.messageId !== command.args.message_id) throw new Error("google_wrong_target");
            confirmed = true;
            state.step = "after";
            continue;
          }
          const result = z.object({ id: z.literal(command.args.message_id), labelIds: z.array(z.string()) }).parse(reply.data);
          if (result.labelIds.includes("STARRED") !== command.args.starred) {
            if (state.step === "after") return finish("unknown");
            state.step = "main";
            continue;
          }
          reply.data = { messageId: result.id };
        }
        const { data, truncated, page } = project(command, reply.data);
        confirmed = op.write;
        if (page) await save("approved", { command, page, step: "main" });
        else await record("completed");
        return { code: "OK", task: id, release: allowed, result: { kind: "google", ok: true, operation: "resume",
          command: command.operation, account: { id: account.id, email: account.email }, data, truncated,
          ...(page && { next_request_id: id }), ...(op.write && { effect_confirmed: true }) } };
      }
    } catch {
      return finish(confirmed ? "completed" : sent ? "unknown" : "denied");
    }
  }

  async cleanup(): Promise<void> {
    const db = this.accounts.db;
    await db.update(tasks).set({ proposal: null, status: "denied" }).where(and(isNotNull(tasks.proposal),
      or(lt(tasks.expiresAt, new Date()), sql`not (${this.live(tasks.createdByUserId)})`)));
    await db.update(tasks).set({ status: "unknown" }).where(and(eq(tasks.status, "dispatching"), lt(tasks.expiresAt, new Date())));
    await db.delete(tasks).where(lt(tasks.expiresAt, new Date(Date.now() - 86400000)));
    await db.delete(accounts).where(and(isNull(accounts.subject), lt(accounts.expiresAt, new Date())));
    await db.update(accounts).set({ flow: null, expiresAt: null, stateHash: null }).where(lt(accounts.expiresAt, new Date()));
  }
}
