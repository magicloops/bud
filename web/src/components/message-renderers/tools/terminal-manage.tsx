import type { ToolContentRendererProps } from '../types'

type ListedTerminal = {
  handle: string
  label: string | null
  isDefault: boolean
  state: string | null
  cwd: string | null
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

function listedTerminals(payload: Record<string, unknown>): ListedTerminal[] {
  if (!Array.isArray(payload.terminals)) return []
  const listed: ListedTerminal[] = []
  for (const entry of payload.terminals) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const handle = text(record.terminal)
    if (!handle) continue
    listed.push({
      handle,
      label: text(record.label),
      isDefault: record.default === true,
      state: text(record.state),
      cwd: text(record.cwd),
    })
  }
  return listed
}

function pendingLabel(payload: Record<string, unknown>): string {
  if (payload.tool === 'terminal.open') {
    const label = text(payload.label)
    const cwd = text(payload.cwd)
    return `Opening a terminal${label ? ` (${label})` : ''}${cwd ? ` in ${cwd}` : ''}`
  }
  if (payload.tool === 'terminal.close') {
    const handle = text(payload.terminal)
    return handle ? `Closing ${handle}` : 'Closing a terminal'
  }
  return 'Listing terminals'
}

/**
 * `terminal.open` / `terminal.close` / `terminal.list` (`kind: "terminals"`):
 * the service's one-line summary, then the thread's terminals after the call
 * with the one just opened marked. A call still in flight shows what it asked for.
 */
export function TerminalManageContent({ payload }: ToolContentRendererProps) {
  const settled = payload.kind === 'terminals'
  const failed = settled && payload.ok === false
  const summary = text(payload.summary)
  const error = text(payload.error)
  const opened =
    payload.opened && typeof payload.opened === 'object'
      ? text((payload.opened as Record<string, unknown>).terminal)
      : null
  const terminals = settled ? listedTerminals(payload) : []

  return (
    <div className="rounded-md border border-dashed border-border bg-muted/30 px-3 py-2 text-[12px] text-muted-foreground">
      <div className={failed ? 'text-destructive' : undefined}>
        {settled ? (summary ?? error ?? (failed ? 'Terminal request failed' : 'Done')) : pendingLabel(payload)}
      </div>
      {terminals.length > 0 ? (
        <ul className="mt-1.5 space-y-0.5" aria-label="Open terminals">
          {terminals.map((terminal) => (
            <li key={terminal.handle} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="font-mono text-foreground">{terminal.handle}</span>
              {terminal.label ? <span>{terminal.label}</span> : null}
              {terminal.isDefault ? (
                <span className="text-[10px] uppercase tracking-wide">default</span>
              ) : null}
              {terminal.handle === opened ? (
                <span className="text-[10px] uppercase tracking-wide text-emerald-700 dark:text-emerald-300">new</span>
              ) : null}
              {terminal.state ? <span className="text-[11px]">{terminal.state}</span> : null}
              {terminal.cwd ? <span className="min-w-0 truncate font-mono text-[11px]">{terminal.cwd}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}
