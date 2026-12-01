import type { MachineId } from "../../db/schema.js";
export type SessionState = "pending" | "creating" | "ready" | "active" | "idle" | "closed";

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
