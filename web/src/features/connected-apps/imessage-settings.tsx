import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Button } from '@/components/ui/button'
import { useAuthSession } from '@/contexts/auth-session-context'
import { apiFetch, apiFetchJson } from '@/lib/transport'

type Connection = {
  connection_id: string
  status: 'pending' | 'connected' | 'disconnected'
  phone_number: string | null
  thread_id: string
  thread_deleted: boolean
  bud_id: string
  verified_at: string | null
  expires_at: string | null
}
type Inventory = {
  configured: boolean
  available: boolean
  buds: { bud_id: string; label: string }[]
  connection: Connection | null
  deliveries?: { delivery_id: string; status: string; error_code: string | null; created_at: string }[]
}
type Challenge = {
  connection: Connection
  number: string
  code: string
  expires_at: string
  message: string
}

const deliveryLabels: Record<string, string> = {
  pending: 'Queued for sending.',
  sending: 'Sending; delivery not confirmed.',
  sent: 'Sent; delivery not confirmed.',
  delivered: 'Delivered.',
  read: 'Read.',
  failed: 'Failed to send.',
  unknown: 'Delivery unknown.',
  canceled: 'Canceled.',
}

export function IMessageSettings() {
  const { currentUser } = useAuthSession()
  return currentUser ? <Settings key={currentUser.user.id} /> : null
}

