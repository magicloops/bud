import type { MachineId } from "../db/schema.js";
/** Registry transitions, after the new carrier is routable. No heartbeat events. */
const listeners = new Set<(machineId: MachineId) => void>();
export function subscribePresence(listener: (machineId: MachineId) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function notifyPresence(machineId: MachineId) {
  for (const listener of listeners) listener(machineId);
}
