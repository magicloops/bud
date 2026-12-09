import { compareThreads } from '@/lib/thread-order'
import { useMemo, useState, type MouseEvent } from 'react'
import { GitFork, Menu, Plus, Settings2, Trash2, Terminal } from 'lucide-react'
import { cn } from '@/lib/utils'
import { getMutedColor, resolveCssVar } from '@/lib/theme-colors'
import { Button } from '@/components/ui/button'
import type { MutationStatusTone } from '@/components/ui/mutation-status'
import { apiFetch, readResponseErrorMessage } from '@/lib/transport'
import type { ReasoningLevel } from '@/lib/models'
import { summarizeThreadTerminals } from '@/features/threads/thread-terminals'
import type { ApiThreadTerminal } from '@/lib/api-types'

export type ThreadSummary = {
  thread_id: string
  bud_id: string
  title: string | null
  created_at: string
  last_conversation_at?: string | null
  last_activity_at?: string | null
  last_message_preview?: string | null
  message_count?: number
  pinned?: boolean
  archived?: boolean
  /** Live terminals, oldest first (a thread can hold several). */
  terminals?: ApiThreadTerminal[]
  // Persisted model selection
  model?: string | null
  reasoning_effort?: ReasoningLevel | null
  effective_model?: string | null
  effective_reasoning_effort?: ReasoningLevel | null
  model_selection_source?: 'thread' | 'service_default' | null
}

type ThreadPanelProps = {
  onLoadMore?: () => void
  onShowLatest?: () => void
  loadError?: string | null
  loading?: boolean
  threads: ThreadSummary[]
  activeThreadId: string | null
  onSelectThread: (threadId: string | null) => void
  onThreadDeleted?: (threadId: string) => void
  /** Forks the thread; the caller opens the fork. */
  onForkThread?: (threadId: string) => void
  /** The thread whose fork is in flight; fork buttons are disabled meanwhile. */
  forkingThreadId?: string | null
  /** Opens the Bud settings modal (gear / bud name → General; terminal
   *  sessions are a tab inside it). */
  onOpenBudSettings?: (tab: 'general' | 'sessions') => void
  /** Renders the hamburger inside the panel header (closes the panel);
   *  while the panel is open the workspace top bar hides its own. */
  onToggleOpen?: () => void
  accentColor: string
  budLabel: string
  budId?: string
  onStatusChange?: (status: { tone: MutationStatusTone; message: string } | null) => void
}

