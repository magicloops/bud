import { terminalContentDir } from "../../bud-content/machine-paths.js";
import type { FastifyBaseLogger } from "fastify";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../../db/client.js";
import { machineTable, terminalSessionTable, threadTable } from "../../db/schema.js";
import { TERMINAL_PROTO_VERSION } from "../../config.js";
import type { DaemonTransportRouter } from "../../transport/daemon-router.js";
import { daemonTransportRouter } from "../../transport/composite-daemon-router.js";
import { TERMINAL_LOST, type TerminalLostReason, type TerminalSession } from "./session-types.js";
import type { MachineId } from "../../db/schema.js";
import { getDefaultMachineForThread, getThreadMachine } from "../../machines/grants.js";
import { recordPendingClose } from "./pending-close.js";

type TerminalSessionRow = typeof terminalSessionTable.$inferSelect;

/** Live terminals one thread may hold. Enforced only in `openTerminal`. */
export const MAX_OPEN_TERMINALS_PER_THREAD = 8;

export type OpenTerminalInput = {
  threadId: string;
  /** Omitted: the default machine of the thread's Bud. Named: it must be granted to that Bud. */
  machineId?: MachineId | null;
  createdByUserId?: string | null;
} & (
  | { mode: "default"; cwd?: string | null; label?: string | null }
  | { mode: "explicit"; cwd?: string | null; label?: string | null; requestKey?: string | null }
);

export class TerminalOpenError extends Error {
  constructor(
    readonly code: "thread_not_found" | "terminal_limit_reached" | "no_machine" | "machine_not_granted",
    /** Handles of the live terminals, for the limit error. */
    readonly openHandles: string[] = [],
  ) {
    super(code);
  }
}

export class TerminalSessionStore {
  private readonly logger: FastifyBaseLogger;
  private readonly daemonTransport: DaemonTransportRouter;

  constructor(
    logger: FastifyBaseLogger,
    daemonTransport: DaemonTransportRouter = daemonTransportRouter,
  ) {
    this.logger = logger;
    this.daemonTransport = daemonTransport;
  }

