/**
 * `machine_presence` on the owner feed (`/api/me/thread-list/stream`): one of
 * the owner's machines connected or disconnected.
 */
export type MachinePresence = { machine_id: string; status: 'online' | 'offline' }
export type MachinePresenceHandler = (machineId: string, status: MachinePresence['status']) => void

/** The event's payload, or null when it is not a usable presence event. */
export function parseMachinePresence(data: string): MachinePresence | null {
  try {
    const value: unknown = JSON.parse(data)
    if (typeof value !== 'object' || value === null) return null
    const { machine_id, status } = value as Record<string, unknown>
    if (typeof machine_id !== 'string' || machine_id.length === 0) return null
    if (status !== 'online' && status !== 'offline') return null
    return { machine_id, status }
  } catch {
    return null
  }
}
