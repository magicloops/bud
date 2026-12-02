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
