import { useRef, useState } from 'react'
import type { RefObject } from 'react'
import { ChevronRight, LoaderCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { TRANSCRIPT_ROW_TEXT_PADDING_PX, useComposerColumnAlignment } from '@/components/workbench/chat-pane-resize'
import { ThreadLink } from '@/components/workbench/thread-link'
import { isUnfinishedWaitTarget, unfinishedWaitTargetCount, threadWaitHeading, threadWaitTargetLabel } from '@/features/threads/thread-waits'
import type { ApiThreadWait } from '@/lib/api-types'

type ThreadWaitsStripProps = {
  waits: ApiThreadWait[]
  /** The thread id being stopped, `'all'`, or null. */
  stopping: string | null
  error: string | null
  onStop: (threadId?: string) => void
  /** In-app navigation for a plain click on a thread. */
  onOpenThread?: (budId: string, threadId: string) => void
  /** The chat pane, to inset the strip to the transcript column as the composer does. */
  alignToPaneRef?: RefObject<HTMLDivElement | null>
}

const NULL_PANE_REF: RefObject<HTMLDivElement | null> = { current: null }
const MIN_SIDE_INSET_PX = 12

/**
 * The threads this thread is waiting on (`thread_wait`), above the composer:
 * one group per pending wait, each awaited thread with its state, and Stop on
 * the ones still working. Stop ends that thread's work outright; the results
 * still arrive here once the wait's condition is met. Renders an empty, hidden box when
 * nothing is pending. The composer stays usable.
 */
export function ThreadWaitsStrip({ waits, stopping, error, onStop, onOpenThread, alignToPaneRef }: ThreadWaitsStripProps) {
  const [open, setOpen] = useState(true)
  const wrapperRef = useRef<HTMLDivElement>(null)
  // The hook measures from mount on, so the wrapper is always mounted
  // (hidden while nothing is pending; it is measured once it shows).
  const alignment = useComposerColumnAlignment(alignToPaneRef ?? NULL_PANE_REF, wrapperRef)
  if (waits.length === 0) return <div ref={wrapperRef} hidden />
  const busy = stopping !== null
  // With several waits, the header counts every thread; each group says its own condition.
  const heading = waits.length === 1
    ? threadWaitHeading(waits[0]!)
    : threadWaitHeading({ until: 'all', threads: waits.flatMap((wait) => wait.threads) })
  // With one thread left to stop, its own Stop does the same: no "Stop all".
  const showStopAll = unfinishedWaitTargetCount(waits) > 1
  // An inset box over the transcript column: left edge on the column's rail,
  // right edge where the composer's controls end (or a small margin when a
  // viewer pane is open).
  const inset = alignment
    ? {
        paddingLeft: Math.max(MIN_SIDE_INSET_PX, alignment.paddingLeft),
        paddingRight: Math.max(MIN_SIDE_INSET_PX, alignment.controlsRight - TRANSCRIPT_ROW_TEXT_PADDING_PX),
      }
    : undefined
  return (
    <div ref={wrapperRef} className={cn('pb-2', !inset && 'px-4')} style={inset}>
    <section aria-label="Threads this thread is waiting for" className="rounded-md border bg-muted/30 font-mono text-xs text-muted-foreground">
      <div className="flex min-w-0 items-center gap-2 px-3 py-1.5">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="flex min-w-0 flex-1 items-center gap-2 text-left hover:text-foreground"
        >
          <ChevronRight aria-hidden className={cn('h-3 w-3 shrink-0', open && 'rotate-90')} />
          <LoaderCircle aria-hidden className="h-3 w-3 shrink-0 animate-spin" />
          <span className="min-w-0 truncate">{heading}</span>
        </button>
        {showStopAll && (
          <button
            type="button"
            disabled={busy}
            onClick={() => onStop()}
            className="shrink-0 rounded border border-black/20 px-2 py-0.5 hover:border-black/50 hover:text-foreground disabled:opacity-50"
          >
            {stopping === 'all' ? 'Stopping…' : 'Stop all'}
          </button>
        )}
      </div>
      {open && (
        <div className="max-h-48 overflow-y-auto pb-1.5">
          {waits.map((wait) => (
            <div key={wait.wait_id}>
              {waits.length > 1 && <p className="pl-8 pr-3 pt-1 text-[10px] uppercase tracking-wide">{threadWaitHeading(wait)}</p>}
              <ul>
                {wait.threads.map((thread) => {
                  const unfinished = isUnfinishedWaitTarget(thread.state)
                  return (
                    <li key={thread.thread_id} className="flex min-w-0 items-center gap-2 py-0.5 pl-8 pr-3">
                      <ThreadLink budId={thread.bud_id} threadId={thread.thread_id} onOpenThread={onOpenThread}
                        className="min-w-0 flex-1 truncate text-foreground underline-offset-2 hover:underline">
                        {thread.title?.trim() || 'Untitled thread'}
                      </ThreadLink>
                      <span data-state={thread.state}
                        className={cn('shrink-0', thread.state === 'failed' && 'text-destructive',
                          thread.state === 'waiting_for_you' && 'font-semibold text-foreground')}>
                        {threadWaitTargetLabel(thread.state)}
                      </span>
                      {unfinished && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => onStop(thread.thread_id)}
                          aria-label={`Stop ${thread.title?.trim() || 'thread'}`}
                          className="shrink-0 rounded border border-black/20 px-2 hover:border-black/50 hover:text-foreground disabled:opacity-50"
                        >
                          {stopping === thread.thread_id ? 'Stopping…' : 'Stop'}
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
      {error && <p role="alert" className="px-3 pb-1.5 text-destructive">{error}</p>}
    </section>
    </div>
  )
}