function relativeTime(iso: string) {
  const created = new Date(iso)
  const seconds = Math.max(0, (Date.now() - created.getTime()) / 1000)
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`
  return created.toLocaleDateString()
}

function getSessionStateColor(state: string | null | undefined): string {
  switch (state) {
    case 'active':
      return 'bg-green-500'
    case 'ready':
    case 'idle':
      return 'bg-blue-400'
    case 'creating':
    case 'pending':
      return 'bg-yellow-500 animate-pulse'
    case 'closed':
      return 'bg-gray-400'
    default:
      return 'bg-gray-300'
  }
}

function getSessionStateLabel(state: string | null | undefined): string {
  switch (state) {
    case 'active':
      return 'Running'
    case 'ready':
    case 'idle':
      return 'Ready'
    case 'creating':
    case 'pending':
      return 'Starting'
    case 'closed':
      return 'Closed'
    default:
      return ''
  }
}

export function ThreadPanel({
  onLoadMore, onShowLatest, loadError, loading,
  threads,
  activeThreadId,
  onSelectThread,
  onThreadDeleted,
  onForkThread,
  forkingThreadId = null,
  onOpenBudSettings,
  onToggleOpen,
  accentColor,
  budLabel,
  budId,
  onStatusChange,
}: ThreadPanelProps) {
  const [deletingThreadId, setDeletingThreadId] = useState<string | null>(null)
  const [confirmDelete, setConfirmDelete] = useState<ThreadSummary | null>(null)

  const accentBorder = useMemo(() => {
    const resolved = resolveCssVar(accentColor ?? 'var(--accent)')
    return getMutedColor(resolved, 0.85)
  }, [accentColor])

  const orderedThreads = useMemo(
    () =>
      [...threads].sort(compareThreads),
    [threads]
  )

  const handleDeleteClick = (e: MouseEvent, thread: ThreadSummary) => {
    e.stopPropagation()
    if (!budId || deletingThreadId) return
    setConfirmDelete(thread)
  }

  const handleConfirmDelete = async () => {
    if (!confirmDelete || deletingThreadId) return
    const threadId = confirmDelete.thread_id

    setDeletingThreadId(threadId)
    try {
      const resp = await apiFetch(`/api/threads/${threadId}`, { method: 'DELETE' })
      if (resp.ok) {
        setConfirmDelete(null)
        onStatusChange?.({ tone: 'success', message: 'Thread deleted.' })
        onThreadDeleted?.(threadId)
      } else {
        onStatusChange?.({
          tone: 'error',
          message: await readResponseErrorMessage(resp, 'Failed to delete thread'),
        })
      }
    } catch (err) {
      onStatusChange?.({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Failed to delete thread',
      })
    } finally {
      setDeletingThreadId(null)
    }
  }

  return (
    <div className="flex w-72 min-w-60 flex-col border-r-2 border-black bg-secondary/40">
      <div className="flex h-12 items-center gap-2 border-b-2 border-black bg-secondary/40 px-4">
        {onToggleOpen && (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={onToggleOpen}
            className="h-8 w-8 shrink-0 rounded-lg border-2 border-black transition-all hover:-translate-y-0.5"
            style={{ boxShadow: '2px 2px 0px rgba(0,0,0,1)' }}
            aria-label="Close thread list"
          >
            <Menu className="h-4 w-4" />
          </Button>
        )}
        <button
          type="button"
          onClick={() => onOpenBudSettings?.('general')}
          className="line-clamp-1 min-w-0 flex-1 cursor-pointer text-center font-mono text-[15px] font-semibold uppercase tracking-wide transition-colors hover:text-muted-foreground"
          title="Bud settings"
        >
          {budLabel}
        </button>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="icon"
            onClick={() => onOpenBudSettings?.('general')}
            className="h-8 w-8 rounded-lg border-2 border-black text-foreground transition-all hover:-translate-y-0.5"
            style={{ boxShadow: '2px 2px 0px rgba(0,0,0,1)' }}
            title="Bud settings"
            aria-label="Bud settings"
          >
            <Settings2 className="h-4 w-4" />
          </Button>
        </div>
      </div>
      <div className="flex-1 space-y-2 overflow-y-auto p-3">
        {/* New chat lives in the list (card-shaped action, dashed until it
            is the active "thread" — the new-thread route has no id). */}
        <button
          type="button"
          onClick={() => onSelectThread(null)}
          className="flex w-full items-center gap-2 rounded-lg border-2 border-dashed border-[oklch(0.8_0.02_90)] px-3 py-2 text-left font-mono text-sm font-semibold text-muted-foreground transition-colors cursor-pointer hover:border-black hover:text-foreground dark:border-[oklch(0.4_0.02_270)] dark:hover:border-white/70"
          style={{
            backgroundColor: 'var(--card)',
            ...(activeThreadId === null
              ? {
                  borderColor: accentBorder,
                  borderStyle: 'solid',
                  color: 'var(--foreground)',
                  boxShadow: `2px 2px 0 ${accentBorder}`,
                }
              : {}),
          }}
        >
          <Plus className="h-4 w-4" />
          New chat
        </button>
        {loadError && <p role="alert">{loadError}</p>}
        {onShowLatest && <button type="button" onClick={onShowLatest} className="text-sm underline">Latest conversations</button>}
        {loading && orderedThreads.length === 0 && <p>Loading conversations…</p>}
        {orderedThreads.length === 0 && !loadError && !loading && (
          <p className="text-sm italic text-muted-foreground">No threads yet. Create one to start chatting.</p>
        )}
        {orderedThreads.map((thread) => {
          const isActive = thread.thread_id === activeThreadId
          const activityTs = thread.last_activity_at ?? thread.created_at
          // One indicator for all of the thread's terminals: running if any
          // is, else the default terminal's state; a count when several.
          const { count: terminalCount, state: sessionState } = summarizeThreadTerminals(thread.terminals)
          const hasSession = terminalCount > 0
          const stateLabel = getSessionStateLabel(sessionState)
          const terminalTitle = terminalCount > 1
            ? `${terminalCount} terminals${stateLabel ? `: ${stateLabel}` : ''}`
            : stateLabel ? `Session: ${stateLabel}` : 'Has terminal session'
          const isDeleting = deletingThreadId === thread.thread_id

          return (
            <div
              key={thread.thread_id}
              className={cn(
                // Warm gray border in the off-white theme's family (light) /
                // a lifted navy-gray (dark); hover firms it a step; active
                // cards get the accent.
                'group relative w-full rounded-lg border-2 border-[oklch(0.9_0.015_90)] px-3 py-2 text-left transition-colors cursor-pointer hover:border-[oklch(0.8_0.02_90)] dark:border-[oklch(0.3_0.02_270)] dark:hover:border-[oklch(0.4_0.02_270)]',
              )}
              style={{
                backgroundColor: 'var(--card)',
                ...(isActive
                  ? { borderColor: accentBorder, boxShadow: `2px 2px 0 ${accentBorder}` }
                  : {}),
              }}
              onClick={() => onSelectThread(thread.thread_id)}
            >
              {/* Fork button - shown on hover, beside delete */}
              {onForkThread && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation()
                    onForkThread(thread.thread_id)
                  }}
                  disabled={forkingThreadId !== null}
                  className={cn(
                    'absolute right-5 -top-2 z-10 h-6 w-6 rounded-full border-2 border-black bg-card text-foreground opacity-0 transition-opacity hover:bg-[var(--bud-accent-soft)] focus-visible:opacity-100 group-hover:opacity-100',
                    forkingThreadId === thread.thread_id && 'opacity-100',
                    forkingThreadId !== null && 'cursor-not-allowed',
                  )}
                  title={forkingThreadId === thread.thread_id ? 'Forking…' : 'Fork thread'}
                  aria-label={forkingThreadId === thread.thread_id ? 'Forking thread' : 'Fork thread'}
                >
                  <GitFork className="h-3 w-3 mx-auto" />
                </button>
              )}
              {/* Delete button - shown on hover */}
              <button
                type="button"
                onClick={(e) => handleDeleteClick(e, thread)}
                disabled={isDeleting}
                className={cn(
                  'absolute -right-2 -top-2 z-10 h-6 w-6 rounded-full border-2 border-black bg-destructive text-destructive-foreground opacity-0 transition-opacity hover:bg-destructive/80 group-hover:opacity-100',
                  isDeleting && 'opacity-50 cursor-not-allowed'
                )}
                title="Delete thread"
              >
                <Trash2 className="h-3 w-3 mx-auto" />
              </button>

              <div className="flex items-center justify-between gap-2">
                <p className="line-clamp-1 text-sm font-semibold">{thread.title ?? 'Untitled thread'}</p>
                <div className="flex items-center gap-1.5">
                  {hasSession && (
                    <span
                      className="flex items-center gap-1 rounded-full border border-black/20 bg-muted/50 px-1.5 py-px text-[9px] font-mono"
                      title={terminalTitle}
                      aria-label={terminalTitle}
                    >
                      <Terminal className="h-2.5 w-2.5" />
                      {terminalCount > 1 && <span>{terminalCount}</span>}
                      <span className={cn('h-1.5 w-1.5 rounded-full', getSessionStateColor(sessionState))} />
                    </span>
                  )}
                  {thread.message_count != null && (
                    <span className="rounded-full border border-black px-2 py-px text-[10px] font-mono">
                      {thread.message_count}
                    </span>
                  )}
                </div>
              </div>
              <p className="line-clamp-2 text-xs text-muted-foreground">
                {thread.last_message_preview ?? '—'}
              </p>
              <p className="text-[11px] uppercase tracking-wide text-muted-foreground">
                {relativeTime(activityTs)}
              </p>
            </div>
          )
        })}
        {onLoadMore && <button type="button" onClick={onLoadMore} className="text-sm underline">Older conversations</button>}
      </div>

      {/* Delete Confirmation Dialog */}
      {confirmDelete && (
        <>
          <div
            className="fixed inset-0 z-50 bg-black/40"
            onClick={() => setConfirmDelete(null)}
          />
          <div className="fixed inset-0 z-50 flex items-center justify-center pointer-events-none">
            <div
              className="pointer-events-auto w-full max-w-sm rounded-xl border-4 border-black bg-background p-4 shadow-[6px_6px_0px_0px_rgba(0,0,0,1)]"
              onClick={e => e.stopPropagation()}
            >
              <h3 className="font-mono text-sm font-bold uppercase">Delete Thread?</h3>
              <p className="mt-2 text-sm text-muted-foreground">
                This will permanently delete the thread and all messages.
              </p>
              <p className="mt-2 text-sm font-medium line-clamp-2">
                "{confirmDelete.title ?? 'Untitled thread'}"
              </p>
              {(confirmDelete.terminals?.length ?? 0) > 0 && (
                <p className="mt-2 text-xs text-muted-foreground">
                  {confirmDelete.terminals!.length > 1
                    ? `Note: This thread's ${confirmDelete.terminals!.length} terminals will also be closed.`
                    : 'Note: The associated terminal session will also be closed.'}
                </p>
              )}
              <div className="mt-4 flex justify-end gap-2">
                <button
                  onClick={() => setConfirmDelete(null)}
                  className="rounded-md border-2 border-black px-3 py-1.5 font-mono text-[11px] font-bold uppercase shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] transition-transform hover:-translate-y-0.5"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmDelete}
                  disabled={deletingThreadId !== null}
                  className="rounded-md border-2 border-black bg-destructive px-3 py-1.5 font-mono text-[11px] font-bold uppercase text-destructive-foreground shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] transition-transform hover:-translate-y-0.5 disabled:opacity-50"
                >
                  {deletingThreadId ? 'Deleting...' : 'Delete'}
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  )
}