  /**
   * The one way a terminal row is created. REST, the agent tool and the
   * implicit first-use open all come through here, so the cap, the handle,
   * the default flag and the insert are decided together under one lock on
   * the thread row.
   *
   * - `mode: "default"` returns the thread's live default terminal if there
   *   is one, and opens it otherwise. This is what "the thread's terminal"
   *   meant before a thread could hold several.
   * - `mode: "explicit"` always opens another terminal. `requestKey` makes a
   *   retry after a lost response return the terminal the first attempt made.
   */
  async openTerminal(input: OpenTerminalInput): Promise<{ session: TerminalSession; created: boolean }> {
    return db.transaction(async (tx) => {
      const [thread] = await tx
        .select({ threadId: threadTable.threadId, tenantId: threadTable.tenantId, ownerUserId: threadTable.createdByUserId,
          forkTerminalMachineId: threadTable.forkTerminalMachineId, forkTerminalCwd: threadTable.forkTerminalCwd })
        .from(threadTable)
        .where(eq(threadTable.threadId, input.threadId))
        .for("update")
        .limit(1);
      if (!thread) {
        throw new TerminalOpenError("thread_not_found");
      }

      const live = await tx
        .select()
        .from(terminalSessionTable)
        .where(and(eq(terminalSessionTable.threadId, input.threadId), isNull(terminalSessionTable.closedAt)))
        .orderBy(asc(terminalSessionTable.createdAt), asc(terminalSessionTable.sessionId));

      if (input.mode === "default") {
        const current = live.find((row) => row.isDefault) ?? live[0];
        if (current) {
          if (!current.isDefault) {
            await tx.update(terminalSessionTable).set({ isDefault: true })
              .where(eq(terminalSessionTable.sessionId, current.sessionId));
          }
          return { session: this.rowToSession({ ...current, isDefault: true }), created: false };
        }
      }

      const requestKey = input.mode === "explicit" ? input.requestKey ?? null : null;
      if (requestKey) {
        const [prior] = await tx
          .select()
          .from(terminalSessionTable)
          .where(and(eq(terminalSessionTable.threadId, input.threadId), eq(terminalSessionTable.openRequestKey, requestKey)))
          .limit(1);
        if (prior) {
          return { session: this.rowToSession(prior), created: false };
        }
      }

      if (live.length >= MAX_OPEN_TERMINALS_PER_THREAD) {
        throw new TerminalOpenError("terminal_limit_reached", live.map((row) => row.handle ?? row.sessionId));
      }

      // The thread's Bud must hold a grant to the machine. With none named, the
      // Bud's default machine is used.
      // A forked thread's first terminal starts where its source's default
      // terminal was: that machine, if the Bud still holds a grant to it, and
      // that directory. Only when the call names neither, and only for the
      // thread's first terminal.
      let forkStart: Awaited<ReturnType<typeof getThreadMachine>> = null;
      if (!input.machineId && thread.forkTerminalMachineId) {
        const [prior] = await tx.select({ sessionId: terminalSessionTable.sessionId }).from(terminalSessionTable)
          .where(eq(terminalSessionTable.threadId, input.threadId)).limit(1);
        if (!prior) forkStart = await getThreadMachine(input.threadId, thread.forkTerminalMachineId, tx);
      }
      const machine = input.machineId
        ? await getThreadMachine(input.threadId, input.machineId, tx)
        : forkStart ?? await getDefaultMachineForThread(input.threadId, tx);
      if (!machine) {
        throw new TerminalOpenError(input.machineId ? "machine_not_granted" : "no_machine");
      }
      const startCwd = input.cwd?.trim() || (forkStart ? thread.forkTerminalCwd : null) || null;

      const [counter] = await tx
        .update(threadTable)
        .set({ terminalHandleSeq: sql`${threadTable.terminalHandleSeq} + 1` })
        .where(eq(threadTable.threadId, input.threadId))
        .returning({ seq: threadTable.terminalHandleSeq });

      const sessionId = `sess_${ulid()}`;
      const [row] = await tx.insert(terminalSessionTable).values({
        sessionId,
        threadId: input.threadId,
        machineId: machine.machineId,
        instanceId: null,
        state: "pending",
        handle: `t${counter.seq}`,
        isDefault: !live.some((existing) => existing.isDefault),
        label: input.label?.trim() ? input.label.trim().slice(0, 80) : null,
        cwd: startCwd,
        openRequestKey: requestKey,
        // A terminal inherits its thread's owner (AGENTS.md §4.6).
        createdByUserId: input.createdByUserId ?? thread.ownerUserId ?? undefined,
        tenantId: thread.tenantId ?? undefined,
      }).returning();

      this.logger.info(
        { threadId: input.threadId, sessionId, machineId: machine.machineId, handle: row.handle, isDefault: row.isDefault },
        "Opened terminal for thread"
      );
      return { session: this.rowToSession(row), created: true };
    });
  }

  /** The thread's live default terminal: the one a tool call uses when it names none. */
  async getDefaultSessionForThread(threadId: string): Promise<TerminalSession | null> {
    const rows = await db
      .select()
      .from(terminalSessionTable)
      .where(and(eq(terminalSessionTable.threadId, threadId), isNull(terminalSessionTable.closedAt)))
      .orderBy(desc(terminalSessionTable.isDefault), asc(terminalSessionTable.createdAt), asc(terminalSessionTable.sessionId))
      .limit(1);
    return rows[0] ? this.rowToSession(rows[0]) : null;
  }

  /** A live terminal of the thread by handle (`t2`). Closed terminals do not resolve. */
  async getSessionByHandle(threadId: string, handle: string): Promise<TerminalSession | null> {
    const [row] = await db
      .select()
      .from(terminalSessionTable)
      .where(and(
        eq(terminalSessionTable.threadId, threadId),
        eq(terminalSessionTable.handle, handle),
        isNull(terminalSessionTable.closedAt),
      ))
      .limit(1);
    return row ? this.rowToSession(row) : null;
  }

  /** Every live terminal of the thread, oldest first. */
  async listSessionsForThread(threadId: string): Promise<TerminalSession[]> {
    const rows = await db
      .select()
      .from(terminalSessionTable)
      .where(and(eq(terminalSessionTable.threadId, threadId), isNull(terminalSessionTable.closedAt)))
      .orderBy(asc(terminalSessionTable.createdAt), asc(terminalSessionTable.sessionId));
    return rows.map((row) => this.rowToSession(row));
  }

