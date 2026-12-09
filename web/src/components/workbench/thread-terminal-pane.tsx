import { useMemo, useState, type ReactNode, type RefObject } from 'react'
import { MoreVertical, Square, X } from 'lucide-react'
import { ThreadTerminalTabs } from '@/components/workbench/thread-terminal-tabs'
import type { ThreadTerminal } from '@/features/threads/thread-terminals'
import type { WorkbenchStatus } from '@/components/workbench/workspace-top-bar'
import { TERMINAL_RENDERER_STORAGE_KEY } from '@/features/threads/terminal-renderer'

type ThreadTerminalPaneProps = {
  error: string | null
  status: WorkbenchStatus
  terminalCommand:
    | { status: 'running'; commandId: string | null }
    | { status: 'finished'; commandId: string | null; exitCode: number | null }
    | null
  terminalConnection: 'connected' | 'reconnecting' | 'offline' | 'disconnected'
  terminalHasOutput: boolean
  terminalInputQueued: boolean
  terminalOutputTruncated: boolean
  terminalPaneRef: RefObject<HTMLDivElement | null>
  terminalFacts: {
    mode: 'shell' | 'tui' | 'repl' | 'unknown'
    integration: 'osc133' | 'sentinel' | 'none'
  } | null
  terminalScrolledToTop: boolean
  /** `lost`: the terminal is open but its shell is gone; the pane offers a restart. */
  terminalState: string
  /** With `terminalState: 'lost'`: `machine_restarted` or `holder_gone`. */
  terminalLostReason?: string | null
  /** Starts a new shell for the selected lost terminal, in place. */
  onRestartTerminal?: () => Promise<{ ok: boolean; error?: string }>
  restartingTerminal?: boolean
  /**
   * Fact-gated interrupt affordance (`showTerminalInterrupt`): true while an
   * interrupt is meaningful — open command, busy REPL, `unknown` mode, or a
   * password prompt — and false at an idle prompt or in the alt screen.
   */
  showInterrupt: boolean
  /** Active renderer: `bytes` = xterm over the raw stream, `grid` = grid sync. */
  terminalRenderer?: 'bytes' | 'grid'
  /** Rendered instead of the xterm container when `terminalRenderer` is `grid`. */
  gridPane?: ReactNode
  viewMode: 'terminal' | 'web'
  webViewPane?: ReactNode
  showDisconnectOverlay: boolean
  onCancelAgentTurn: () => void
  onFocusTerminal: () => void
  onInterruptTerminal: () => void
  /**
   * The thread's live terminals and the one this pane renders. Everything
   * else on this pane (state, chips, overlays, body) describes the selected
   * terminal; the strip switches, opens and closes them.
   */
  terminals?: ThreadTerminal[]
  selectedSessionId?: string | null
  onSelectTerminal?: (sessionId: string) => void
  onOpenTerminal?: () => void
  onCloseTerminal?: (sessionId: string) => Promise<unknown>
  openingTerminal?: boolean
  closingSessionId?: string | null
  /** Outcome of an open/close that needs saying, e.g. the per-thread limit. */
  terminalNotice?: string | null
  onDismissTerminalNotice?: () => void
  /** Starts the add-machine flow for this Bud; offered when it has no machine. */
  onAddMachine?: () => void
}

