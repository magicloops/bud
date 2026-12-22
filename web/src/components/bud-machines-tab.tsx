import { useEffect, useState } from 'react'
import { cn } from '@/lib/utils'
import { MutationStatus } from '@/components/ui/mutation-status'
import { ConfirmDialog } from '@/components/ui/dialog'
import { ACTION_BUTTON, FIELD_INPUT, PRIMARY_BUTTON } from '@/components/ui/dialog-styles'
import { useBudStatus } from '@/contexts/bud-status-context'
import { describeApiError, grantMachine, listBuds, listMachines, removeGrant } from '@/lib/buds-api'
import { machineStatus } from '@/lib/bud-machine'
import type { ApiBud, ApiBudMachine, ApiMachineInventoryEntry } from '@/lib/api-types'

type BudMachinesTabProps = {
  bud: ApiBud
  onBudUpdated?: (bud: ApiBud) => void
  /** Starts the add-machine flow with this Bud preselected. */
  onAddMachine?: () => void
}

type StatusState = { tone: 'success' | 'error'; message: string } | null

/** The machines a Bud can use: which is its default, adding one, removing one. */
export function BudMachinesTab({ bud, onBudUpdated, onAddMachine }: BudMachinesTabProps) {
  const { machineStatuses } = useBudStatus()
  const [inventory, setInventory] = useState<ApiMachineInventoryEntry[] | null>(null)
  const [picked, setPicked] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [status, setStatus] = useState<StatusState>(null)
  const [confirmRemove, setConfirmRemove] = useState<ApiBudMachine | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    listMachines({ signal: controller.signal })
      .then((rows) => { if (!controller.signal.aborted) setInventory(rows) })
      .catch(() => { if (!controller.signal.aborted) setInventory([]) })
    return () => controller.abort()
    // Reload when the Bud's machines change: a machine newly in the account can then be offered.
  }, [bud.bud_id, bud.machines.length])

  // Pick up commits and reconnects while this pane is visible.
  const [mirrors, setMirrors] = useState<Map<string, ApiBudMachine['mirror']>>(new Map())
  useEffect(() => {
    const controller = new AbortController()
    let fetching = false
    const refresh = async () => {
      if (fetching || document.hidden) return
      fetching = true
      try {
        const row = (await listBuds({ signal: controller.signal })).find(item => item.bud_id === bud.bud_id)
        if (!controller.signal.aborted) setMirrors(new Map(row?.machines.map(m => [m.machine_id, m.mirror])))
      } catch { /* Keep the last reported state on transient failures. */ }
      finally { fetching = false }
    }
    setMirrors(new Map())
    const timer = setInterval(refresh, 5000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [bud.bud_id, bud.machines])

  const available = (inventory ?? []).filter(
    (machine) => !bud.machines.some((granted) => granted.machine_id === machine.machine_id),
  )

  const run = async (key: string, action: () => Promise<ApiBud>, done: string, failed: string) => {
    if (busy) return
    setBusy(key)
    setStatus(null)
    try {
      onBudUpdated?.(await action())
      setStatus({ tone: 'success', message: done })
    } catch (err) {
      setStatus({ tone: 'error', message: describeApiError(err, failed) })
    } finally {
      setBusy(null)
    }
  }

  const add = () => {
    const machine = available.find((entry) => entry.machine_id === picked)
    if (!machine) return
    void run(`add:${machine.machine_id}`, () => grantMachine(bud.bud_id, machine.machine_id),
      `${machine.name} added to ${bud.name}.`, `Could not add ${machine.name}.`)
      .then(() => setPicked(''))
  }

  return (
    <div className="space-y-4">
      {status ? <MutationStatus tone={status.tone} message={status.message} onDismiss={() => setStatus(null)} /> : null}

      {bud.machines.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {bud.name} has no machine yet. Without one it can chat, but it cannot open terminals, files or web views.
        </p>
      ) : (
        <ul className="space-y-2">
          {bud.machines.map((machine) => {
            const mirror = mirrors.get(machine.machine_id) ?? machine.mirror
            const online = machineStatus(machine, machineStatuses) === 'online'
            return (
              <li
                key={machine.machine_id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-xl border-3 border-black bg-card px-3 py-2 shadow-[3px_3px_0px_0px_rgba(0,0,0,1)]"
              >
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-sm font-semibold">
                    <span className={cn('h-2 w-2 shrink-0 rounded-full', online ? 'bg-green-500' : 'bg-orange-500')} />
                    <span className="truncate">{machine.name}</span>
                    {machine.is_default && (
                      <span className="rounded border border-black/40 px-1 font-mono text-[10px] font-bold uppercase">Default</span>
                    )}
                  </p>
                  <p className="font-mono text-[11px] uppercase text-muted-foreground">
                    {online ? 'Online' : 'Offline'} · {[machine.os, machine.arch].filter(Boolean).join(' / ') || 'unknown platform'}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Skills · {mirror ? <>{!online && 'last reported '}{mirror.state}
                      {mirror.commit && <code title={mirror.commit}> · {mirror.commit.slice(0, 10)}</code>}</>
                      : machine.capabilities?.bud_mirror ? 'waiting for sync' : 'mirror unavailable'}
                  </p>
                </div>
                <div className="flex gap-2">
                  {!machine.is_default && (
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void run(`default:${machine.machine_id}`,
                        () => grantMachine(bud.bud_id, machine.machine_id, { is_default: true }),
                        `${machine.name} is now the default machine.`, `Could not make ${machine.name} the default.`)}
                      className={ACTION_BUTTON}
                    >
                      {busy === `default:${machine.machine_id}` ? 'Saving…' : 'Make default'}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy !== null}
                    onClick={() => setConfirmRemove(machine)}
                    aria-label={`Remove ${machine.name} from ${bud.name}`}
                    className={ACTION_BUTTON}
                  >
                    Remove
                  </button>
                </div>
              </li>
            )
          })}
        </ul>
      )}

      <div className="border-t border-black/20 pt-4">
        <label htmlFor="bud-add-machine" className="font-mono text-[11px] font-bold uppercase tracking-wide">Add machine</label>
        {available.length > 0 ? (
          <div className="flex items-end gap-2">
            <select
              id="bud-add-machine"
              value={picked}
              onChange={(event) => setPicked(event.target.value)}
              className={FIELD_INPUT}
            >
              <option value="">Choose a machine from your account…</option>
              {available.map((machine) => <option key={machine.machine_id} value={machine.machine_id}>{machine.name}</option>)}
            </select>
            <button type="button" onClick={add} disabled={!picked || busy !== null} className={cn(PRIMARY_BUTTON, 'shrink-0')}>
              {busy?.startsWith('add:') ? 'Adding…' : 'Add'}
            </button>
          </div>
        ) : (
          <p className="mt-1 text-xs text-muted-foreground">
            {inventory === null
              ? 'Loading your machines…'
              : inventory.length === 0
                ? 'Your account has no machines yet.'
                : `${bud.name} already uses every machine in your account.`}
          </p>
        )}
        {onAddMachine && (
          <div className="mt-3 flex justify-end">
            <button type="button" onClick={onAddMachine} className={ACTION_BUTTON}>Set up a new machine…</button>
          </div>
        )}
      </div>

      {confirmRemove && (
        <ConfirmDialog
          title={`Remove ${confirmRemove.name}?`}
          confirmLabel="Remove machine"
          busyLabel="Removing…"
          onCancel={() => setConfirmRemove(null)}
          describeError={(error) => describeApiError(error, `Could not remove ${confirmRemove.name}.`)}
          onConfirm={async () => {
            const updated = await removeGrant(bud.bud_id, confirmRemove.machine_id)
            onBudUpdated?.(updated)
            setStatus({ tone: 'success', message: `${confirmRemove.name} removed from ${bud.name}.` })
            setConfirmRemove(null)
          }}
        >
          <p>{bud.name} will no longer be able to use {confirmRemove.name}.</p>
          <ul className="space-y-1">
            <li>• Closed: the terminals and file and web views that {bud.name}'s conversations have open on {confirmRemove.name}. Adding the machine back does not reopen them.</li>
            <li>• Not deleted: {bud.name}'s conversations and their history.</li>
            <li>• Not affected: {confirmRemove.name} stays in your account, and other Buds keep using it.</li>
            {confirmRemove.is_default && bud.machines.length > 1 && (
              <li>• {confirmRemove.name} is the default machine. Another of {bud.name}'s machines becomes the default.</li>
            )}
          </ul>
        </ConfirmDialog>
      )}
    </div>
  )
}