  /** The bud's last advertised `hello` capabilities (null when unknown). */
  async getMachineCapabilities(machineId: MachineId): Promise<Record<string, unknown> | null> {
    const row = await db.query.machineTable.findFirst({
      columns: { capabilities: true },
      where: and(eq(machineTable.machineId, machineId), isNull(machineTable.deletedAt)),
    });
    const capabilities = row?.capabilities;
    return capabilities && typeof capabilities === "object" && !Array.isArray(capabilities)
      ? (capabilities as Record<string, unknown>)
      : null;
  }

  async getSession(sessionId: string): Promise<TerminalSession | null> {
    const row = await db.query.terminalSessionTable.findFirst({
      where: eq(terminalSessionTable.sessionId, sessionId)
    });
    return row ? this.rowToSession(row) : null;
  }

  async ensureSession(
    sessionId: string,
    options: { resumeFromOffset?: number } = {},
  ): Promise<{ ok: boolean; resumed: boolean; created?: boolean; error?: string }> {
    const session = await this.getSession(sessionId);
    if (!session) {
      return { ok: false, resumed: false, error: "session_not_found" };
    }

    if (session.state === "closed") {
      return { ok: false, resumed: false, error: "session_closed" };
    }

    // The holder is gone. Only an explicit restart starts a shell for a
    // terminal that had one (`TerminalSessionManager.restartTerminal`).
    if (session.state === "lost") {
      return { ok: false, resumed: false, error: TERMINAL_LOST };
    }

    if (session.state === "ready" || session.state === "active" || session.state === "idle") {
      if (!this.daemonTransport.isMachineOnline(session.machineId)) {
        this.logger.warn(
          { sessionId, machineId: session.machineId, state: session.state },
          "Session state is ready but bud is offline"
        );
        return { ok: false, resumed: false, error: "machine_offline" };
      }
      return { ok: true, resumed: true };
    }

    const contentDir = !session.startedAt && session.threadId ? await terminalContentDir(db, sessionId) : null;
    const resumeFromOffset =
      typeof options.resumeFromOffset === "number" &&
      Number.isFinite(options.resumeFromOffset) &&
      options.resumeFromOffset > 0
        ? Math.floor(options.resumeFromOffset)
        : 0;

    const payload = {
      proto: TERMINAL_PROTO_VERSION,
      type: "terminal_ensure",
      id: `msg_${ulid()}`,
      ts: Date.now(),
      ext: {},
      session_id: sessionId,
      // `start` may spawn a shell; anything else only attaches to one. A
      // terminal that has reported `ready` (`started_at` is set) is never
      // started again here: if its holder is gone the daemon answers `lost`.
      // A restart clears `started_at`, so it is a start again.
      mode: session.startedAt ? "attach" : "start",
      config: {
        ...(contentDir ? { env: { BUD_CONTENT_DIR: contentDir } } : {}),
        cols: session.cols,
        rows: session.rows,
        // Start directory for a terminal that does not exist on the machine
        // yet: the `cwd` given to `terminal_open`, or the last directory the
        // shell reported when it is restarted.
        ...(session.cwd ? { cwd: session.cwd } : {}),
      },
      ...(resumeFromOffset > 0 ? { resume_from_offset: resumeFromOffset } : {})
    };

    const sent = this.daemonTransport.sendFrameToMachine(session.machineId, payload);
    if (!sent) {
      this.logger.warn({ sessionId, machineId: session.machineId }, "Failed to send terminal_ensure (bud offline)");
      return { ok: false, resumed: false, error: "machine_offline" };
    }

    await db
      .update(terminalSessionTable)
      .set({ state: "creating", lastActivityAt: new Date() })
      .where(eq(terminalSessionTable.sessionId, sessionId));

    this.logger.info({ sessionId, machineId: session.machineId }, "terminal_ensure sent");
    return { ok: true, resumed: false, created: true };
  }

  /**
   * Close the row. If it was the thread's default, the oldest remaining live
   * terminal becomes the default; a thread may also be left with none.
   *
   * Closing the row withdraws access; it does not stop the holder process on
   * the machine. Unless the daemon has just confirmed that the holder is gone
   * (`holderGone`), the same transaction records a pending close, which is
   * resent until the daemon confirms it. See `pending-close.ts`.
   */
  async markClosed(sessionId: string, options: { reason?: string | null; holderGone?: boolean } = {}): Promise<void> {
    await db.transaction((tx) => closeTerminalRow(tx, sessionId, options));
  }

