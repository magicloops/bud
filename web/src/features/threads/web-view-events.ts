import type { ApiMessage, ApiThreadWebView } from '../../lib/api-types'

type Attachment = Pick<ApiThreadWebView, 'thread_id' | 'machine_id' | 'proxied_site_id' | 'updated_at'> & { selected_path?: string | null }
export type ViewChange = { kind: 'open'; view: Attachment } | { kind: 'detach' }

// A list result can include the current attachment. Only a committed change
// should refresh the iframe, which otherwise loses its navigation and state.
function change(message: ApiMessage): ViewChange | null {
  const result = message.tool_payload
  if (message.role !== 'tool' || !result || result.error || result.ok === false) return null
  if (result.tool === 'web_view.close' && result.detached === true) return { kind: 'detach' }
  if (result.tool !== 'web_view.open' || result.action !== 'open') return null
  const view = result.web_view as Partial<Attachment> | undefined
  if (!view || !view.proxied_site_id || !view.machine_id || !view.thread_id || !view.updated_at ||
      (view.selected_path !== null && typeof view.selected_path !== 'string')) return null
  return { kind: 'open', view: view as Attachment }
}

export function matchesAttachment(event: ViewChange, current: Attachment | null) {
  if (event.kind === 'detach') return current === null
  const view = event.view
  return current !== null && view.thread_id === current.thread_id &&
    view.machine_id === current.machine_id && view.proxied_site_id === current.proxied_site_id &&
    (view.selected_path === undefined || view.selected_path === current.selected_path) && view.updated_at === current.updated_at
}

export class WebViewEvents {
  private readonly seen = new Set<string>()

  constructor(history: ApiMessage[]) {
    for (const message of history) this.accept(message)
  }

  acceptNotice(threadId: string, data: unknown): ViewChange | null {
    if (!data || typeof data !== 'object') return null
    const { request_id, thread_id, action, proxied_site_id, machine_id, updated_at } = data as Record<string, unknown>
    if (thread_id !== threadId || typeof request_id !== 'string' || !request_id) return null
    const key = 'cli:' + request_id
    if (this.seen.has(key)) return null
    if (action === 'detach') {
      this.seen.add(key)
      return { kind: 'detach' }
    }
    if (action !== 'open' || typeof proxied_site_id !== 'string' || typeof machine_id !== 'string' ||
        typeof updated_at !== 'string' || !proxied_site_id || !machine_id || !updated_at) return null
    this.seen.add(key)
    return { kind: 'open', view: { thread_id, machine_id, proxied_site_id, updated_at } }
  }

  accept(message: ApiMessage) {
    const event = change(message)
    if (!event || this.seen.has(message.message_id)) return null
    this.seen.add(message.message_id)
    return event
  }
}
