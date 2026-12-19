import { useEffect, useRef, useState } from 'react'
import { apiFetchJson } from '@/lib/transport'
import { Button } from '@/components/ui/button'
import type { GoogleService } from './google-services'

type Review = { id: string; revision: string; email: string; machine_id: string; bud_id: string
  invocation_id: string; expires_at: string; command: unknown; step: string
  prompt?: { title: string; message: string; options: { value: string; label: string }[] } }
type Inventory = {
  reviews: Review[]
  connections: { id: string; email: string; epoch: string }[]
  choices: { id: string; bud_id: string; bud_name: string; name: string; is_default: boolean }[]
  selected: { id: string; service: GoogleService; bud_id: string; write: boolean; grants: string[] }[]
}

export function ReviewCard({ review, disabled, decide }: {
  review: Review; disabled: boolean; decide: (value: string) => void
}) {
  const { prompt } = review
  return <article className="space-y-2 rounded-lg border p-4">
    <h4 className="font-semibold">{prompt ? 'Google confirmation' : 'Review this Bud request'}</h4>
    <p>{review.email} · Bud {review.bud_id} · machine {review.machine_id}</p>
    <p>Turn {review.invocation_id} · expires {new Date(review.expires_at).toLocaleTimeString()}</p>
    <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words" dir="ltr">{JSON.stringify(review.command, null, 2)}</pre>
    {prompt ? <>
      <p className="whitespace-pre-wrap break-words">{prompt.message}</p>
      <strong>{prompt.title}</strong>
      <p>Always allow choices can affect future Google requests. Bud still requires a review for each new task.</p>
    </> : <p>Allow this command and its continuation pages for this turn only. Programs on this machine can retain the results.</p>}
    <div className="flex flex-wrap gap-2">
      {(prompt?.options ?? [{ value: 'deny', label: 'Decline' }, { value: 'allow', label: 'Allow this request' }]).map(option =>
        <Button key={option.value} disabled={disabled} onClick={() => decide(option.value)}>
          {option.label}{prompt && ' (' + option.value + ')'}
        </Button>)}
    </div>
  </article>
}

const path = '/api/google/agent'
export function AgentReviews() {
  const [data, setData] = useState<Inventory>()
  const [revision, reload] = useState(0)
  const [error, setError] = useState(false)
  const [busy, setBusy] = useState(false)
  const [service, selectService] = useState<GoogleService>('calendar')
  const [write, setWrite] = useState(false)
  const request = useRef<AbortController | null>(null)
  useEffect(() => {
    const abort = new AbortController()
    request.current = abort
    apiFetchJson<Inventory>(path, { signal: abort.signal }).then(value => {
      if (!abort.signal.aborted) setData(value)
    }).catch(() => { if (!abort.signal.aborted) setError(true) })
    return () => abort.abort()
  }, [revision])
  async function act(body: Record<string, unknown>) {
    const signal = request.current?.signal
    if (!signal || signal.aborted || busy) return
    setBusy(true)
    setError(false)
    try {
      const result = await apiFetchJson<{ authorization_url?: string }>(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
      })
      if (signal.aborted) return
      if (result.authorization_url) {
        const url = new URL(result.authorization_url)
        if (url.origin !== 'https://accounts.google.com') throw new Error()
        window.location.assign(url.href)
      }
    } catch { if (!signal.aborted) setError(true) }
    finally { if (!signal.aborted) { setBusy(false); setData(undefined); reload(n => n + 1) } }
  }
  return <section aria-label="Google agent permissions" className="mt-4 space-y-3 text-sm">
    <h3 className="font-semibold">Google agent permissions · test accounts</h3>
    <p>After connecting, review each Bud and machine. Send a fresh message to start work. Refresh to check for new reviews.</p>
    <Button disabled={busy} onClick={() => { setData(undefined); setError(false); reload(n => n + 1) }}>Refresh reviews</Button>
    {error && <p role="alert">Could not confirm access. Check the account and refresh.</p>}
    {data?.reviews.map(r => <ReviewCard key={r.revision} review={r} disabled={busy}
      decide={choice => act({ action: 'decide', id: r.id, revision: r.revision, choice })} />)}
    <div className="flex flex-wrap gap-3">
      <select aria-label="Google service" value={service} onChange={e => { selectService(e.target.value as GoogleService); setWrite(false) }}>
        <option value="calendar">Calendar</option><option value="gmail">Gmail</option><option value="drive">Drive</option>
      </select>
      {service === 'gmail' && <label><input type="checkbox" checked={write} onChange={e => setWrite(e.target.checked)} /> Allow draft and star requests</label>}
      <Button disabled={busy} onClick={() => act({ action: 'connect', service, write })}>Add account</Button>
    </div>
    {data?.connections.map(account => <div key={account.id} className="space-y-2 rounded-lg border p-3">
      <strong>{account.email}</strong>
      <Button disabled={busy} onClick={() => act({ action: 'connect', id: account.id, service, write })}>Reconnect and reset Bud permissions</Button>
      <Button disabled={busy} onClick={() => act({ action: 'disconnect', id: account.id })}>Disconnect agent account</Button>
      {[...new Set(data.choices.map(c => c.bud_id))].map(bud => {
        const machines = data.choices.filter(c => c.bud_id === bud)
        const old = data.selected.find(s => s.bud_id === bud && s.id === account.id && s.service === service)
        return <form key={bud + service} className="flex flex-wrap gap-2" onSubmit={event => {
          event.preventDefault()
          void act({ action: 'grant', id: account.id, epoch: account.epoch, bud_id: bud, service, write,
            grants: new FormData(event.currentTarget).getAll('machine') })
        }}>
          <span>{machines[0].bud_name} · {service} · {old ? old.write ? 'read and write' : 'read' : 'off'}</span>
          {machines.map(c => <label key={c.id}><input type="checkbox" name="machine" value={c.id}
            defaultChecked={old ? old.grants.includes(c.id) : machines.length === 1 || c.is_default} /> {c.name}</label>)}
          <Button disabled={busy} type="submit">Save {write ? 'read and write' : 'read'} access</Button>
          {old && <Button disabled={busy} type="button" onClick={() => act({ action: 'grant', id: account.id,
            epoch: account.epoch, bud_id: bud, service, write: false, grants: [] })}>Revoke</Button>}
        </form>
      })}
    </div>)}
  </section>
}
