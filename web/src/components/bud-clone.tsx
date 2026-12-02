import { useRef, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'
import { ACTION_BUTTON, FIELD_LABEL } from '@/components/ui/dialog-styles'
import { cloneBud, describeApiError } from '@/lib/buds-api'
import type { ApiBud } from '@/lib/api-types'

type BudCloneProps = {
  bud: Pick<ApiBud, 'bud_id'>
  /** Fired with the new Bud; the caller refreshes the Buds list and navigates to it. */
  onBudCloned: (bud: ApiBud) => void
}

/** Clone a Bud. Nothing is lost, so there is no confirm. */
export function BudClone({ bud, onBudCloned }: BudCloneProps) {
  const [cloning, setCloning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A retry after a lost response reuses the key, so it returns the same clone.
  const creationKeyRef = useRef<string | null>(null)

  const clone = async () => {
    if (cloning) return
    setCloning(true)
    setError(null)
    creationKeyRef.current ??= uuidv4()
    try {
      const cloned = await cloneBud(bud.bud_id, creationKeyRef.current)
      creationKeyRef.current = null
      onBudCloned(cloned)
    } catch (err) {
      setError(describeApiError(err, 'Could not clone the Bud.'))
    } finally {
      setCloning(false)
    }
  }

  return (
    <div className="border-t border-black/20 pt-4">
      <p className={FIELD_LABEL}>Clone Bud</p>
      <p className="mt-1 text-xs text-muted-foreground">
        Makes a new Bud with this one's name, colour, default model, machines, instructions and skills. Conversations are not copied.
      </p>
      {error && <p role="alert" className="mt-2 text-sm font-semibold text-destructive">{error}</p>}
      <div className="mt-3 flex justify-end">
        <button type="button" onClick={() => void clone()} disabled={cloning} className={ACTION_BUTTON}>
          {cloning ? 'Cloning…' : 'Clone Bud'}
        </button>
      </div>
    </div>
  )
}