export function ThreadTerminalPane({
  error,
  status,
  terminalCommand,
  terminalConnection,
  terminalHasOutput,
  terminalInputQueued,
  terminalOutputTruncated,
  terminalPaneRef,
  terminalFacts,
  terminalScrolledToTop,
  terminalState,
  terminalLostReason = null,
  onRestartTerminal,
  restartingTerminal = false,
  showInterrupt,
  terminalRenderer = 'bytes',
  gridPane = null,
  viewMode,
  webViewPane = null,
  showDisconnectOverlay,
  onCancelAgentTurn,
  onFocusTerminal,
  onInterruptTerminal,
  terminals,
  selectedSessionId = null,
  onSelectTerminal,
  onOpenTerminal,
  onCloseTerminal,
  openingTerminal = false,
  closingSessionId = null,
  terminalNotice = null,
  onDismissTerminalNotice,
  onAddMachine,
}: ThreadTerminalPaneProps) {
  const [terminalMenuOpen, setTerminalMenuOpen] = useState(false)
  // The selected terminal has no shell. Nothing of the old one is shown: the
  // only history available without a shell is a raw byte tail, which draws
  // badly after a full-screen program.
  const terminalLost = terminalState === 'lost'
  const [restartFailure, setRestartFailure] = useState<{ sessionId: string | null; message: string } | null>(null)
  const restartError = restartFailure && restartFailure.sessionId === selectedSessionId && terminalLost
    ? restartFailure.message : null
  const restartTerminal = async () => {
    if (!onRestartTerminal) return
    setRestartFailure(null)
    const result = await onRestartTerminal()
    if (!result.ok) {
      setRestartFailure({
        sessionId: selectedSessionId,
        message: result.error === 'machine_offline'
          ? 'The machine is offline. Try again when it is back.'
          : 'The terminal could not be restarted. Try again.',
      })
    }
  }

  const terminalOverlayMessage = useMemo(() => {
    if (terminalHasOutput || terminalState === 'lost') {
      return null
    }
    if (terminalState === 'creating') {
      return 'Creating terminal…'
    }
    if (terminalState === 'ready' || terminalState === 'active') {
      return 'Terminal ready — start typing.'
    }
    return 'Terminal awaiting activity…'
  }, [terminalHasOutput, terminalState])

  const terminalConnectionLabel = useMemo(() => {
    if (terminalConnection === 'reconnecting') {
      return 'Reconnecting…'
    }
    if (terminalConnection === 'disconnected') {
      return 'Disconnected'
    }
    return null
  }, [terminalConnection])

  return (
    <div className="relative flex flex-1 flex-col overflow-hidden bg-black">
      {webViewPane && (
        <div
          aria-hidden={viewMode !== 'web'}
          className={`absolute inset-0 flex flex-col bg-background transition-opacity duration-150 ${
            viewMode === 'web'
              ? 'visible z-10 opacity-100'
              : 'pointer-events-none invisible z-0 opacity-0'
          }`}
        >
          {webViewPane}
        </div>
      )}
      {viewMode === 'terminal' && (
        // In-flow header: the terminal starts below it (an overlay hid the
        // top line whenever there were only a few rows of output). Solid
        // fixed dark colors — the terminal ground is black in both themes.
        <div className="flex h-8 items-center justify-between gap-3 border-b border-white/10 bg-zinc-900 px-3 text-xs">
          <div className="flex min-w-0 items-center gap-3">
            {terminals && onSelectTerminal && onOpenTerminal && onCloseTerminal && (
              <ThreadTerminalTabs
                terminals={terminals}
                selectedSessionId={selectedSessionId}
                onSelect={onSelectTerminal}
                onOpen={onOpenTerminal}
                onClose={onCloseTerminal}
                opening={openingTerminal}
                closingSessionId={closingSessionId}
              />
            )}
            <div className="flex shrink-0 items-center gap-2">
              <span
                className={`h-2 w-2 rounded-full ${
                  terminalConnection === 'connected'
                    ? 'bg-green-500'
                    : terminalConnection === 'reconnecting'
                      ? 'animate-pulse bg-yellow-500'
                      : 'bg-red-500'
                }`}
                title={[
                  terminalState,
                  ...(terminalFacts
                    ? [
                        terminalFacts.mode,
                        terminalFacts.integration === 'osc133'
                          ? 'shell integration active (exact command results)'
                          : terminalFacts.integration === 'sentinel'
                            ? 'sentinel integration (wrapped commands)'
                            : 'no shell integration',
                      ]
                    : []),
                ].join(' · ')}
              />
              {/* Text only when the terminal isn't simply working: healthy
                  states (ready/active/idle) are the lone green dot, with the
                  state in the dot's tooltip. */}
              {(terminalConnectionLabel !== null ||
                !['ready', 'active', 'idle'].includes(terminalState)) && (
                <span className="font-mono font-semibold uppercase tracking-wide">
                  {terminalConnectionLabel ?? terminalState}
                </span>
              )}
              {terminalInputQueued && (
                <span
                  className="rounded border border-yellow-600/50 bg-yellow-900/40 px-1.5 py-0.5 font-mono text-[10px] uppercase tracking-wide text-yellow-400"
                  title="Typed input is queued and will be sent when the terminal reconnects"
                >
                  input queued
                </span>
              )}
            </div>
            {/* Command chip only when it says something: running, or a
                failure. Success is the default — no standing "exit 0". */}
            {terminalCommand && terminalConnection === 'connected' && (
              terminalCommand.status === 'running' ? (
                <div className="flex items-center gap-2 border-l border-border/50 pl-3">
                  <span className="h-2 w-2 animate-pulse rounded-full bg-yellow-400" />
                  <span className="font-mono uppercase tracking-wide text-muted-foreground">
                    running
                  </span>
                </div>
              ) : terminalCommand.exitCode !== null && terminalCommand.exitCode !== 0 ? (
                <div className="flex items-center gap-2 border-l border-border/50 pl-3">
                  <span className="h-2 w-2 rounded-full bg-red-500" />
                  <span className="font-mono uppercase tracking-wide text-red-400">
                    exit {terminalCommand.exitCode}
                  </span>
                </div>
              ) : null
            )}
            {showInterrupt && (
              <button
                type="button"
                onClick={onInterruptTerminal}
                className="flex items-center gap-1.5 rounded border border-red-500/40 bg-red-500/10 px-2 py-0.5 font-mono text-[11px] uppercase tracking-wide text-red-400 transition hover:bg-red-500/25 hover:text-red-300"
                title="Send Ctrl+C to the terminal"
              >
                <Square className="h-2.5 w-2.5 fill-current" />
                <span>Interrupt</span>
              </button>
            )}
            {error && <span className="text-destructive">{error}</span>}
          </div>
          <div className="flex items-center gap-2">
            {(status === 'streaming' || status === 'dispatching') && (
              <button
                type="button"
                onClick={onCancelAgentTurn}
                className="relative flex h-8 w-8 items-center justify-center rounded-full bg-destructive text-destructive-foreground transition hover:bg-destructive/80"
                title="Stop agent"
              >
                <svg className="absolute h-8 w-8 animate-spin" viewBox="0 0 32 32" fill="none">
                  <circle
                    cx="16"
                    cy="16"
                    r="14"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeDasharray="60 28"
                    strokeLinecap="round"
                    className="opacity-50"
                  />
                </svg>
                <Square className="h-3 w-3 fill-current" />
              </button>
            )}
            <div className="relative">
              <button
                type="button"
                onClick={() => setTerminalMenuOpen((open) => !open)}
                className="flex h-8 w-8 items-center justify-center rounded text-muted-foreground transition hover:bg-muted/50 hover:text-foreground"
                title="Terminal options"
              >
                <MoreVertical className="h-4 w-4" />
              </button>
              {terminalMenuOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setTerminalMenuOpen(false)} />
                  <div className="absolute right-0 top-full z-20 mt-1 min-w-[160px] rounded-lg border border-border bg-popover py-1 shadow-lg">
                    <button
                      type="button"
                      onClick={() => {
                        onInterruptTerminal()
                        setTerminalMenuOpen(false)
                      }}
                      disabled={terminalConnection !== 'connected'}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-foreground transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span className="font-mono text-xs text-muted-foreground">Ctrl+C</span>
                      <span>Interrupt</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        try {
                          window.localStorage.setItem(
                            TERMINAL_RENDERER_STORAGE_KEY,
                            terminalRenderer === 'grid' ? 'bytes' : 'grid',
                          )
                        } catch {
                          // Storage unavailable — the toggle just won't stick.
                        }
                        // Renderer choice is resolved once per mount; a reload
                        // reconnects the terminal under the new renderer.
                        window.location.reload()
                      }}
                      className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-foreground transition hover:bg-muted"
                      title="Switch the live terminal renderer (reloads the page)"
                    >
                      <span className="font-mono text-xs text-muted-foreground">
                        {terminalRenderer === 'grid' ? 'grid' : 'bytes'}
                      </span>
                      <span>
                        {terminalRenderer === 'grid'
                          ? 'Use classic renderer'
                          : 'Use grid renderer (beta)'}
                      </span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
      {viewMode === 'terminal' && terminalNotice && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 border-b border-yellow-600/40 bg-yellow-900/40 px-3 py-1 text-xs text-yellow-300"
        >
          <span>{terminalNotice}</span>
          {onDismissTerminalNotice && (
            <button
              type="button"
              onClick={onDismissTerminalNotice}
              className="flex h-4 w-4 shrink-0 items-center justify-center rounded transition hover:bg-white/10"
              aria-label="Dismiss"
            >
              <X className="h-3 w-3" />
            </button>
          )}
        </div>
      )}
      <div className={`relative min-h-0 flex-1 overflow-hidden ${viewMode === 'web' ? 'invisible' : ''}`}>
        {terminalRenderer === 'grid' ? (
          <div
            className={`h-full w-full transition-opacity duration-300 ${terminalLost ? 'invisible' : showDisconnectOverlay ? 'opacity-40' : 'opacity-100'}`}
            style={{ pointerEvents: terminalConnection === 'connected' && viewMode === 'terminal' ? 'auto' : 'none' }}
          >
            {gridPane}
          </div>
        ) : (
          <div
            ref={terminalPaneRef}
            className={`flex h-full w-full flex-col justify-end overflow-hidden font-mono text-sm transition-opacity duration-300 [&>.xterm]:w-full [&>.xterm]:shrink-0 ${terminalLost ? 'invisible' : showDisconnectOverlay ? 'opacity-40' : 'opacity-100'}`}
            style={{ pointerEvents: terminalConnection === 'connected' && viewMode === 'terminal' ? 'auto' : 'none' }}
            onClick={onFocusTerminal}
          />
        )}
        {terminalLost && viewMode === 'terminal' && (
          <div className="absolute inset-0 flex items-center justify-center p-4" data-terminal-lost>
            <div className="flex max-w-sm flex-col items-center gap-3 rounded-lg border-2 border-zinc-600 bg-zinc-900 px-5 py-4 text-center text-zinc-200">
              <span className="font-mono text-sm font-bold">
                {terminalLostReason === 'machine_restarted'
                  ? 'This terminal ended when the machine restarted'
                  : 'This terminal ended: its shell is gone'}
              </span>
              <span className="text-xs text-zinc-400">
                Programs that were running in it are gone. Restart it to get a new shell in the same directory, or close it.
              </span>
              {restartError && <span role="alert" className="text-xs text-orange-300">{restartError}</span>}
              <div className="flex gap-2">
                {onRestartTerminal && (
                  <button
                    type="button"
                    onClick={() => { void restartTerminal() }}
                    disabled={restartingTerminal}
                    className="rounded-md border-2 border-zinc-200 bg-zinc-100 px-3 py-1 font-mono text-[11px] font-bold uppercase text-black transition-colors hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {restartingTerminal ? 'Restarting…' : 'Restart'}
                  </button>
                )}
                {onCloseTerminal && selectedSessionId && (
                  <button
                    type="button"
                    onClick={() => { void onCloseTerminal(selectedSessionId) }}
                    disabled={restartingTerminal || closingSessionId !== null}
                    className="rounded-md border-2 border-zinc-500 px-3 py-1 font-mono text-[11px] font-bold uppercase text-zinc-200 transition-colors hover:bg-white/10 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    Close
                  </button>
                )}
              </div>
            </div>
          </div>
        )}
        {showDisconnectOverlay && !terminalLost && viewMode === 'terminal' && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {terminalState === 'no_machine' ? (
              <div className="pointer-events-auto flex max-w-xs flex-col items-center gap-2 rounded-lg border-2 border-orange-500/50 bg-orange-500/20 px-4 py-3 text-center text-orange-200">
                <span className="font-mono text-sm">No machine</span>
                <span className="text-xs">This Bud has no machine, so it has nowhere to open a terminal.</span>
                {onAddMachine && (
                  <button
                    type="button"
                    onClick={onAddMachine}
                    className="rounded-md border-2 border-orange-200/70 px-3 py-1 font-mono text-[11px] font-bold uppercase transition-colors hover:bg-orange-500/30"
                  >
                    Add a machine
                  </button>
                )}
              </div>
            ) : terminalState === 'machine_offline' ? (
              <div className="flex items-center gap-2 rounded-lg border-2 border-orange-500/50 bg-orange-500/20 px-4 py-2 text-orange-200">
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
                <span className="font-mono text-sm">Machine offline</span>
              </div>
            ) : (
              <div className="flex items-center gap-2 rounded-lg border-2 border-yellow-500/50 bg-yellow-500/20 px-4 py-2 text-yellow-200">
                <svg className="h-4 w-4 animate-spin" viewBox="0 0 24 24" fill="none">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                </svg>
                <span className="font-mono text-sm">Reconnecting to terminal…</span>
              </div>
            )}
          </div>
        )}
        {terminalOutputTruncated &&
          terminalScrolledToTop &&
          !showDisconnectOverlay &&
          viewMode === 'terminal' && (
            <div className="pointer-events-none absolute inset-x-0 top-0 flex justify-center p-2">
              <div className="flex items-center gap-2 rounded border border-yellow-600/50 bg-yellow-900/80 px-3 py-1 text-xs text-yellow-400 shadow-lg backdrop-blur-sm">
                <span>⚠️</span>
                <span>Earlier output truncated</span>
              </div>
            </div>
          )}
      </div>
      {terminalOverlayMessage && !showDisconnectOverlay && viewMode === 'terminal' && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-4 text-center text-xs text-muted-foreground">
          {terminalOverlayMessage}
        </div>
      )}
    </div>
  )
}
