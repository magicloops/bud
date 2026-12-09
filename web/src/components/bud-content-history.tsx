import { useCallback, useEffect, useState } from 'react'
import { ConfirmDialog } from '@/components/ui/dialog'
import { ThreadLink } from '@/components/workbench/thread-link'
import {
  describeBudContentError,
  getBudContentCommit,
  getBudContentLog,
  isStaleContentError,
  restoreBudContent,
} from '@/lib/bud-content-api'
import { changeActorLabel, diffLines } from '@/lib/bud-content'
import { formatRelativeTimestamp } from '@/lib/relative-time'
import { cn } from '@/lib/utils'
import type { ApiBudContentCommit, ApiBudContentCommitDetail, ApiBudContentWrite } from '@/lib/api-types'

type BudContentHistoryProps = {
  budId: string
  budName: string
  /** The version that is current now; null when the Bud has no content. */
  currentCommit: string | null
  /** Change to read the list again, e.g. after a save. */
  refreshKey: number
  /** A change to show opened, from a link to it. */
  initialCommit?: string | null
  onOpenThread?: (budId: string, threadId: string) => void
  onRestored: (write: ApiBudContentWrite) => void
  /** A restore was refused because the content changed; the page should read it again. */
  onStale: () => void
}

const STATUS_LABEL = { added: 'Added', modified: 'Changed', deleted: 'Deleted' } as const

