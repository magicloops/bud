import { useEffect, useState } from 'react'
import { apiFetchJson } from '@/lib/transport'
import { budDecision, defaultSelection, type BudAccess, type BudAccessDocument } from '@/lib/data-sources'

export function MachineChoices({ item, grant, ids, onChange }: {
  item: BudAccess; grant: BudAccessDocument['grant']; ids: string[]; onChange: (ids: string[]) => void
}) {
  const scope = item.source === 'contacts' ? grant.fields : item.source === 'health' ? grant.health_types : ['collected precision']
  return <div className="space-y-2 text-sm">
    <p className="font-medium">{item.name} · {item.source}</p>
    <p className="text-muted-foreground">{grant.history_days} days · {scope.join(', ').replaceAll('_', ' ') || 'No fields selected'}</p>
    {item.machines.length === 0 && <p>Connect a machine in Bud settings before allowing access.</p>}
    {item.machines.map(machine => <label className="flex items-center gap-2" key={machine.grant_id}>
      <input type="checkbox" checked={ids.includes(machine.grant_id)}
        onChange={e => onChange(e.target.checked ? [...ids, machine.grant_id] : ids.filter(id => id !== machine.grant_id))} />
      {machine.name}{machine.is_default && ' (default)'}
      {machine.shares > 0 && <strong>{machine.shares} active share {machine.shares === 1 ? 'link' : 'links'}</strong>}
    </label>)}
    {item.automations.length > 0 && <p>Automations using this source include {item.automations.join(', ')}.</p>}
    {item.pending > 0 && <p>{item.pending} pending {item.pending === 1 ? 'request' : 'requests'}.</p>}
  </div>
}

export function DataDisclosure() {
  return <p className="text-sm text-muted-foreground">Your Bud and its model provider can read this data during tasks.
    Programs on selected machines can keep copies in files and terminal history. A shared server can pass data to guests even without an app key.
    Removing access stops future reads. Copies remain.</p>
}

export function BudPermissions({ onSave }: { onSave: () => void }) {
  const [document, setDocument] = useState<BudAccessDocument>()
  const [draft, setDraft] = useState<Record<string, { ids: string[]; save: boolean }>>({})
  const [message, setMessage] = useState('')
  const [saving, setSaving] = useState(false)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    apiFetchJson<BudAccessDocument>('/api/data/bud-access', { signal: controller.signal })
      .then(value => { if (!controller.signal.aborted) { setDocument(value); setDraft({}); setMessage('') } })
      .catch(() => { if (!controller.signal.aborted) setMessage('Could not load Bud permissions.') })
    return () => controller.abort()
  }, [reload])
  const decisions = document?.items.filter(item => draft[item.review] !== undefined)
    .map(item => budDecision(item, draft[item.review].ids, draft[item.review].save)) ?? []
  const save = async () => {
    if (saving || !decisions.length) return
    setSaving(true)
    try {
      await apiFetchJson('/api/data/bud-access', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decisions }) })
      onSave()
    } catch { setMessage('Could not confirm access. Reload and review the current choices.') }
    finally { setSaving(false) }
  }
  return <section className="space-y-3 rounded border p-4" aria-label="Bud permissions">
    <h2 className="font-semibold">Buds and machines</h2>
    <DataDisclosure />
    <p className="text-sm">Allowing a Bud also enables the account permission for that source. This can restore access for previously approved Buds. Collection is controlled separately below.</p>
    {document?.items.some(item => item.legacy) && <p role="status">Review existing access. Buds need approval to resume reading contacts and location. Unreviewed Health permissions still allow service access. Unreviewed permissions never include machines.</p>}
    {document?.items.map(item => {
      const value = draft[item.review]?.ids
      const ids = value ?? defaultSelection(item)
      const savePlaces = draft[item.review]?.save ?? Boolean(item.can_save_places)
      const update = (next: string[], save = savePlaces) =>
        setDraft(current => ({ ...current, [item.review]: { ids: next, save: next.length > 0 && save } }))
      return <details key={item.review} className="border-t pt-2" open={item.legacy || undefined}>
        <summary className="cursor-pointer text-sm">{item.name} · {item.source} · {value ? value.length ? 'Will allow' : 'Will remove' :
          item.legacy ? 'Review' : item.allowed ? item.enabled && item.account_allowed ? 'Allowed' : 'Paused' : 'Off'}</summary>
        <fieldset disabled={saving} className="mt-2 space-y-2">
          <MachineChoices item={item} grant={document.grant} ids={ids} onChange={update} />
          {item.source === 'location' && <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={savePlaces} disabled={!ids.length}
              onChange={e => update(ids, e.target.checked)} />
            Also allow this Bud to save places on the selected machines during a task. Automations cannot save places.
          </label>}
          <div className="flex gap-3 text-sm">
            <button type="button" className="settings-action" disabled={!ids.length} onClick={() => update(ids)}>Allow selected</button>
            <button type="button" disabled={!item.legacy && !item.allowed && !value} onClick={() => update([])}>{item.legacy && !item.allowed ? 'Keep off' : 'Remove access'}</button>
          </div>
        </fieldset>
      </details>
    })}
    <button type="button" className="settings-action" disabled={saving || !decisions.length} onClick={() => void save()}>
      {saving ? 'Saving…' : 'Save choices'}{decisions.length > 0 && ' (' + decisions.length + ')'}
    </button>
    {message && <p role="alert">{message} <button className="underline" onClick={() => setReload(r => r + 1)}>Reload</button></p>}
  </section>
}