  /**
   * The terminal's holder is gone. The row stays open and keeps its handle.
   * Returns false when nothing changed: the row is closed, unknown, or
   * already lost.
   */
  async markLost(sessionId: string, reason: TerminalLostReason): Promise<boolean> {
    const rows = await db
      .update(terminalSessionTable)
      .set({ state: "lost", lostAt: sql`now()`, lostReason: reason })
      .where(and(
        eq(terminalSessionTable.sessionId, sessionId),
        isNull(terminalSessionTable.closedAt),
        ne(terminalSessionTable.state, "lost"),
      ))
      .returning({ sessionId: terminalSessionTable.sessionId });
    return rows.length > 0;
  }

  /**
   * Take a lost terminal back to "about to start". `started_at` is cleared so
   * the next `terminal_ensure` is a start. Returns the row, or null if the
   * terminal was not lost (so two restarts cannot both go ahead).
   */
  async beginRestart(sessionId: string): Promise<TerminalSession | null> {
    const [row] = await db
      .update(terminalSessionTable)
      .set({ state: "pending", lostAt: null, lostReason: null, startedAt: null, lastActivityAt: new Date() })
      .where(and(
        eq(terminalSessionTable.sessionId, sessionId),
        isNull(terminalSessionTable.closedAt),
        eq(terminalSessionTable.state, "lost"),
      ))
      .returning();
    return row ? this.rowToSession(row) : null;
  }

  /**
   * Open terminals of a machine that have had a shell and are not known to be
   * lost. After the machine reconnects, each of these should have a holder.
   */
  async listStartedSessionIdsForMachine(machineId: MachineId): Promise<string[]> {
    const rows = await db
      .select({ sessionId: terminalSessionTable.sessionId })
      .from(terminalSessionTable)
      .where(and(
        eq(terminalSessionTable.machineId, machineId),
        isNull(terminalSessionTable.closedAt),
        isNotNull(terminalSessionTable.startedAt),
        ne(terminalSessionTable.state, "lost"),
      ));
    return rows.map((row) => row.sessionId);
  }

  async updateStatus(
    sessionId: string,
    payload: {
      state: string;
      info?: {
        pid?: number;
        cwd?: string;
        cols?: number;
        rows?: number;
        ring_next_offset?: number;
        mode?: string;
        integration?: string;
        close_confirmed?: boolean;
      };
    }
  ): Promise<void> {
    const now = new Date();
    if (payload.state === "closed") {
      // Before the row is stamped closed, so the transition is still visible
      // to `markClosed`. Releases the default flag and promotes another live
      // terminal; queues a close unless the daemon proved the holder is gone.
      await this.markClosed(sessionId, { reason: "daemon_closed", holderGone: payload.info?.close_confirmed === true });
    }

    await db
      .update(terminalSessionTable)
      .set({
        state: payload.state,
        cols: payload.info?.cols ?? undefined,
        rows: payload.info?.rows ?? undefined,
        cwd: payload.info?.cwd ?? undefined,
        // proto 0.3 status info no longer carries started_at; stamp it on the
        // first ready transition.
        startedAt: payload.state === "ready" ? sql`COALESCE(started_at, now())` : undefined,
        // A shell is running, whatever was believed before.
        ...(payload.state === "ready" ? { lostAt: null, lostReason: null } : {}),
        // A daemon-announced closure must stamp closedAt: session lookups
        // filter on closedAt IS NULL, so leaving it unset pinned threads to a
        // dead session forever (ensure kept returning session_closed instead
        // of provisioning a fresh one — live §A holder-crash finding).
        closedAt: payload.state === "closed" ? sql`COALESCE(closed_at, now())` : undefined,
        lastActivityAt: now
      })
      .where(eq(terminalSessionTable.sessionId, sessionId));
  }

  async updateCwd(sessionId: string, cwd: string): Promise<void> {
    await db
      .update(terminalSessionTable)
      .set({ cwd, lastActivityAt: new Date() })
      .where(eq(terminalSessionTable.sessionId, sessionId));
  }

  async listSessionIdsForMachine(
    machineId: MachineId,
    options?: { activeOnly?: boolean }
  ): Promise<string[]> {
    const where = options?.activeOnly
      ? and(
          eq(terminalSessionTable.machineId, machineId),
          isNull(terminalSessionTable.closedAt)
        )
      : eq(terminalSessionTable.machineId, machineId);

    const rows = await db.query.terminalSessionTable.findMany({
      where,
      columns: { sessionId: true }
    });

    return rows.map((row) => row.sessionId);
  }

