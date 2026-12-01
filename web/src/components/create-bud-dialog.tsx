import { useEffect, useState } from 'react'
import { AccentPicker } from '@/components/accent-picker'
import { Dialog } from '@/components/ui/dialog'
import { ACTION_BUTTON, FIELD_INPUT, FIELD_LABEL, PRIMARY_BUTTON } from '@/components/ui/dialog-styles'
import { createBud, describeApiError, listMachines } from '@/lib/buds-api'
import type { ApiBud, ApiMachineInventoryEntry } from '@/lib/api-types'

type CreateBudDialogProps = {
  onClose: () => void
  /** Fired with the new Bud; the caller navigates to it. */
  onCreated: (bud: ApiBud) => void
}

/** Create a Bud: an optional name and accent, and optionally one of the account's machines to start with. */
export function CreateBudDialog({ onClose, onCreated }: CreateBudDialogProps) {
  const [name, setName] = useState('')
  const [accent, setAccent] = useState<string | null>(null)
  const [machineId, setMachineId] = useState('')
  const [machines, setMachines] = useState<ApiMachineInventoryEntry[] | null>(null)
  const [machinesError, setMachinesError] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    listMachines({ signal: controller.signal })
      .then((rows) => { if (!controller.signal.aborted) setMachines(rows) })
      .catch(() => { if (!controller.signal.aborted) setMachinesError(true) })
    return () => controller.abort()
  }, [])

  const create = async () => {
    if (creating) return
    setCreating(true)
    setError(null)
    try {
      const trimmed = name.trim()
      const bud = await createBud({
        ...(trimmed ? { name: trimmed } : {}),
        ...(accent ? { accent_color: accent } : {}),
        ...(machineId ? { machine_id: machineId } : {}),
      })
      onCreated(bud)
    } catch (err) {
      setError(describeApiError(err, 'Could not create the Bud.'))
      setCreating(false)
    }
  }

  return (
    <Dialog title="New Bud" onClose={onClose}>
      <form
        className="space-y-5"
        onSubmit={(event) => {
          event.preventDefault()
          void create()
        }}
      >
        <div>
          <label htmlFor="new-bud-name" className={FIELD_LABEL}>Name</label>
          <input
            id="new-bud-name"
            type="text"
            value={name}
            maxLength={120}
            placeholder="Bud"
            autoFocus
            onChange={(event) => setName(event.target.value)}
            className={FIELD_INPUT}
          />
          <p className="mt-1 text-xs text-muted-foreground">Optional. Left empty, it is called "Bud".</p>
        </div>

        <div>
          <AccentPicker value={accent} onChange={setAccent} />
          {accent === null && <p className="mt-1 text-xs text-muted-foreground">Optional. Left unchosen, a colour is picked for you.</p>}
        </div>

        <div>
          <label htmlFor="new-bud-machine" className={FIELD_LABEL}>Machine</label>
          <select
            id="new-bud-machine"
            value={machineId}
            onChange={(event) => setMachineId(event.target.value)}
            disabled={machines === null}
            className={FIELD_INPUT}
          >
            <option value="">No machine</option>
            {machines?.map((machine) => (
              <option key={machine.machine_id} value={machine.machine_id}>{machine.name}</option>
            ))}
          </select>
          <p className="mt-1 text-xs text-muted-foreground">
            {machinesError
              ? 'Could not load your machines. You can add one to this Bud later.'
              : machines?.length === 0
                ? 'Your account has no machines yet. You can add one to this Bud later.'
                : 'The machine this Bud runs terminals on. You can add or change machines later.'}
          </p>
        </div>

        {error && <p role="alert" className="text-sm font-semibold text-destructive">{error}</p>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={ACTION_BUTTON}>Cancel</button>
          <button type="submit" disabled={creating} className={PRIMARY_BUTTON}>
            {creating ? 'Creating…' : 'Create Bud'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
