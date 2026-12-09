import { useEffect, useState } from 'react'
import { Check, Copy } from 'lucide-react'
import { Dialog } from '@/components/ui/dialog'
import { ACTION_BUTTON, FIELD_INPUT, FIELD_LABEL, PRIMARY_BUTTON } from '@/components/ui/dialog-styles'
import { createInstallClaim, describeApiError, getInstallClaim, listBuds, listMachines } from '@/lib/buds-api'
import { isApiError } from '@/lib/transport'
import type { ApiBud, ApiInstallClaim, ApiInstallClaimCreated } from '@/lib/api-types'

type AddMachineDialogProps = {
  /** The account's Buds, for the "add to" choice. */
  buds: ReadonlyArray<Pick<ApiBud, 'bud_id' | 'name'>>
  /** Bud selected when the dialog opens; null for none. */
  initialBudId: string | null
  onClose: () => void
  /** The machine connected and was claimed: reload Buds and machines. */
  onAdded: () => void
  pollIntervalMs?: number
}

type Outcome =
  | { kind: 'added'; machineName: string; budName: string | null }
  /** Claimed, but the chosen Bud did not get it (the Bud was deleted meanwhile). */
  | { kind: 'not_granted'; machineName: string; budName: string }
  | { kind: 'expired' }

/** What the redeemed claim did, read back from the Buds and machines rather than assumed. */
async function readOutcome(claim: ApiInstallClaim, budNames: ReadonlyMap<string, string>): Promise<Outcome> {
  const [buds, machines] = await Promise.all([listBuds(), listMachines()])
  const machineName = machines.find((machine) => machine.machine_id === claim.redeemed_machine_id)?.name ?? 'The machine'
  if (!claim.grant_bud_id) {
    return { kind: 'added', machineName, budName: null }
  }
  const bud = buds.find((entry) => entry.bud_id === claim.grant_bud_id)
  if (bud?.machines.some((machine) => machine.machine_id === claim.redeemed_machine_id)) {
    return { kind: 'added', machineName, budName: bud.name }
  }
  return { kind: 'not_granted', machineName, budName: bud?.name ?? budNames.get(claim.grant_bud_id) ?? 'the chosen Bud' }
}

/**
 * Add a machine to the account: get a one-time install command, run it on the
 * machine, and wait for its daemon to connect. Optionally adds the machine to
 * one Bud when it does.
 */
export function AddMachineDialog({ buds, initialBudId, onClose, onAdded, pollIntervalMs = 2000 }: AddMachineDialogProps) {
  const [budId, setBudId] = useState(initialBudId ?? '')
  const [claim, setClaim] = useState<ApiInstallClaimCreated | null>(null)
  const [requesting, setRequesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [copied, setCopied] = useState(false)

  const requestCommand = async () => {
    if (requesting) return
    setRequesting(true)
    setError(null)
    setOutcome(null)
    try {
      setClaim(await createInstallClaim(budId || null))
    } catch (err) {
      setError(describeApiError(err, 'Could not get an install command.'))
    } finally {
      setRequesting(false)
    }
  }

  // Poll the claim until a machine redeems it or it expires.
  const claimId = claim?.install_claim_id ?? null
  const waiting = claimId !== null && outcome === null
  useEffect(() => {
    if (!claimId || !waiting) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const budNames = new Map(buds.map((bud) => [bud.bud_id, bud.name]))
    const poll = async () => {
      try {
        const current = await getInstallClaim(claimId)
        if (stopped) return
        if (current.status === 'expired') {
          setOutcome({ kind: 'expired' })
          return
        }
        if (current.status === 'redeemed') {
          const result = await readOutcome(current, budNames)
          if (stopped) return
          setOutcome(result)
          onAdded()
          return
        }
      } catch (err) {
        if (stopped) return
        if (isApiError(err, 404)) {
          setError('This install command is no longer valid. Get a new one.')
          setClaim(null)
          return
        }
        // A failed poll is retried; the claim itself is unaffected.
      }
      timer = setTimeout(() => void poll(), pollIntervalMs)
    }
    timer = setTimeout(() => void poll(), pollIntervalMs)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
    // `buds` and `onAdded` are read when the poll resolves; a new identity must not restart polling.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [claimId, waiting, pollIntervalMs])

  const copy = async () => {
    if (!claim) return
    try {
      await navigator.clipboard.writeText(claim.install_command)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch {
      // Clipboard unavailable (insecure context): the command is still selectable.
    }
  }

  const chosenBudName = buds.find((bud) => bud.bud_id === budId)?.name ?? null

  return (
    <Dialog title="Add a machine" onClose={onClose}>
      <div className="space-y-4 text-sm">
        {outcome?.kind === 'added' && (
          <p role="status" className="font-semibold">
            {outcome.budName
              ? `${outcome.machineName} connected and was added to ${outcome.budName}.`
              : `${outcome.machineName} connected and is in your account. No Bud uses it yet.`}
          </p>
        )}
        {outcome?.kind === 'not_granted' && (
          <p role="status" className="font-semibold">
            {outcome.machineName} connected and is in your account, but it was not added to {outcome.budName}. Add it from the Machines page.
          </p>
        )}
        {outcome?.kind === 'expired' && (
          <p role="alert" className="font-semibold">
            The install command expired before a machine used it. Nothing was added.
          </p>
        )}

        {!claim && (
          <>
            <p className="text-muted-foreground">
              A machine is a computer running the Bud daemon. You get a one-time command to run on it; the command installs the daemon and adds the machine to your account.
            </p>
            <div>
              <label htmlFor="add-machine-bud" className={FIELD_LABEL}>Add to Bud</label>
              <select
                id="add-machine-bud"
                value={budId}
                onChange={(event) => setBudId(event.target.value)}
                className={FIELD_INPUT}
              >
                <option value="">No Bud (account only)</option>
                {buds.map((bud) => <option key={bud.bud_id} value={bud.bud_id}>{bud.name}</option>)}
              </select>
            </div>
          </>
        )}

        {claim && waiting && (
          <>
            <p className="text-muted-foreground">
              Run this in a terminal on the machine you want to add
              {chosenBudName ? `. It will be added to ${chosenBudName}.` : '. It will be in your account with no Bud until you add it to one.'}
            </p>
            <div className="flex items-start gap-2">
              <pre className="min-w-0 flex-1 select-all overflow-x-auto whitespace-pre-wrap break-all rounded-lg border-2 border-black bg-card p-3 font-mono text-xs">
                {claim.install_command}
              </pre>
              <button type="button" onClick={() => void copy()} aria-label="Copy install command" className={ACTION_BUTTON}>
                {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
              </button>
            </div>
            <p role="status" className="text-xs text-muted-foreground">
              Waiting for the machine to connect… The command works once and expires at {new Date(claim.expires_at).toLocaleTimeString()}.
            </p>
          </>
        )}

        {error && <p role="alert" className="font-semibold text-destructive">{error}</p>}

        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={ACTION_BUTTON}>
            {outcome && outcome.kind !== 'expired' ? 'Done' : 'Close'}
          </button>
          {!claim && (
            <button type="button" onClick={() => void requestCommand()} disabled={requesting} className={PRIMARY_BUTTON}>
              {requesting ? 'Getting command…' : 'Get install command'}
            </button>
          )}
          {outcome?.kind === 'expired' && (
            <button type="button" onClick={() => void requestCommand()} disabled={requesting} className={PRIMARY_BUTTON}>
              {requesting ? 'Getting command…' : 'Get a new command'}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  )
}
