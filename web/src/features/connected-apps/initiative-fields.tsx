import { useEffect, useState } from 'react'
import type { ApiAutomationNotification, ApiInitiativeSources } from '@/lib/api-types'
import { apiFetchJson } from '@/lib/transport'
import { googleAccountLabel, hasGoogleAccess, type GoogleInventory } from './google-services'

export const DEFAULT_INITIATIVE_GUIDANCE = 'Be helpful without being overbearing. Text me about concrete actions, time-sensitive changes, or useful follow-ups supported by my conversations. Skip routine FYIs, resolved issues, and repetitions of something we already discussed. Consider my replies and existing reminders before messaging. If nothing useful needs my attention, stay quiet.'

type PhoneInventory = { available: boolean; connection: null | {
  connection_id: string; thread_id: string; status: string; thread_deleted: boolean; phone_number: string
} }
type Props = {
  initiative?: ApiInitiativeSources
  notification?: ApiAutomationNotification
  onChange: (patch: { initiative?: ApiInitiativeSources; notification?: ApiAutomationNotification }) => void
}

/** Parent is keyed by the authenticated owner; only existing owner-scoped inventories are read. */
export function InitiativeFields({ initiative, notification, onChange }: Props) {
  const [inventory, setInventory] = useState<{ google: GoogleInventory; phone: PhoneInventory } | null>(null)
  const [error, setError] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const useGoogle = Boolean(initiative)
  useEffect(() => {
    const controller = new AbortController()
    setInventory(null); setError(false)
    Promise.all([
      useGoogle ? apiFetchJson<GoogleInventory>('/api/google/connection', { signal: controller.signal }) : Promise.resolve({ configured: false, connections: [] }),
      apiFetchJson<PhoneInventory>('/api/imessage/connection', { signal: controller.signal }),
    ]).then(([google, phone]) => { if (!controller.signal.aborted) setInventory({ google, phone }) })
      .catch(() => { if (!controller.signal.aborted) setError(true) })
    const reload = () => setRefresh(value => value + 1)
    window.addEventListener('focus', reload)
    window.addEventListener('pageshow', reload)
    return () => { controller.abort(); window.removeEventListener('focus', reload); window.removeEventListener('pageshow', reload) }
  }, [useGoogle, refresh])
  const connection = inventory?.phone.connection
  const available = Boolean(inventory?.phone.available && connection?.status === 'connected' && !connection.thread_deleted)
  const matches = available && notification?.connection_id === connection?.connection_id && notification?.thread_id === connection?.thread_id
  return <fieldset className="space-y-3 rounded border p-3" aria-label="Proactive message settings">
    <legend>Proactive messages</legend>
    {error ? <p role="alert">Could not load connected accounts. Refresh before choosing a destination.</p> : !inventory && <p>Loading connected accounts…</p>}
    <button type="button" className="rounded border px-3 py-1" onClick={() => setRefresh(value => value + 1)}>Refresh connections</button>
    <label className="flex items-start gap-2"><input type="checkbox" checked={Boolean(notification)} disabled={!available && !notification}
      onChange={event => onChange({ notification: event.target.checked && connection && available
        ? { channel: 'imessage', connection_id: connection.connection_id, thread_id: connection.thread_id } : undefined })} />
      Send useful messages to my verified iMessage conversation{available ? ` (${connection!.phone_number})` : ''}
    </label>
    {notification && !matches && inventory && <p role="alert">The saved destination is unavailable or has changed. Uncheck it and select your current verified conversation before activating.</p>}
    {inventory && !available && <p>Connect your phone in <a className="underline" href="/settings">Settings</a>. If its chat was deleted, text Bud once to start a new chat.</p>}
    {initiative && <>
      <p className="text-sm">Choose which updates Bud may check. Existing mail and calendar history are not sent as a backlog.</p>
      {inventory?.google.connections.flatMap(account => (['gmail', 'calendar'] as const).map(service => {
        const selected = initiative.google.some(source => source.connection_id === account.connection_id && source.service === service)
        const allowed = hasGoogleAccess(account, service, 'read_only')
        if (!allowed && !selected) return null
        return <label key={`${account.connection_id}:${service}`} className="flex items-start gap-2"><input type="checkbox" checked={selected} disabled={!allowed && !selected}
          onChange={event => onChange({ initiative: { ...initiative, google: event.target.checked
            ? [...initiative.google, { connection_id: account.connection_id, service, ...(service === 'calendar' ? { calendar_ids: ['primary'] } : {}) }]
            : initiative.google.filter(source => source.connection_id !== account.connection_id || source.service !== service) } })} />
          {service === 'gmail' ? 'Gmail' : 'Primary calendar'} · {googleAccountLabel(account)}{!allowed ? ' (access unavailable)' : ''}
        </label>
      }))}
      {inventory && initiative.google.filter(source => !inventory.google.connections.some(account => account.connection_id === source.connection_id)).map(source =>
        <label key={`${source.connection_id}:${source.service}`} className="flex gap-2"><input type="checkbox" checked onChange={() => onChange({ initiative: { ...initiative,
          google: initiative.google.filter(item => item !== source) } })} />Unavailable {source.service} account — remove before activating</label>)}
      <label className="flex items-start gap-2"><input type="checkbox" checked={initiative.conversation_history}
        onChange={event => onChange({ initiative: { ...initiative, conversation_history: event.target.checked } })} />
        Use my visible Bud chats across my account for context and useful follow-ups
      </label>
      <p className="text-sm">Bud decides whether a message adds value based on urgency, what you have already discussed, and your instructions. You can change the instructions or pause this automation at any time.</p>
    </>}
  </fieldset>
}
