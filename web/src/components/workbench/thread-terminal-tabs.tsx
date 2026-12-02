import { useState } from 'react'
import { Plus, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { terminalDisplayName, type ThreadTerminal } from '@/features/threads/thread-terminals'

type ThreadTerminalTabsProps = {
  terminals: ThreadTerminal[]
  selectedSessionId: string | null
  onSelect: (sessionId: string) => void
  onOpen: () => void
  /** Called after the confirm; the pane reports a failure in its own notice row. */
  onClose: (sessionId: string) => Promise<unknown>
  opening?: boolean
  closingSessionId?: string | null
}

/**
 * Switcher for a thread's terminals, sized to sit inside the terminal pane's
 * header: one tab per live terminal (handle and label, the default marked),
 * a close control on the selected tab, and a button to open another.
 */
export function ThreadTerminalTabs({
  terminals,
  selectedSessionId,
  onSelect,
  onOpen,
  onClose,
  opening = false,
  closingSessionId = null,
}: ThreadTerminalTabsProps) {
  const [confirmClose, setConfirmClose] = useState<ThreadTerminal | null>(null)
  const closing = closingSessionId !== null

  return (
    <div className="flex min-w-0 items-center gap-1" data-terminal-tabs>
      <div role="tablist" aria-label="Terminals" className="flex min-w-0 items-center gap-1 overflow-x-auto">
        {terminals.map((terminal) => {
          const selected = terminal.session_id === selectedSessionId
          const name = terminalDisplayName(terminal)
          return (
            <div
              key={terminal.session_id}
              className={cn(
                'flex shrink-0 items-center rounded border font-mono text-[11px] transition',
                selected
                  ? 'border-white/30 bg-white/10 text-zinc-100'
                  : 'border-transparent text-zinc-400 hover:bg-white/5 hover:text-zinc-200',
              )}
            >
              <button
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => onSelect(terminal.session_id)}
                className="flex max-w-[12rem] items-center gap-1 px-1.5 py-0.5"
                title={`${name}${terminal.is_default ? ' (default)' : ''} · ${
                  terminal.state === 'lost' ? 'ended: its shell is gone' : terminal.state}`}
              >
                <span className={cn('truncate', terminal.state === 'lost' && 'line-through decoration-zinc-500')}>{name}</span>
                {terminal.state === 'lost' && (
                  <span className="text-[9px] uppercase tracking-wide text-orange-300">ended</span>
                )}
                {terminal.is_default && terminals.length > 1 && (
                  <span className="text-[9px] uppercase tracking-wide text-zinc-500">default</span>
                )}
              </button>
              {selected && (
                <button
                  type="button"
                  onClick={() => setConfirmClose(terminal)}
                  disabled={closing}
                  className="mr-0.5 flex h-4 w-4 items-center justify-center rounded text-zinc-500 transition hover:bg-white/10 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-50"
                  title={`Close ${name}`}
                  aria-label={`Close terminal ${name}`}
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </div>
          )
        })}
      </div>
      <button
        type="button"
        onClick={onOpen}
        disabled={opening}
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-white/10 hover:text-zinc-100 disabled:cursor-not-allowed disabled:opacity-50"
        title="Open another terminal"
        aria-label="Open another terminal"
      >
        <Plus className="h-3.5 w-3.5" />
      </button>

      {confirmClose && (
        <>
          <div className="fixed inset-0 z-50 bg-black/40" onClick={() => setConfirmClose(null)} />
          <div className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center">
            <div
              role="dialog"
              aria-modal="true"
              aria-label="Close terminal"
              className="pointer-events-auto w-full max-w-sm rounded-xl border-4 border-black bg-background p-4 text-foreground shadow-[6px_6px_0px_0px_rgba(0,0,0,1)]"
              onClick={(event) => event.stopPropagation()}
            >
              <h3 className="font-mono text-sm font-bold uppercase">Close terminal?</h3>
              <p className="mt-2 text-sm text-muted-foreground">
                This ends the shell in{' '}
                <span className="font-mono text-foreground">{terminalDisplayName(confirmClose)}</span> and stops
                anything running in it.
                {terminals.length === 1 ? ' A new terminal starts the next time one is needed.' : ''}
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmClose(null)}
                  className="rounded-md border-2 border-black px-3 py-1.5 font-mono text-[11px] font-bold uppercase shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] transition-transform hover:-translate-y-0.5"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const target = confirmClose
                    void onClose(target.session_id).finally(() => {
                      setConfirmClose((current) => (current === target ? null : current))
                    })
                  }}
                  disabled={closing}
                  className="rounded-md border-2 border-black bg-destructive px-3 py-1.5 font-mono text-[11px] font-bold uppercase text-destructive-foreground shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] transition-transform hover:-translate-y-0.5 disabled:opacity-50"
                >
                  {closing ? 'Closing...' : 'Close terminal'}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
