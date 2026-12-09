import type WebSocket from "ws";
import { notifyPresence } from "../transport/presence-events.js";
import type { DataPlaneTransportKind } from "../transport/data-plane-router.js";
import type { MachineId } from "../db/schema.js";

export type TimeoutHandle = ReturnType<typeof setTimeout>;

export interface SessionTracker {
  machineId: MachineId;
  sessionId: string;
  browserCapability?: unknown;
  deviceSessionId?: string;
  transportSessionId?: string;
  drainState?: "active" | "draining";
  lastHeartbeat: number;
  socket: WebSocket;
  supportsEnvelopeBinary?: boolean;
  supportsStreamFrames?: boolean;
  streamFamilies?: Set<string>;
  dataTransportKind?: DataPlaneTransportKind;
  timeout?: TimeoutHandle;
}

export const sessions = new Map<MachineId, SessionTracker>();

export function clearTrackerTimeout(tracker: SessionTracker | null | undefined): void {
  if (!tracker?.timeout) {
    return;
  }
  clearTimeout(tracker.timeout);
  tracker.timeout = undefined;
}

export function registerActiveSessionTracker(
  activeSessions: Map<string, SessionTracker>,
  tracker: SessionTracker
): SessionTracker | null {
  const previous = activeSessions.get(tracker.machineId) ?? null;
  clearTrackerTimeout(previous);
  activeSessions.set(tracker.machineId, tracker);
  notifyPresence(tracker.machineId);
  return previous;
}

export function getActiveSessionTracker(
  activeSessions: Map<string, SessionTracker>,
  machineId: MachineId,
  tracker: SessionTracker | null | undefined
): SessionTracker | null {
  if (!tracker) {
    return null;
  }
  return activeSessions.get(machineId) === tracker ? tracker : null;
}

export function deleteSessionTrackerIfCurrent(
  activeSessions: Map<string, SessionTracker>,
  tracker: SessionTracker | null | undefined
): boolean {
  if (!tracker) {
    return false;
  }
  if (activeSessions.get(tracker.machineId) !== tracker) {
    return false;
  }
  activeSessions.delete(tracker.machineId);
  notifyPresence(tracker.machineId);
  clearTrackerTimeout(tracker);
  return true;
}

export function getActiveMachineIds(): MachineId[] {
  return Array.from(sessions.keys());
}

export function isMachineOnline(machineId: MachineId): boolean {
  const session = sessions.get(machineId);
  return session !== undefined && session.socket.readyState === session.socket.OPEN;
}
