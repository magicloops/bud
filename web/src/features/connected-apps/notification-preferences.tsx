import { useEffect, useRef, useState } from 'react'
import { apiFetchJson, isApiError } from '@/lib/transport'

type Entry = { id: string; text: string; quote: string; created_at: string; updated_at: string; edited: boolean;
  source: { thread_id: string; message_id: string; invocation_id: string; channel: 'imessage' | 'bud' } }
type Inventory = { version: number; learning_enabled: boolean; limit: number; entries: Entry[] }
type Change = { action: 'set_learning'; learning_enabled: boolean } | { action: 'edit'; entry_id: string; text: string }
  | { action: 'remove'; entry_id: string } | { action: 'reset' }
const endpoint = '/api/initiative/preferences'
const button = 'rounded border px-3 py-1 text-sm disabled:opacity-50'

/** Owner-keyed by Settings. Preferences guide messages; they never grant access. */
export function NotificationPreferences() {
  const [inventory, setInventory] = useState<Inventory | null>(null)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const alive = useRef(false)
  const inFlight = useRef(false)
  const reloadAfterWrite = useRef(false)
  const generation = useRef(0)
  const write = useRef<AbortController | null>(null)
  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; write.current?.abort() }
  }, [])
  useEffect(() => {
    const controller = new AbortController(), current = ++generation.current
    setInventory(null)
    apiFetchJson<Inventory>(endpoint, { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted && current === generation.current) setInventory(value) })
      .catch(() => { if (!controller.signal.aborted && current === generation.current) setNotice('Could not load notification preferences. Refresh to try again.') })
    const reload = () => {
      generation.current++
      setInventory(null)
      if (inFlight.current) reloadAfterWrite.current = true
      else setRefresh(value => value + 1)
    }
    window.addEventListener('focus', reload); window.addEventListener('pageshow', reload)
    return () => { controller.abort(); window.removeEventListener('focus', reload); window.removeEventListener('pageshow', reload) }
  }, [refresh])
  const change = async (value: Change) => {
    if (!inventory || inFlight.current) return
    const current = ++generation.current, controller = new AbortController()
    write.current = controller; inFlight.current = true; setBusy(true); setNotice('')
    try {
      const next = await apiFetchJson<Inventory>(endpoint, { method: 'PATCH', signal: controller.signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ expected_version: inventory.version, ...value }) })
      if (alive.current && current === generation.current) {
        setInventory(next); setNotice(value.action === 'reset' ? 'Learned preferences forgotten.' : 'Notification preferences updated.')
      }
    } catch (error) {
      if (alive.current && current === generation.current) {
        setInventory(null)
        setNotice(isApiError(error, 409) ? 'Preferences changed elsewhere. Refresh before editing again.'
          : 'Could not confirm this change. Refresh to check the saved preferences before trying again.')
      }
    } finally {
      inFlight.current = false
      if (alive.current) {
        setBusy(false)
        if (reloadAfterWrite.current) { reloadAfterWrite.current = false; setRefresh(value => value + 1) }
      }
    }
  }
  return <section className="rounded-xl border-2 border-border bg-card p-5 space-y-3" aria-label="Notification preferences">
    <h2 className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">What Bud has learned about notifications</h2>
    <p className="text-sm">When proactive messages are enabled, Bud can remember your explicit feedback about them. It does not learn from silence. Your automation instructions and account permissions always take priority.</p>
    {notice && <p role="status" className="text-sm">{notice}</p>}
    <button className={button} disabled={busy} onClick={() => { setNotice(''); setRefresh(value => value + 1) }}>Refresh preferences</button>
    {!inventory ? <p className="text-sm">{notice ? 'Preferences are unavailable until refreshed.' : 'Loading notification preferences…'}</p> : <>
      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={inventory.learning_enabled} disabled={busy}
        onChange={event => void change({ action: 'set_learning', learning_enabled: event.target.checked })} />Remember my explicit notification feedback</label>
      {!inventory.learning_enabled && <p className="text-sm">Learning is off. Saved preferences still apply until you forget them.</p>}
      {inventory.entries.length === 0 ? <p className="text-sm text-muted-foreground">No learned preferences yet.</p> : <>
        <ul className="space-y-3">{inventory.entries.map(entry => <Preference key={`${entry.id}:${entry.updated_at}`} entry={entry} busy={busy} change={value => void change(value)} />)}</ul>
        <button className={button} disabled={busy} onClick={() => void change({ action: 'reset' })}>Forget all learned preferences</button>
      </>}
    </>}
    <p className="text-sm text-muted-foreground">To stop proactive messages, pause the automation. Turning learning off does not pause messages.</p>
  </section>
}

function Preference({ entry, busy, change }: { entry: Entry; busy: boolean; change: (value: Change) => void }) {
  const [text, setText] = useState(entry.text)
  return <li className="rounded border p-3 space-y-2">
    <label className="block text-sm">Preference<textarea className="mt-1 block w-full rounded border bg-background p-2" rows={2}
      maxLength={300} value={text} disabled={busy} onChange={event => setText(event.target.value)} /></label>
    <details className="text-sm"><summary>Feedback this came from</summary><blockquote className="mt-2 whitespace-pre-wrap">{entry.quote}</blockquote></details>
    <div className="flex gap-2"><button className={button} disabled={busy || !text.trim() || text.trim() === entry.text}
      onClick={() => change({ action: 'edit', entry_id: entry.id, text: text.trim() })}>Save preference</button>
      <button className={button} disabled={busy} onClick={() => change({ action: 'remove', entry_id: entry.id })}>Forget preference</button></div>
  </li>
}
