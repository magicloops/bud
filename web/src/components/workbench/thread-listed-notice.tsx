type ThreadListedNoticeProps = {
  listed: boolean
  /** An agent started this thread (`created_by_thread_id` is set). */
  startedByThread: boolean
  pending: boolean
  error: string | null
  onSetListed: (listed: boolean) => void
}

/**
 * Above the transcript: an unlisted thread says so and offers "Add to list";
 * a listed thread an agent started offers "Remove from list". Any other
 * thread shows nothing.
 */
export function ThreadListedNotice({ listed, startedByThread, pending, error, onSetListed }: ThreadListedNoticeProps) {
  if (listed && !startedByThread) return null
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-4 py-2 text-xs text-muted-foreground" role="status">
      <span>{listed ? 'This thread is in your thread list.' : 'This thread is not in your thread list.'}</span>
      <button type="button" className="underline underline-offset-2 hover:text-foreground disabled:opacity-50"
        disabled={pending} onClick={() => onSetListed(!listed)}>
        {listed ? 'Remove from list' : 'Add to list'}
      </button>
      {error && <p role="alert" className="w-full text-destructive">{error}</p>}
    </div>
  )
}
