import { createHash } from "node:crypto";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client.js";
import { auditEventTable, terminalSessionTable as terminal, type MachineId } from "../db/schema.js";
import { getThreadMachine } from "../machines/grants.js";
import { EnvelopeSchema } from "../ws/protocol.js";

const id = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
const session = z.string().regex(/^sess_[0-9A-HJKMNP-TV-Z]{26}$/);
const common = EnvelopeSchema.extend({
  id: z.string().min(1).max(64),
  ext: z.object({}).strict(),
  cli_version: z.literal(1),
  binding_id: id,
  session_id: session,
  request_id: id,
});
const request = common.extend({
  type: z.literal("cli_request"),
  operation: z.literal("context"),
  deadline_ms: z.number().int().positive().safe(),
}).strict();
const cancel = common.extend({ type: z.literal("cli_cancel") }).strict();
type Request = z.infer<typeof request>;

type Channel = {
  machineId: MachineId;
  current(): boolean;
  send(type: string, body: Record<string, unknown>): Promise<void>;
};

// context is a read of this terminal's own identity, independent of the
// current turn. This must never dispatch invocation-scoped operations.
async function context(machineId: MachineId, input: Request, current: () => boolean) {
  const auditEventId = "cli_" + createHash("sha256")
    .update(JSON.stringify([machineId, input.request_id])).digest("hex");
  return db.transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '1500ms'`);
    if (!current()) return null;
    const [row] = await tx.select({
      threadId: terminal.threadId, handle: terminal.handle,
      owner: terminal.createdByUserId, tenant: terminal.tenantId,
    }).from(terminal).where(and(
      eq(terminal.sessionId, input.session_id), eq(terminal.machineId, machineId),
      isNull(terminal.closedAt), isNull(terminal.lostAt),
      inArray(terminal.state, ["ready", "active", "idle"]),
    )).for("share");
    if (!row?.threadId || !row.handle || !row.owner || !current()) return null;
    const machine = await getThreadMachine(row.threadId, machineId, tx);
    if (machine?.createdByUserId !== row.owner || !current()) return null;
    const inserted = await tx.insert(auditEventTable).values({
      auditEventId, machineId, tenantId: row.tenant, createdByUserId: row.owner,
      eventType: "terminal_cli.context",
      eventData: { thread_id: row.threadId, session_id: input.session_id,
        binding_id: input.binding_id, request_id: input.request_id },
    }).onConflictDoNothing().returning({ id: auditEventTable.auditEventId });
    if (!inserted.length || !current()) return null;
    const live = await getThreadMachine(row.threadId, machineId, tx);
    if (live?.createdByUserId !== row.owner) return null;
    return { machine: live.name, terminal: row.handle, available: true };
  });
}

/** One instance per authenticated control connection. A ready status from a
 * fresh attachment replaces the previous binding, including during re-ensure. */
export class TerminalCli {
  private readonly bindings = new Map<string, string>();
  private readonly pending = new Map<string, Request & { canceled?: boolean }>();
  private windowStart = 0;
  private admitted = 0;

  async status(channel: Channel, status: { session_id: string; state: string; info?: Record<string, unknown> }): Promise<void> {
    const key = status.session_id;
    if (!channel.current()) return;
    if (status.state !== "ready") {
      if (["lost", "closed", "failed", "error"].includes(status.state)) this.bindings.delete(key);
      return;
    }
    const binding = id.safeParse(status.info?.cli_binding_id);
    this.bindings.delete(key);
    if (!session.safeParse(key).success || !binding.success || this.bindings.size >= 1024) return;
    this.bindings.set(key, binding.data);
    await channel.send("cli_bound", { cli_version: 1, session_id: key, binding_id: binding.data });
  }

  async receive(channel: Channel, raw: unknown): Promise<void> {
    if (!channel.current()) return;
    const parsed = request.safeParse(raw);
    if (!parsed.success) {
      const stop = cancel.safeParse(raw);
      if (stop.success) {
        const item = this.pending.get(stop.data.request_id);
        if (item && item.session_id === stop.data.session_id && item.binding_id === stop.data.binding_id) {
          // Keep counting the slot until the outstanding database work returns.
          item.canceled = true;
        }
      }
      return;
    }
    const input = { ...parsed.data, canceled: false };
    const { session_id, binding_id, request_id, deadline_ms } = input;
    const now = Date.now();
    if (deadline_ms <= now || deadline_ms > now + 10_000 || this.pending.has(request_id)) return;
    if (this.bindings.get(session_id) !== binding_id) return;
    if (now - this.windowStart >= 1000) {
      this.windowStart = now;
      this.admitted = 0;
    }
    const reply = { cli_version: 1, binding_id, request_id };
    if (++this.admitted > 64 || this.pending.size >= 32 ||
        [...this.pending.values()].filter(r => r.session_id === session_id).length >= 8) {
      await channel.send("cli_result", { ...reply, code: "UNAVAILABLE" });
      return;
    }
    this.pending.set(request_id, input);
    const current = () => !input.canceled && channel.current() && this.pending.get(request_id) === input &&
      this.bindings.get(session_id) === binding_id && Date.now() < deadline_ms;
    try {
      const result = await context(channel.machineId, input, current).catch(() => undefined);
      if (!current()) return;
      if (result) {
        await channel.send("cli_result", { ...reply, code: "OK", result });
      } else {
        await channel.send("cli_result", { ...reply, code: result === null ? "DENIED" : "UNAVAILABLE" });
      }
    } finally {
      if (this.pending.get(request_id) === input) this.pending.delete(request_id);
    }
  }
}
