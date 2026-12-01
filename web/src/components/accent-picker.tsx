import { Check } from 'lucide-react'
import { cn } from '@/lib/utils'
import { BUD_ACCENT_PRESETS, accentColorForHue, getOklchHue } from '@/lib/theme-colors'
import { FIELD_LABEL } from '@/components/ui/dialog-styles'

// Hue slider track: oklch stops every 30° at the picker's fixed L/C, so the
// track shows exactly the colors the thumb can land on.
const HUE_TRACK = `linear-gradient(to right, ${Array.from({ length: 13 }, (_, i) => accentColorForHue(i * 30)).join(', ')})`

type AccentPickerProps = {
  /** null: nothing chosen yet (a new Bud, where the service picks a colour). */
  value: string | null
  onChange: (color: string) => void
}

/** A Bud's accent colour: the presets, or any hue at the fixed lightness and chroma. */
export function AccentPicker({ value, onChange }: AccentPickerProps) {
  const isPreset = value !== null && BUD_ACCENT_PRESETS.includes(value)
  const isCustom = value !== null && !isPreset
  const hue = (value ? getOklchHue(value) : null) ?? 0

  return (
    <div>
      <p className={FIELD_LABEL}>Accent</p>
      <div className="mt-2 flex flex-wrap items-center gap-3" role="radiogroup" aria-label="Accent color">
        {BUD_ACCENT_PRESETS.map((color) => {
          const selected = color === value
          return (
            <button
              key={color}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-label={color}
              onClick={() => onChange(color)}
              className={cn(
                'flex h-9 w-9 items-center justify-center rounded-lg border-2 border-black transition-transform hover:-translate-y-0.5',
                selected ? 'ring-2 ring-black ring-offset-2 ring-offset-background' : '',
              )}
              style={{ backgroundColor: color, boxShadow: '2px 2px 0px 0px rgba(0,0,0,1)' }}
            >
              {selected && <Check className="h-4 w-4 text-black" />}
            </button>
          )
        })}
        {/* Custom: the current color when it isn't a preset */}
        <span
          aria-hidden
          className={cn(
            'flex h-9 w-9 items-center justify-center rounded-lg border-2 border-black',
            isCustom ? 'ring-2 ring-black ring-offset-2 ring-offset-background' : 'border-dashed opacity-40',
          )}
          style={{ backgroundColor: value ?? 'transparent', boxShadow: '2px 2px 0px 0px rgba(0,0,0,1)' }}
          title="Custom"
        >
          {isCustom && <Check className="h-4 w-4 text-black" />}
        </span>
      </div>
      <label className="mt-3 block">
        <span className="font-mono text-[10px] uppercase tracking-wide text-muted-foreground">Custom hue</span>
        <input
          type="range"
          min={0}
          max={359}
          step={1}
          value={hue}
          onChange={(e) => onChange(accentColorForHue(Number(e.target.value)))}
          aria-label="Custom accent hue"
          className="mt-1 block h-4 w-full cursor-pointer appearance-none rounded-full border-2 border-black shadow-[2px_2px_0px_0px_rgba(0,0,0,1)] focus:outline-none focus-visible:ring-2 focus-visible:ring-black focus-visible:ring-offset-2 focus-visible:ring-offset-background [&::-moz-range-thumb]:h-5 [&::-moz-range-thumb]:w-5 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-black [&::-moz-range-thumb]:bg-white [&::-webkit-slider-thumb]:h-5 [&::-webkit-slider-thumb]:w-5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-black [&::-webkit-slider-thumb]:bg-white"
          style={{ background: HUE_TRACK }}
        />
      </label>
    </div>
  )
}