/** Every change to the Bud's instructions and skills, newest first: who or what made it, what it changed, and going back to it. */
export function BudContentHistory({
  budId, budName, currentCommit, refreshKey, initialCommit = null, onOpenThread, onRestored, onStale,
}: BudContentHistoryProps) {
  const [commits, setCommits] = useState<ApiBudContentCommit[] | null>(null)
  const [nextBefore, setNextBefore] = useState<string | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [open, setOpen] = useState<string | null>(initialCommit)
  const [details, setDetails] = useState<Record<string, ApiBudContentCommitDetail | 'failed'>>({})
  const [confirmRestore, setConfirmRestore] = useState<ApiBudContentCommit | null>(null)
  const [reloads, setReloads] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    getBudContentLog(budId, {}, { signal: controller.signal })
      .then((log) => {
        if (controller.signal.aborted) return
        setCommits(log.commits)
        setNextBefore(log.next_before)
        setLoadError(false)
      })
      .catch(() => { if (!controller.signal.aborted) setLoadError(true) })
    return () => controller.abort()
  }, [budId, refreshKey, reloads])

  useEffect(() => { setOpen(initialCommit) }, [initialCommit])

  // The diff of the opened change, read once.
  useEffect(() => {
    if (!open || details[open]) return
    let stale = false
    getBudContentCommit(budId, open)
      .then((detail) => { if (!stale) setDetails((current) => ({ ...current, [open]: detail })) })
      .catch(() => { if (!stale) setDetails((current) => ({ ...current, [open]: 'failed' })) })
    return () => { stale = true }
  }, [budId, open, details])

  const loadMore = useCallback(async () => {
    if (!nextBefore || loadingMore) return
    setLoadingMore(true)
    try {
      const log = await getBudContentLog(budId, { before: nextBefore })
      setCommits((current) => [...(current ?? []), ...log.commits])
      setNextBefore(log.next_before)
      setLoadError(false)
    } catch {
      setLoadError(true)
    } finally {
      setLoadingMore(false)
    }
  }, [budId, loadingMore, nextBefore])

  const entry = (commit: ApiBudContentCommit) => {
    const isOpen = open === commit.commit
    const detail = details[commit.commit]
    const isCurrent = commit.commit === currentCommit
    const actor = changeActorLabel(commit, budName)
    return (
      <li key={commit.commit} data-change={commit.commit} className="rounded-xl border-2 border-border bg-[var(--background)] p-4 text-sm">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="font-semibold">
              {commit.summary || 'Change'}
              {isCurrent && <span className="ml-2 font-mono text-xs font-normal uppercase text-muted-foreground">Current version</span>}
            </p>
            <p className="mt-1 text-muted-foreground">
              {actor}
              {commit.thread && (
                <>
                  {' in '}
                  <ThreadLink budId={budId} threadId={commit.thread.thread_id} onOpenThread={onOpenThread} className="underline underline-offset-2">
                    {commit.thread.title?.trim() || 'Untitled thread'}
                  </ThreadLink>
                </>
              )}
              {' · '}
              <time dateTime={commit.committed_at} title={new Date(commit.committed_at).toLocaleString()}>
                {formatRelativeTimestamp(commit.committed_at) || commit.committed_at}
              </time>
            </p>
            {commit.changed_paths.length > 0 && <p className="mt-1 break-all font-mono text-xs text-muted-foreground">{commit.changed_paths.join(', ')}</p>}
          </div>
          <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : commit.commit)}>
            {isOpen ? 'Hide changes' : 'Show changes'}
          </button>
        </div>
        {isOpen && (
          <div className="mt-3 space-y-3">
            {!detail && <p role="status">Loading changes…</p>}
            {detail === 'failed' && <p role="alert">Could not load this change.</p>}
            {detail && detail !== 'failed' && detail.files.map((file) => {
              const lines = diffLines(file.patch)
              return (
                <div key={file.path}>
                  <p className="font-mono text-xs"><span className="font-bold">{STATUS_LABEL[file.status]}</span> {file.path}</p>
                  {lines.length > 0 && (
                    <pre className="mt-1 max-h-96 overflow-auto rounded-md border border-border p-2 text-xs leading-relaxed">
                      {lines.map((line, index) => (
                        <span
                          key={index}
                          data-diff={line.kind}
                          className={cn('block whitespace-pre-wrap break-words',
                            line.kind === 'added' && 'bg-green-500/15',
                            line.kind === 'removed' && 'bg-red-500/15',
                            line.kind === 'hunk' && 'text-muted-foreground')}
                        >
                          {line.text || ' '}
                        </span>
                      ))}
                    </pre>
                  )}
                </div>
              )
            })}
            {!isCurrent && currentCommit && (
              <button type="button" onClick={() => setConfirmRestore(commit)}>Restore this version</button>
            )}
          </div>
        )}
      </li>
    )
  }

  // A change opened from a link may be older than the page of changes loaded so far.
  const linked = open && commits && !commits.some((commit) => commit.commit === open) ? details[open] : null

  return (
    <section aria-label="History" className="space-y-3">
      {loadError && (
        <p role="alert" className="text-sm">
          Could not load the history. <button type="button" onClick={() => setReloads((value) => value + 1)}>Try again</button>
        </p>
      )}
      {commits === null && !loadError && <p role="status" className="text-sm">Loading history…</p>}
      {commits?.length === 0 && <p className="text-sm text-muted-foreground">No changes yet. Each change to this Bud’s instructions and skills will be listed here.</p>}
      {linked && linked !== 'failed' && <ul className="space-y-3">{entry(linked)}</ul>}
      {commits && commits.length > 0 && <ul className="space-y-3">{commits.map(entry)}</ul>}
      {nextBefore && (
        <button type="button" onClick={() => void loadMore()} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Show earlier changes'}
        </button>
      )}

      {confirmRestore && currentCommit && (
        <ConfirmDialog
          title="Restore this version?"
          confirmLabel="Restore"
          busyLabel="Restoring…"
          onCancel={() => setConfirmRestore(null)}
          describeError={(error) => isStaleContentError(error)
            ? 'This Bud’s content changed just now, so nothing was restored. Close this and try again.'
            : describeBudContentError(error, 'Could not restore that version.').replace('Nothing would change.', 'That version is already the current one.')}
          onConfirm={async () => {
            try {
              const write = await restoreBudContent(budId, confirmRestore.commit, currentCommit)
              setConfirmRestore(null)
              onRestored(write)
            } catch (error) {
              if (isStaleContentError(error)) onStale()
              throw error
            }
          }}
        >
          <p>This Bud’s instructions and skills go back to how they were after “{confirmRestore.summary || 'this change'}”.</p>
          <p>Nothing is lost: later changes stay in the history, and the restore is listed as a change you can undo.</p>
        </ConfirmDialog>
      )}
    </section>
  )
}
