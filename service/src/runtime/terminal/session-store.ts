import type { FastifyBaseLogger } from "fastify";
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../../db/client.js";
import { budTable, terminalSessionTable, threadTable } from "../../db/schema.js";
import { TERMINAL_PROTO_VERSION } from "../../config.js";
import type { DaemonTransportRouter } from "../../transport/daemon-router.js";
import { daemonTransportRouter } from "../../transport/composite-daemon-router.js";
import type { TerminalSession } from "./session-types.js";

type TerminalSessionRow = typeof terminalSessionTable.$inferSelect;

/** Live terminals one thread may hold. Enforced only in `openTerminal`. */
export const MAX_OPEN_TERMINALS_PER_THREAD = 8;

export type OpenTerminalInput = {
  threadId: string;
  budId: string;
  createdByUserId?: string | null;
} & (
  | { mode: "default"; cwd?: string | null; label?: string | null }
  | { mode: "explicit"; cwd?: string | null; label?: string | null; requestKey?: string | null }
);

export class TerminalOpenError extends Error {
  constructor(
    readonly code: "thread_not_found" | "terminal_limit_reached",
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
        .select({ threadId: threadTable.threadId, tenantId: threadTable.tenantId, ownerUserId: threadTable.createdByUserId })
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

      const [counter] = await tx
        .update(threadTable)
        .set({ terminalHandleSeq: sql`${threadTable.terminalHandleSeq} + 1` })
        .where(eq(threadTable.threadId, input.threadId))
        .returning({ seq: threadTable.terminalHandleSeq });

      const sessionId = `sess_${ulid()}`;
      const [row] = await tx.insert(terminalSessionTable).values({
        sessionId,
        threadId: input.threadId,
        budId: input.budId,
        instanceId: null,
        state: "pending",
        handle: `t${counter.seq}`,
        isDefault: !live.some((existing) => existing.isDefault),
        label: input.label?.trim() ? input.label.trim().slice(0, 80) : null,
        cwd: input.cwd?.trim() ? input.cwd.trim() : null,
        openRequestKey: requestKey,
        // A terminal inherits its thread's owner (AGENTS.md §4.6).
        createdByUserId: input.createdByUserId ?? thread.ownerUserId ?? undefined,
        tenantId: thread.tenantId ?? undefined,
      }).returning();

      this.logger.info(
        { threadId: input.threadId, sessionId, budId: input.budId, handle: row.handle, isDefault: row.isDefault },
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
  async getBudCapabilities(budId: string): Promise<Record<string, unknown> | null> {
    const row = await db.query.budTable.findFirst({
      columns: { capabilities: true },
      where: eq(budTable.budId, budId),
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

    if (session.state === "ready" || session.state === "active" || session.state === "idle") {
      if (!this.daemonTransport.isBudOnline(session.budId)) {
        this.logger.warn(
          { sessionId, budId: session.budId, state: session.state },
          "Session state is ready but bud is offline"
        );
        return { ok: false, resumed: false, error: "bud_offline" };
      }
      return { ok: true, resumed: true };
    }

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
      config: {
        cols: session.cols,
        rows: session.rows,
        // Start directory for a terminal that does not exist on the machine
        // yet: the `cwd` given to `terminal_open`, or the last directory the
        // shell reported if its holder has to be recreated.
        ...(session.cwd ? { cwd: session.cwd } : {}),
      },
      ...(resumeFromOffset > 0 ? { resume_from_offset: resumeFromOffset } : {})
    };

    const sent = this.daemonTransport.sendFrameToBud(session.budId, payload);
    if (!sent) {
      this.logger.warn({ sessionId, budId: session.budId }, "Failed to send terminal_ensure (bud offline)");
      return { ok: false, resumed: false, error: "bud_offline" };
    }

    await db
      .update(terminalSessionTable)
      .set({ state: "creating", lastActivityAt: new Date() })
      .where(eq(terminalSessionTable.sessionId, sessionId));

    this.logger.info({ sessionId, budId: session.budId }, "terminal_ensure sent");
    return { ok: true, resumed: false, created: true };
  }

  /**
   * Close the row. If it was the thread's default, the oldest remaining live
   * terminal becomes the default; a thread may also be left with none.
   */
  async markClosed(sessionId: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ threadId: terminalSessionTable.threadId })
        .from(terminalSessionTable)
        .where(eq(terminalSessionTable.sessionId, sessionId))
        .limit(1);
      if (!current) {
        return;
      }
      // Same lock order as `openTerminal`: thread row first.
      if (current.threadId) {
        await tx.select({ threadId: threadTable.threadId }).from(threadTable)
          .where(eq(threadTable.threadId, current.threadId)).for("update");
      }
      await tx
        .update(terminalSessionTable)
        .set({ state: "closed", closedAt: sql`COALESCE(closed_at, now())`, isDefault: false })
        .where(eq(terminalSessionTable.sessionId, sessionId));
      if (!current.threadId) {
        return;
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
    });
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
      };
    }
  ): Promise<void> {
    const now = new Date();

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
        // A daemon-announced closure must stamp closedAt: session lookups
        // filter on closedAt IS NULL, so leaving it unset pinned threads to a
        // dead session forever (ensure kept returning session_closed instead
        // of provisioning a fresh one — live §A holder-crash finding).
        closedAt: payload.state === "closed" ? sql`COALESCE(closed_at, now())` : undefined,
        lastActivityAt: now
      })
      .where(eq(terminalSessionTable.sessionId, sessionId));

    if (payload.state === "closed") {
      // Releases the default flag and promotes another live terminal.
      await this.markClosed(sessionId);
    }
  }

  async updateCwd(sessionId: string, cwd: string): Promise<void> {
    await db
      .update(terminalSessionTable)
      .set({ cwd, lastActivityAt: new Date() })
      .where(eq(terminalSessionTable.sessionId, sessionId));
  }

  async listSessionIdsForBud(
    budId: string,
    options?: { activeOnly?: boolean }
  ): Promise<string[]> {
    const where = options?.activeOnly
      ? and(
          eq(terminalSessionTable.budId, budId),
          isNull(terminalSessionTable.closedAt)
        )
      : eq(terminalSessionTable.budId, budId);

    const rows = await db.query.terminalSessionTable.findMany({
      where,
      columns: { sessionId: true }
    });

    return rows.map((row) => row.sessionId);
  }

  async suspendSessionsForBud(budId: string): Promise<void> {
    const result = await db
      .update(terminalSessionTable)
      .set({ state: "pending" })
      .where(
        and(
          eq(terminalSessionTable.budId, budId),
          inArray(terminalSessionTable.state, ["ready", "active", "idle", "creating"]),
          isNull(terminalSessionTable.closedAt)
        )
      );

    this.logger.info(
      { budId, updatedCount: result.rowCount, component: "terminal_session_store" },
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
      budId: row.budId,
      instanceId: row.instanceId,
      handle: row.handle,
      isDefault: row.isDefault,
      label: row.label,
      closedAt: row.closedAt,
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
