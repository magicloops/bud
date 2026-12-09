/**
 * Pure helpers for a thread's terminals (a thread can hold several).
 *
 * Thread rows carry `terminals` (live, oldest first); the terminal pane picks
 * one to render, tool calls name one by handle or session id, and thread
 * cards summarize all of them in one indicator.
 */
import type { ApiThreadTerminal } from '../../lib/api-types'

/** One live terminal of a thread, from a thread row or a terminal tool result. */
export type ThreadTerminal = ApiThreadTerminal

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

export const defaultTerminal = (terminals: readonly ThreadTerminal[]): ThreadTerminal | null =>
  terminals.find((terminal) => terminal.is_default) ?? terminals[0] ?? null

/**
 * The terminal the pane renders: the preferred one while it is still live,
 * else the default, else the oldest remaining one, else none.
 */
export const selectTerminalSessionId = (
  terminals: readonly ThreadTerminal[],
  preferredSessionId: string | null,
): string | null => {
  if (preferredSessionId && terminals.some((terminal) => terminal.session_id === preferredSessionId)) {
    return preferredSessionId
  }
  return defaultTerminal(terminals)?.session_id ?? null
}

/** Which terminal a tool call or result names. All null means the default. */
export type ToolTerminalTarget = { sessionId: string | null; handle: string | null }

/**
 * Reads the terminal a tool row names: results carry `terminal_session_id` /
 * `terminal_handle` (where the call actually ran); calls and pending tools
 * carry the requested handle as `terminal` (top-level or under `args`).
 */
export const toolTerminalTarget = (
  payload: Record<string, unknown> | null | undefined,
): ToolTerminalTarget => {
  if (!payload) {
    return { sessionId: null, handle: null }
  }
  const args = isRecord(payload.args) ? payload.args : null
  return {
    sessionId: nonEmptyString(payload.terminal_session_id),
    handle:
      nonEmptyString(payload.terminal_handle) ??
      nonEmptyString(payload.terminal) ??
      nonEmptyString(args?.terminal),
  }
}

/**
 * Resolves a tool's terminal against the live list: by session id, then by
 * handle, and the default when the tool named none. A named terminal that is
 * not live resolves to null: the caller keeps its current selection.
 */
export const resolveToolTerminalSessionId = (
  terminals: readonly ThreadTerminal[],
  target: ToolTerminalTarget,
): string | null => {
  if (target.sessionId) {
    const bySession = terminals.find((terminal) => terminal.session_id === target.sessionId)
    if (bySession) {
      return bySession.session_id
    }
  }
  if (target.handle) {
    return terminals.find((terminal) => terminal.handle === target.handle)?.session_id ?? null
  }
  if (target.sessionId) {
    return null
  }
  return defaultTerminal(terminals)?.session_id ?? null
}

/** `t2` or `t2 · dev server`; a terminal without a handle falls back to its label. */
export const terminalDisplayName = (terminal: Pick<ThreadTerminal, 'handle' | 'label'>): string => {
  const handle = terminal.handle ?? null
  const label = terminal.label?.trim() || null
  if (handle && label) {
    return `${handle} · ${label}`
  }
  return handle ?? label ?? 'terminal'
}

/**
 * One indicator for a thread card: `active` when any terminal is running
 * something, otherwise the default terminal's state.
 */
export const summarizeThreadTerminals = (
  terminals: readonly ThreadTerminal[] | null | undefined,
): { count: number; state: string | null } => {
  const live = terminals ?? []
  if (live.length === 0) {
    return { count: 0, state: null }
  }
  const state = live.some((terminal) => terminal.state === 'active')
    ? 'active'
    : (defaultTerminal(live)?.state ?? null)
  return { count: live.length, state }
}

export const upsertThreadTerminal = (
  terminals: readonly ThreadTerminal[],
  terminal: ThreadTerminal,
): ThreadTerminal[] => {
  const next: ThreadTerminal = {
    session_id: terminal.session_id,
    handle: terminal.handle,
    label: terminal.label,
    state: terminal.state,
    is_default: terminal.is_default,
    machine_id: terminal.machine_id,
  }
  const index = terminals.findIndex((entry) => entry.session_id === next.session_id)
  if (index === -1) {
    // Opened last, so it is the newest: the list stays oldest first.
    return [...terminals, next]
  }
  return terminals.map((entry, position) => (position === index ? next : entry))
}

export const removeThreadTerminal = (
  terminals: readonly ThreadTerminal[],
  sessionId: string,
): ThreadTerminal[] => terminals.filter((terminal) => terminal.session_id !== sessionId)

/**
 * The live list from a `terminal.open` / `terminal.close` / `terminal.list`
 * result (`terminals: [{terminal, session_id, label, default, state, cwd, machine_id}]`).
 * Null when the payload carries no usable list.
 */
export const terminalsFromToolPayload = (
  payload: Record<string, unknown> | null | undefined,
): ThreadTerminal[] | null => {
  if (!payload || payload.kind !== 'terminals' || payload.ok !== true || !Array.isArray(payload.terminals)) {
    return null
  }
  const terminals: ThreadTerminal[] = []
  for (const entry of payload.terminals) {
    if (!isRecord(entry)) {
      return null
    }
    const sessionId = nonEmptyString(entry.session_id)
    const machineId = nonEmptyString(entry.machine_id)
    if (!sessionId || !machineId) {
      return null
    }
    terminals.push({
      session_id: sessionId,
      handle: nonEmptyString(entry.terminal),
      label: nonEmptyString(entry.label),
      state: nonEmptyString(entry.state) ?? 'pending',
      is_default: entry.default === true,
      machine_id: machineId,
    })
  }
  return terminals
}

export const isTerminalToolName = (toolName: string | null | undefined): boolean =>
  typeof toolName === 'string' && toolName.startsWith('terminal.')

/**
 * Whether tool rows should say which terminal they ran in: only once the
 * thread has, or its loaded history shows, more than one terminal.
 */
export const transcriptUsesSeveralTerminals = (
  messages: ReadonlyArray<{ role: string; tool_payload?: Record<string, unknown> | null }>,
): boolean => {
  let first: string | null = null
  for (const message of messages) {
    if (message.role !== 'tool' || !message.tool_payload) {
      continue
    }
    const tool = message.tool_payload.tool
    if (tool === 'terminal.open' || tool === 'terminal.close') {
      return true
    }
    const handle = nonEmptyString(message.tool_payload.terminal_handle)
    if (!handle) {
      continue
    }
    if (first === null) {
      first = handle
    } else if (first !== handle) {
      return true
    }
  }
  return false
}