  async suspendSessionsForMachine(machineId: MachineId): Promise<void> {
    const result = await db
      .update(terminalSessionTable)
      .set({ state: "pending" })
      .where(
        and(
          eq(terminalSessionTable.machineId, machineId),
          inArray(terminalSessionTable.state, ["ready", "active", "idle", "creating"]),
          isNull(terminalSessionTable.closedAt)
        )
      );

    this.logger.info(
      { machineId, updatedCount: result.rowCount, component: "terminal_session_store" },
      "Suspended terminal sessions for offline bud"
    );
  }

  async markIdleSessions(threshold: Date): Promise<number> {
    const result = await db
      .update(terminalSessionTable)
      .set({ state: "idle" })
      .where(
        and(
          inArray(terminalSessionTable.state, ["ready", "active"]),
          lt(terminalSessionTable.lastActivityAt, threshold)
        )
      );
    return result.rowCount ?? 0;
  }

  async listStaleIdleSessionIds(threshold: Date): Promise<string[]> {
    const rows = await db.query.terminalSessionTable.findMany({
      where: and(
        eq(terminalSessionTable.state, "idle"),
        lt(terminalSessionTable.lastActivityAt, threshold)
      ),
      columns: { sessionId: true }
    });

    return rows.map((row) => row.sessionId);
  }

  private rowToSession(row: TerminalSessionRow): TerminalSession {
    return {
      sessionId: row.sessionId,
      threadId: row.threadId,
      machineId: row.machineId,
      instanceId: row.instanceId,
      handle: row.handle,
      isDefault: row.isDefault,
      label: row.label,
      closedAt: row.closedAt,
      lostAt: row.lostAt,
      lostReason: (row.lostReason as TerminalLostReason | null) ?? null,
      state: row.state as TerminalSession["state"],
      cols: row.cols,
      rows: row.rows,
      cwd: row.cwd,
      createdAt: row.createdAt,
      startedAt: row.startedAt,
      lastActivityAt: row.lastActivityAt,
      outputLogBytes: row.outputLogBytes,
      createdByUserId: row.createdByUserId ?? null,
      tenantId: row.tenantId ?? null
    };
  }
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Close one terminal row inside the caller's transaction, so a caller that is
 * withdrawing access for another reason (a grant removed, a Bud deleted) closes
 * the terminal and records its pending close together with that change.
 * Returns the machine the terminal was on, or null if there was no such row.
 */
export async function closeTerminalRow(tx: Transaction, sessionId: string,
  options: { reason?: string | null; holderGone?: boolean } = {}): Promise<MachineId | null> {
  const [current] = await tx
    .select({ threadId: terminalSessionTable.threadId, machineId: terminalSessionTable.machineId,
      closedAt: terminalSessionTable.closedAt })
    .from(terminalSessionTable)
    .where(eq(terminalSessionTable.sessionId, sessionId))
    .limit(1);
  if (!current) {
    return null;
  }
  // Only the transition to closed owes a close: marking an already closed
  // row again must not re-queue one the daemon has confirmed.
  if (!options.holderGone && current.closedAt === null) {
    await recordPendingClose(tx, current.machineId, sessionId, options.reason ?? null);
  }
  // Same lock order as `openTerminal`: thread row first.
  if (current.threadId) {
    await tx.select({ threadId: threadTable.threadId }).from(threadTable)
      .where(eq(threadTable.threadId, current.threadId)).for("update");
  }
  await tx
    .update(terminalSessionTable)
    .set({ state: "closed", closedAt: sql`COALESCE(closed_at, now())`, isDefault: false, lostAt: null, lostReason: null })
    .where(eq(terminalSessionTable.sessionId, sessionId));
  if (!current.threadId) {
    return current.machineId;
  }
  const live = await tx
    .select({ sessionId: terminalSessionTable.sessionId, isDefault: terminalSessionTable.isDefault })
    .from(terminalSessionTable)
    .where(and(eq(terminalSessionTable.threadId, current.threadId), isNull(terminalSessionTable.closedAt)))
    .orderBy(asc(terminalSessionTable.createdAt), asc(terminalSessionTable.sessionId));
  if (live.length > 0 && !live.some((row) => row.isDefault)) {
    await tx.update(terminalSessionTable).set({ isDefault: true })
      .where(eq(terminalSessionTable.sessionId, live[0].sessionId));
  }
  return current.machineId;
}
