import { GitFork } from 'lucide-react'
import { Button } from '@/components/ui/button'

type ForkThreadButtonProps = {
  onFork: () => void
  /** This thread's fork is in flight. */
  forking: boolean
  /** Another fork is in flight, or the thread cannot be forked right now. */
  disabled?: boolean
}

/** Top-bar action: fork the open thread. */
export function ForkThreadButton({ onFork, forking, disabled = false }: ForkThreadButtonProps) {
  const label = forking ? 'Forking…' : 'Fork thread'
  return (
    <Button
      type="button" variant="ghost" size="icon-sm"
      aria-label={label} title={label}
      disabled={forking || disabled}
      className="rounded-lg border-2 border-black font-mono transition-all hover:-translate-y-0.5 hover:bg-[var(--bud-accent-soft)]"
      style={{ boxShadow: '2px 2px 0px rgba(0,0,0,1)' }}
      onClick={onFork}
    ><GitFork className="h-4 w-4" /></Button>
  )
}
