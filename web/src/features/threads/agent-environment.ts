import type { ApiAgentEnvironment } from '../../lib/api-types.ts'

/**
 * A terminal's connection is live evidence about the machine it runs on. The
 * agent environment follows the Bud's default machine, so the evidence is
 * applied only when the terminal is on that machine; a terminal elsewhere
 * says nothing about it. A Bud with no machine stays `no_machine`.
 */
export function applyTerminalMachinePresence(
  current: ApiAgentEnvironment | null,
  args: { budId: string; defaultMachineId: string | null; terminalMachineId: string; online: boolean },
): ApiAgentEnvironment | null {
  const base = current?.bud_id === args.budId ? current : null
  const machineId = base ? base.machine_id : args.defaultMachineId
  if (machineId !== args.terminalMachineId) return current
  const status = args.online ? 'online' : 'offline'
  const machineTools = args.online ? 'available' : 'unavailable'
  return {
    mode: args.online ? 'normal' : 'machine_offline',
    bud_id: args.budId,
    machine_id: machineId,
    machine_status: status,
    reason: args.online ? null : 'machine_disconnected',
    last_seen_at: base?.last_seen_at ?? null,
    machines: (base?.machines ?? []).map((machine) => (machine.machine_id === machineId ? { ...machine, status } : machine)),
    tools: { terminal: machineTools, web_view: machineTools, ask_user_questions: 'available' },
  }
}
