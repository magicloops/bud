/** Class names shared by the dialogs and the Bud settings modal. */
import { cn } from '@/lib/utils'

export const ACTION_BUTTON =
  'rounded-md border-2 border-black px-3 py-1.5 font-mono text-[11px] font-bold uppercase shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] transition-transform hover:-translate-y-0.5 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:translate-y-0'
export const PRIMARY_BUTTON = cn(ACTION_BUTTON, 'bg-[var(--bud-accent-muted)] text-black dark:text-white')
export const DESTRUCTIVE_BUTTON = cn(ACTION_BUTTON, 'bg-destructive text-destructive-foreground')
export const FIELD_LABEL = 'font-mono text-[11px] font-bold uppercase tracking-wide'
export const FIELD_INPUT =
  'mt-1.5 w-full rounded-lg border-2 border-black bg-card px-3 py-2 text-sm shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] focus:outline-none focus:ring-2 focus:ring-[var(--bud-accent-muted)]'
