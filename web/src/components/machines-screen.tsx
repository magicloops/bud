import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { AddMachineDialog } from '@/components/add-machine-dialog'
import { ConfirmDialog } from '@/components/ui/dialog'
import { useBudStatus } from '@/contexts/bud-status-context'
import { deleteMachine, describeApiError, grantMachine, listBuds, listMachines } from '@/lib/buds-api'
import { machineStatus } from '@/lib/bud-machine'
import { formatRelativeTimestamp } from '@/lib/relative-time'
import type { ApiBud, ApiMachineInventoryEntry } from '@/lib/api-types'

type MachinesScreenProps = {
  /** Rendered above the heading (the settings navigation). */
  navigation?: ReactNode
  /** Change to reload, e.g. after the presence feed reconnects. */
  reloadKey?: number
  onOpenBud?: (budId: string) => void
}

type Message = { error: boolean; text: string } | null

/** The account's machines: what each is, which Buds use it, adding and removing. */
export function MachinesScreen({ navigation, reloadKey = 0, onOpenBud }: MachinesScreenProps) {
  const { machineStatuses, updateMachineStatus } = useBudStatus()
  const [machines, setMachines] = useState<ApiMachineInventoryEntry[] | null>(null)
  const [buds, setBuds] = useState<ApiBud[]>([])
  const [loadError, setLoadError] = useState(false)
  const [reloads, setReloads] = useState(0)
  const [message, setMessage] = useState<Message>(null)
  const [adding, setAdding] = useState(false)
  const [granting, setGranting] = useState<{ machineId: string; budId: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [confirmRemove, setConfirmRemove] = useState<ApiMachineInventoryEntry | null>(null)

  const reload = useCallback(() => setReloads((value) => value + 1), [])

  useEffect(() => {
    const controller = new AbortController()
    Promise.all([listMachines({ signal: controller.signal }), listBuds({ signal: controller.signal })])
      .then(([machineRows, budRows]) => {
        if (controller.signal.aborted) return
        setMachines(machineRows)
        setBuds(budRows)
        setLoadError(false)
        // Rows just read are at least as fresh as presence seen before them.
        for (const machine of machineRows) {
          updateMachineStatus(machine.machine_id, machine.status === 'online' ? 'online' : 'offline')
        }
      })
      .catch(() => { if (!controller.signal.aborted) setLoadError(true) })
    return () => controller.abort()
  }, [reloadKey, reloads, updateMachineStatus])

  const budName = (budId: string) => buds.find((bud) => bud.bud_id === budId)?.name ?? null

  const grant = async (machine: ApiMachineInventoryEntry, budId: string) => {
    if (busy || !budId) return
    setBusy(true)
    setMessage(null)
    try {
      await grantMachine(budId, machine.machine_id)
      setMessage({ error: false, text: `${machine.name} added to ${budName(budId) ?? 'the Bud'}.` })
      setGranting(null)
      reload()
    } catch (err) {
      setMessage({ error: true, text: describeApiError(err, `Could not add ${machine.name} to that Bud.`) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div
        className="settings-surface min-h-screen p-4 text-foreground sm:p-6"
        style={{ backgroundColor: 'color-mix(in oklab, var(--secondary) 40%, var(--background))' }}
      >
        <div className="mx-auto flex max-w-5xl flex-col gap-6">
          {navigation}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-2xl font-bold">Machines</h1>
              <p className="mt-1 text-sm text-muted-foreground">
                Computers running the Bud daemon. A machine belongs to your account; each Bud uses the machines you add to it.
              </p>
            </div>
            <button type="button" onClick={() => setAdding(true)}>Add machine</button>
          </div>

          {message && <p role={message.error ? 'alert' : 'status'} className="text-sm font-semibold">{message.text}</p>}
          {loadError && (
            <p role="alert" className="text-sm">
              Could not load your machines. <button type="button" onClick={reload}>Try again</button>
            </p>
          )}
          {machines === null && !loadError && <p role="status" className="text-sm">Loading machines…</p>}
          {machines?.length === 0 && (
            <section className="rounded-xl border-2 border-border bg-[var(--background)] p-5 text-sm">
              <p className="font-semibold">No machines yet.</p>
              <p className="mt-1 text-muted-foreground">
                Add one to give a Bud terminals, files and web views. Buds can chat without a machine.
              </p>
            </section>
          )}

          {machines?.map((machine) => {
            const online = machineStatus(machine, machineStatuses) === 'online'
            const users = machine.bud_ids.map((budId) => ({ budId, name: budName(budId) })).filter((entry) => entry.name !== null)
            const candidates = buds.filter((bud) => !machine.bud_ids.includes(bud.bud_id))
            const grantingHere = granting?.machineId === machine.machine_id ? granting : null
            return (
              <article
                key={machine.machine_id}
                aria-label={`Machine ${machine.name}`}
                className="space-y-3 rounded-xl border-2 border-border bg-[var(--background)] p-5 text-sm shadow-[2px_2px_0px_var(--border)]"
              >
                <div className="flex flex-wrap items-center gap-3">
                  <span
                    aria-hidden
                    className="h-2.5 w-2.5 rounded-full"
                    style={{ backgroundColor: online ? '#16a34a' : '#f97316' }}
                  />
                  <h2 className="text-lg font-semibold">{machine.name}</h2>
                  <span className="font-mono text-xs uppercase">{online ? 'Online' : 'Offline'}</span>
                </div>
                <dl className="grid gap-x-6 gap-y-1 sm:grid-cols-3">
                  <div><dt className="text-muted-foreground">OS</dt><dd>{[machine.os, machine.arch].filter(Boolean).join(' / ') || 'Unknown'}</dd></div>
                  <div><dt className="text-muted-foreground">Daemon version</dt><dd>{machine.version ?? 'Unknown'}</dd></div>
                  <div>
                    <dt className="text-muted-foreground">Last seen</dt>
                    <dd>{online ? 'Connected now' : machine.last_seen_at ? formatRelativeTimestamp(machine.last_seen_at) || 'Unknown' : 'Never'}</dd>
                  </div>
                </dl>
                <p>
                  {users.length === 0 ? 'No Bud uses this machine.' : 'Used by '}
                  {users.map((entry, index) => (
                    <span key={entry.budId}>
                      {index > 0 && ', '}
                      {onOpenBud
                        ? <button type="button" className="review-quiet" onClick={() => onOpenBud(entry.budId)}>{entry.name}</button>
                        : entry.name}
                    </span>
                  ))}
                </p>
                {grantingHere ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-2">
                      Add to
                      <select
                        value={grantingHere.budId}
                        aria-label={`Bud to add ${machine.name} to`}
                        onChange={(event) => setGranting({ machineId: machine.machine_id, budId: event.target.value })}
                      >
                        <option value="">Choose a Bud…</option>
                        {candidates.map((bud) => <option key={bud.bud_id} value={bud.bud_id}>{bud.name}</option>)}
                      </select>
                    </label>
                    <button type="button" disabled={!grantingHere.budId || busy} onClick={() => void grant(machine, grantingHere.budId)}>
                      {busy ? 'Adding…' : 'Add'}
                    </button>
                    <button type="button" className="review-quiet" onClick={() => setGranting(null)}>Cancel</button>
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={candidates.length === 0}
                      title={candidates.length === 0 ? 'Every Bud already uses this machine' : undefined}
                      onClick={() => setGranting({ machineId: machine.machine_id, budId: candidates.length === 1 ? candidates[0].bud_id : '' })}
                    >
                      Add to Bud…
                    </button>
                    <button type="button" onClick={() => setConfirmRemove(machine)}>Remove from account</button>
                  </div>
                )}
              </article>
            )
          })}
        </div>
      </div>

      {adding && (
        <AddMachineDialog
          buds={buds}
          initialBudId={null}
          onClose={() => setAdding(false)}
          onAdded={reload}
        />
      )}

      {confirmRemove && (
        <ConfirmDialog
          title={`Remove ${confirmRemove.name}?`}
          confirmLabel="Remove machine"
          busyLabel="Removing…"
          onCancel={() => setConfirmRemove(null)}
          describeError={(error) => describeApiError(error, `Could not remove ${confirmRemove.name}.`)}
          onConfirm={async () => {
            await deleteMachine(confirmRemove.machine_id)
            setMessage({ error: false, text: `${confirmRemove.name} removed from your account.` })
            setConfirmRemove(null)
            reload()
          }}
        >
          <p>{confirmRemove.name} is removed from your account and can no longer connect.</p>
          <ul className="space-y-1">
            <li>
              • {confirmRemove.bud_ids.length === 0
                ? 'No Bud uses it, so no Bud changes.'
                : `Every Bud that uses it loses it (${confirmRemove.bud_ids.map((budId) => budName(budId) ?? 'a Bud').join(', ')}).`}
            </li>
            <li>• Closed: the terminals and file and web views open on it.</li>
            <li>• Not deleted: any Bud, and any conversation or its history.</li>
            <li>• Not uninstalled: the daemon stays on the computer. To use the machine again, add it again.</li>
          </ul>
        </ConfirmDialog>
      )}
    </>
  )
}
