/**
 * A message another thread's agent sent to this one (`role: "system"`,
 * `metadata.origin === "agent"`). The service writes the attribution from the
 * sending invocation; nothing here is read from the message text.
 */
export function agentMessageAttribution(message: {
  role: string; display_role?: string | null; metadata?: Record<string, unknown> | null
}): { name: string; budId: string | null; threadId: string | null } | null {
  const metadata = message.metadata
  if (message.role !== 'system' || metadata?.origin !== 'agent') return null
  const text = (key: string) => {
    const value = metadata[key]
    return typeof value === 'string' && value.trim() ? value.trim() : null
  }
  return {
    name: text('source_bud_name') ?? (message.display_role?.trim() || 'Another Bud'),
    budId: text('source_bud_id'),
    threadId: text('source_thread_id'),
  }
}

export type ThreadWaitDeliveryThread = {
  threadId: string; budId: string | null; title: string | null; status: string; reason: string | null
}

/**
 * The results of this thread's own `thread_wait`, delivered by the service
 * (`metadata.kind === "thread_wait_delivery"`): which threads, and how each
 * ended. Null for any other message.
 */
export function threadWaitDelivery(message: {
  role: string; metadata?: Record<string, unknown> | null
}): { until: 'all' | 'first'; threads: ThreadWaitDeliveryThread[] } | null {
  const metadata = message.metadata
  if (message.role !== 'system' || metadata?.origin !== 'agent' || metadata.kind !== 'thread_wait_delivery') return null
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null)
  const threads = (Array.isArray(metadata.threads) ? metadata.threads : []).flatMap((entry): ThreadWaitDeliveryThread[] => {
    if (!entry || typeof entry !== 'object') return []
    const row = entry as Record<string, unknown>
    const threadId = text(row.thread_id)
    return threadId ? [{ threadId, budId: text(row.bud_id), title: text(row.title), status: text(row.status) ?? 'finished', reason: text(row.reason) }] : []
  })
  return { until: metadata.until === 'first' ? 'first' : 'all', threads }
}

/** "2 threads finished", "1 of 3 threads finished". */
export function threadWaitDeliverySummary(delivery: { threads: ThreadWaitDeliveryThread[] }): string {
  const total = delivery.threads.length
  const done = delivery.threads.filter((thread) => thread.status !== 'running').length
  const noun = total === 1 ? 'thread' : 'threads'
  return done === total ? `${total} ${noun} finished` : `${done} of ${total} ${noun} finished`
}
