import { useState } from 'react'
import { ConfirmDialog } from '@/components/ui/dialog'
import { DESTRUCTIVE_BUTTON, FIELD_LABEL } from '@/components/ui/dialog-styles'
import { deleteBud, describeApiError } from '@/lib/buds-api'
import type { ApiBud } from '@/lib/api-types'

type BudDeleteProps = {
  bud: Pick<ApiBud, 'bud_id' | 'name' | 'machines'>
  onBudDeleted: (budId: string) => void
}

/** Delete a Bud, behind a confirm that needs its name typed. */
export function BudDelete({ bud, onBudDeleted }: BudDeleteProps) {
  const [confirming, setConfirming] = useState(false)
  const machineCount = bud.machines.length

  return (
    <div className="border-t border-black/20 pt-4">
      <p className={FIELD_LABEL}>Delete Bud</p>
      <p className="mt-1 text-xs text-muted-foreground">
        Deletes this Bud and all of its conversations. Your machines stay in your account.
      </p>
      <div className="mt-3 flex justify-end">
        <button type="button" onClick={() => setConfirming(true)} className={DESTRUCTIVE_BUTTON}>Delete Bud…</button>
      </div>
      {confirming && (
        <ConfirmDialog
          title={`Delete ${bud.name}?`}
          confirmLabel="Delete Bud"
          busyLabel="Deleting…"
          typeToConfirm={bud.name}
          onCancel={() => setConfirming(false)}
          describeError={(error) => describeApiError(error, 'Could not delete the Bud.')}
          onConfirm={async () => {
            await deleteBud(bud.bud_id)
            onBudDeleted(bud.bud_id)
          }}
        >
          <p>This cannot be undone.</p>
          <ul className="space-y-1">
            <li>• Deleted: {bud.name} and every conversation in it.</li>
            <li>• Closed: the terminals and file and web views those conversations have open.</li>
            <li>
              • Not deleted: {machineCount === 0
                ? 'your machines. They stay in your account.'
                : `the ${machineCount === 1 ? 'machine' : `${machineCount} machines`} it uses. ${machineCount === 1 ? 'It stays' : 'They stay'} in your account, and other Buds keep using ${machineCount === 1 ? 'it' : 'them'}.`}
            </li>
          </ul>
        </ConfirmDialog>
      )}
    </div>
  )
}
