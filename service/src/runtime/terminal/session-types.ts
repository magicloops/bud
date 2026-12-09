import type { MachineId } from "../../db/schema.js";
/**
 * `lost`: the terminal is open (it keeps its handle and can be restarted or
 * closed) but its holder process on the machine is gone.
 */
export type SessionState = "pending" | "creating" | "ready" | "active" | "idle" | "lost" | "closed";
export type TerminalLostReason = "machine_restarted" | "holder_gone";

/** Rejection for a request to a terminal whose holder is gone. */
export const TERMINAL_LOST = "terminal_lost";

export interface TerminalSession {
  sessionId: string;
  threadId: string | null;
  machineId: MachineId;
  instanceId: string | null;
  /** `t1`, `t2`, …; null only on rows closed before handles existed. */
  handle: string | null;
  isDefault: boolean;
  label: string | null;
  closedAt: Date | null;
  /** Set while `state` is `lost`. */
  lostAt: Date | null;
  lostReason: TerminalLostReason | null;
  state: SessionState;
  cols: number;
  rows: number;
  cwd: string | null;
  createdAt: Date;
  startedAt: Date | null;
  lastActivityAt: Date | null;
  outputLogBytes: number;
  createdByUserId?: string | null;
  tenantId?: string | null;
}
