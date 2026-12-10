import type { ApiAutomationNotification, ApiInitiativeSources } from '@/lib/api-types'

export function InitiativeScopeSummary({ initiative, notification }: { initiative?: ApiInitiativeSources; notification?: ApiAutomationNotification }) {
  return <>
    {initiative && <div className="space-y-1"><p>Google sources: {initiative.google.length ? initiative.google.map(source => `${source.service === 'gmail' ? 'Gmail' : `Calendar (${source.calendar_ids?.join(', ') ?? 'primary'})`} · ${source.connection_id}`).join('; ') : 'None'}</p>
      <p>Bud conversation history across your visible chats: {initiative.conversation_history ? 'Allowed' : 'Off'}. Deleted and internal chats are excluded.</p>
      <p>Only useful, actionable or time-sensitive opportunities are texted. Routine or repeated updates stay quiet.</p></div>}
    {notification && <><p>Delivery: your verified iMessage conversation. Pausing stops unsent proactive messages; ordinary two-way chat stays connected.</p>
      <p>Bud remembers explicit notification feedback while learning is enabled. You can edit or forget learned preferences, or turn learning off, in Settings. Your instructions and selected permissions stay in control.</p></>}
  </>
}