function Settings() {
  const phoneId = useId(), budId = useId()
  const [inventory, setInventory] = useState<Inventory | null>(null)
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const [phone, setPhone] = useState('')
  const [selectedBud, setSelectedBud] = useState('')
  const [busy, setBusy] = useState<'connect' | 'disconnect' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [expired, setExpired] = useState(false)
  const visit = useRef<AbortController | null>(null)
  const reading = useRef<AbortController | null>(null)
  const mutating = useRef(false)
  const generation = useRef(0)

  const refresh = useCallback(async () => {
    if (!visit.current || visit.current.signal.aborted || mutating.current) return
    reading.current?.abort()
    const controller = new AbortController(), current = ++generation.current
    reading.current = controller
    try {
      const value = await apiFetchJson<Inventory>('/api/imessage/connection', { signal: controller.signal })
      if (controller.signal.aborted || current !== generation.current) return
      setInventory(value)
      setError(null)
      setChallenge(previous => value.connection?.status === 'pending'
        && value.connection.connection_id === previous?.connection.connection_id
        && value.connection.expires_at === previous.expires_at ? previous : null)
    } catch {
      if (controller.signal.aborted || current !== generation.current) return
      setInventory(null)
      setChallenge(null)
      setError('Could not check your iMessage connection. Refresh before making changes.')
    }
  }, [])

  useEffect(() => {
    visit.current = new AbortController()
    void refresh()
    const focus = () => { void refresh() }
    const restore = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      visit.current?.abort()
      reading.current?.abort()
      visit.current = new AbortController()
      generation.current++
      mutating.current = false
      setBusy(null)
      setInventory(null)
      setChallenge(null)
      setPhone('')
      setSelectedBud('')
      setCopied(false)
      void refresh()
    }
    window.addEventListener('focus', focus)
    window.addEventListener('pageshow', restore)
    return () => {
      visit.current?.abort()
      reading.current?.abort()
      window.removeEventListener('focus', focus)
      window.removeEventListener('pageshow', restore)
    }
  }, [refresh])

  const connection = inventory?.connection
  const deliveries = inventory?.deliveries ?? []
  const latestDelivery = deliveries[0]
  const hasUnknownDelivery = deliveries.some(delivery => delivery.status === 'unknown')
  const hasFailedDelivery = deliveries.some(delivery => delivery.status === 'failed')
  const expiresAt = connection?.status === 'pending' ? connection.expires_at : null
  useEffect(() => {
    const remaining = expiresAt ? Date.parse(expiresAt) - Date.now() : 0
    setExpired(Boolean(expiresAt) && !(remaining > 0))
    if (!expiresAt || !(remaining > 0)) return
    const timer = setTimeout(() => { setExpired(true); setChallenge(null) }, remaining)
    return () => clearTimeout(timer)
  }, [expiresAt])
  useEffect(() => {
    if (busy || !inventory || connection?.status !== 'pending' || !expiresAt || expired) return
    const remaining = Date.parse(expiresAt) - Date.now()
    if (!(remaining > 0)) return
    const timer = setTimeout(() => { if (Date.parse(expiresAt) > Date.now()) void refresh() }, Math.min(3000, remaining))
    return () => clearTimeout(timer)
  }, [inventory, connection, busy, expiresAt, expired, refresh])

  async function mutate(kind: 'connect' | 'disconnect', action: (signal: AbortSignal) => Promise<void>) {
    const controller = visit.current
    if (!controller || controller.signal.aborted || mutating.current || !inventory) return
    mutating.current = true
    generation.current++
    reading.current?.abort()
    setBusy(kind)
    setError(null)
    try { await action(controller.signal) }
    catch {
      if (!controller.signal.aborted) {
        setInventory(null)
        setChallenge(null)
        setError('Could not confirm the change. Refresh your connection before trying again.')
      }
    } finally {
      if (!controller.signal.aborted) { mutating.current = false; setBusy(null) }
    }
  }

  const selected = inventory?.buds.length === 1 ? inventory.buds[0].bud_id : selectedBud
  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const number = phone.replace(/[\s().-]/g, '')
    if (!/^\+[1-9]\d{7,14}$/.test(number)) { setError('Enter your phone number with its country code, for example +14155550123.'); return }
    if (!inventory?.available || !inventory.configured || !inventory.buds.some(bud => bud.bud_id === selected)) return
    if (connection && connection.status !== 'disconnected') return
    void mutate('connect', async signal => {
      const result = await apiFetchJson<Challenge>('/api/imessage/connect', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
        body: JSON.stringify({ bud_id: selected, phone_number: number }),
      })
      if (signal.aborted) return
      setChallenge(result)
      setCopied(false)
      setInventory(current => current && { ...current, connection: result.connection })
    })
  }
  function disconnect() {
    void mutate('disconnect', async signal => {
      const response = await apiFetch('/api/imessage/connection', { method: 'DELETE', signal })
      if (!response.ok) throw new Error('Disconnect failed')
      if (signal.aborted) return
      setChallenge(null)
      setInventory(current => current && { ...current, connection: null })
      setPhone('')
    })
  }
  async function copyMessage() {
    if (!challenge || expired) return
    const controller = visit.current
    try {
      await navigator.clipboard.writeText(challenge.message)
      if (!controller?.signal.aborted) setCopied(true)
    } catch {
      if (!controller?.signal.aborted) setError('Could not copy. Select and copy the verification message below.')
    }
  }

  return <section aria-label="iMessage connection" className="rounded-xl border-2 border-border bg-card p-6 shadow-[2px_2px_0px_var(--border)]">
    <h2 className="font-mono text-xs uppercase tracking-[0.2em] text-muted-foreground">iMessage</h2>
    <p className="mt-3 text-sm text-muted-foreground">Optionally text Bud from your phone. Continue the same conversation here, even hours or days later.</p>
    {!inventory && !error && <p className="mt-4 text-sm" role="status">Checking connection…</p>}
    {inventory && (!inventory.configured || !inventory.available) && <p className="mt-4 text-sm">iMessage setup is not available yet.</p>}
    {connection?.status === 'connected' && <div className="mt-4 space-y-3">
      <p className="text-sm" role="status">Connected as {connection.phone_number}.</p>
      {connection.thread_deleted
        ? <p className="text-sm">Your next text starts a new chat.</p>
        : <a className="inline-block text-sm underline underline-offset-4" href={`/${encodeURIComponent(connection.bud_id)}/${encodeURIComponent(connection.thread_id)}`}>Open Text Bud conversation</a>}
      {latestDelivery && <div className="space-y-2 border-t border-border pt-3">
        <p className="text-xs text-muted-foreground" role="status">{`Latest message: ${deliveryLabels[latestDelivery.status] ?? 'Status unavailable.'}`}</p>
        {(hasUnknownDelivery || hasFailedDelivery) && <div className="space-y-1 text-sm" role="alert">
          {hasUnknownDelivery && <p>A recent message may have been sent, but delivery is unconfirmed. Check Messages before asking Bud to resend.</p>}
          {hasFailedDelivery && <p>A recent message failed to send.</p>}
        </div>}
        <Button type="button" variant="outline" disabled={busy !== null} onClick={() => void refresh()}>Refresh delivery status</Button>
      </div>}
      <p className="text-xs text-muted-foreground">Disconnecting stops new texts without deleting your conversation.</p>
      <Button type="button" variant="outline" disabled={busy !== null} onClick={disconnect}>{busy === 'disconnect' ? 'Disconnecting…' : 'Disconnect iMessage'}</Button>
    </div>}
    {connection?.status === 'pending' && <div className="mt-4 space-y-3">
      {expired ? <p className="text-sm" role="status">Verification expired. Cancel and start again for a new code.</p>
        : challenge ? <>
          <p className="text-sm">From {connection.phone_number}, send this exact message to {challenge.number}:</p>
          <code className="block select-all break-all rounded border border-border bg-background p-3 text-sm">{challenge.message}</code>
          <div className="flex flex-wrap items-center gap-3">
            <a className="text-sm underline underline-offset-4" href={`sms:${challenge.number}&body=${encodeURIComponent(challenge.message)}`}>Open Messages</a>
            <Button type="button" variant="outline" onClick={() => void copyMessage()}>{copied ? 'Copied' : 'Copy message'}</Button>
          </div>
          <p className="text-xs text-muted-foreground" role="status">Waiting for your text. This code expires at {new Date(challenge.expires_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.</p>
        </> : <p className="text-sm" role="status">Waiting for verification from {connection.phone_number}. If you no longer have the code, cancel and start again.</p>}
      <Button type="button" variant="outline" disabled={busy !== null} onClick={disconnect}>{busy === 'disconnect' ? 'Canceling…' : 'Cancel verification'}</Button>
    </div>}
    {inventory?.available && inventory.configured && (!connection || connection.status === 'disconnected') && (inventory.buds.length ? <form className="mt-4 space-y-3" onSubmit={connect}>
      <div><label htmlFor={budId} className="text-sm">Bud for this conversation</label>
        <select id={budId} value={selected} disabled={busy !== null} required onChange={event => setSelectedBud(event.target.value)} className="mt-1 block w-full rounded border border-border bg-background px-3 py-2 text-sm">
          <option value="" disabled>Choose a Bud</option>
          {inventory.buds.map(bud => <option key={bud.bud_id} value={bud.bud_id}>{bud.label}</option>)}
        </select></div>
      <div><label htmlFor={phoneId} className="text-sm">Your iMessage phone number</label>
        <input id={phoneId} type="tel" autoComplete="tel" placeholder="+14155550123" maxLength={32} required disabled={busy !== null} value={phone} onChange={event => setPhone(event.target.value)} className="mt-1 block w-full rounded border border-border bg-background px-3 py-2 text-sm" />
        <p className="mt-1 text-xs text-muted-foreground">Include your country code. You’ll verify it by texting Bud.</p></div>
      <Button type="submit" disabled={busy !== null || !selected || !phone.trim()}>{busy === 'connect' ? 'Starting…' : 'Connect iMessage'}</Button>
    </form> : <p className="mt-4 text-sm">Create a Bud first to start your iMessage conversation.</p>)}
    {error && <div role="alert" className="mt-4 text-sm"><p>{error}</p><Button type="button" className="mt-2" variant="outline" disabled={busy !== null} onClick={() => void refresh()}>Refresh connection</Button></div>}
  </section>
}
