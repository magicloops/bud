import { useEffect, useId, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ACTION_BUTTON, DESTRUCTIVE_BUTTON, FIELD_INPUT } from '@/components/ui/dialog-styles'

type DialogProps = {
  title: string
  onClose: () => void
  children: ReactNode
  className?: string
}

/** A small modal: backdrop and Escape close it. Sits above the Bud settings modal. */
export function Dialog({ title, onClose, children, className }: DialogProps) {
  const titleId = useId()
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // Only this dialog closes, not a modal underneath it.
        event.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [onClose])

  return (
    <>
      <div className="fixed inset-0 z-[60] bg-black/50" onClick={onClose} />
      <div className="pointer-events-none fixed inset-0 z-[60] flex items-center justify-center p-4">
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          className={cn(
            'pointer-events-auto flex max-h-[85vh] w-full max-w-md flex-col rounded-xl border-4 border-black bg-background text-foreground shadow-[6px_6px_0px_0px_rgba(0,0,0,1)]',
            className,
          )}
        >
          <div className="flex shrink-0 items-center justify-between gap-3 border-b-2 border-black px-4 py-3">
            <h3 id={titleId} className="font-mono text-sm font-bold uppercase tracking-wide">{title}</h3>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="rounded-md border-2 border-black p-1 transition-transform hover:-translate-y-0.5"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="overflow-y-auto p-4">{children}</div>
        </div>
      </div>
    </>
  )
}

type ConfirmDialogProps = {
  title: string
  /** What happens, including what is and is not deleted. */
  children: ReactNode
  confirmLabel: string
  busyLabel: string
  /** When set, the confirm button stays disabled until this exact text is typed. */
  typeToConfirm?: string
  /** Rejects to keep the dialog open and show the error. */
  onConfirm: () => Promise<void>
  onCancel: () => void
  describeError?: (error: unknown) => string
}

/** Confirmation for a destructive action. */
export function ConfirmDialog({
  title, children, confirmLabel, busyLabel, typeToConfirm, onConfirm, onCancel, describeError,
}: ConfirmDialogProps) {
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const inputId = useId()
  const ready = typeToConfirm === undefined || typed.trim() === typeToConfirm

  const confirm = async () => {
    if (!ready || busy) return
    setBusy(true)
    setError(null)
    try {
      await onConfirm()
    } catch (err) {
      setError(describeError?.(err) ?? (err instanceof Error ? err.message : 'That did not work.'))
      setBusy(false)
    }
  }

  return (
    <Dialog title={title} onClose={onCancel} className="max-w-sm">
      <div className="space-y-2 text-sm text-muted-foreground">{children}</div>
      {typeToConfirm !== undefined && (
        <div className="mt-3">
          <label htmlFor={inputId} className="text-sm">
            Type <span className="font-mono font-bold text-foreground">{typeToConfirm}</span> to confirm
          </label>
          <input
            id={inputId}
            type="text"
            value={typed}
            autoComplete="off"
            onChange={(event) => setTyped(event.target.value)}
            className={FIELD_INPUT}
          />
        </div>
      )}
      {error && <p role="alert" className="mt-3 text-sm font-semibold text-destructive">{error}</p>}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className={ACTION_BUTTON}>Cancel</button>
        <button type="button" onClick={() => void confirm()} disabled={!ready || busy} className={DESTRUCTIVE_BUTTON}>
          {busy ? busyLabel : confirmLabel}
        </button>
      </div>
    </Dialog>
  )
}
