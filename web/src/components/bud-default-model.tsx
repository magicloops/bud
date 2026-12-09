import { useEffect, useState } from 'react'
import { ModelOptions } from '@/components/model-options'
import { FIELD_INPUT, FIELD_LABEL, PRIMARY_BUTTON } from '@/components/ui/dialog-styles'
import { describeApiError, updateBud } from '@/lib/buds-api'
import { getDefaultReasoningForModel, getReasoningOptionsForModel, useAvailableModels } from '@/lib/models'
import type { ApiBud } from '@/lib/api-types'

type BudDefaultModelProps = {
  bud: ApiBud
  onBudUpdated?: (bud: ApiBud) => void
}

/** The model and reasoning effort a new conversation on this Bud starts with. */
export function BudDefaultModel({ bud, onBudUpdated }: BudDefaultModelProps) {
  const { models } = useAvailableModels(bud.bud_id)
  const savedModel = bud.default_model ?? ''
  const savedEffort = bud.default_reasoning_effort ?? ''
  const [model, setModel] = useState(savedModel)
  const [effort, setEffort] = useState(savedEffort)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null)

  useEffect(() => {
    setModel(savedModel)
    setEffort(savedEffort)
  }, [savedModel, savedEffort])

  const known = model === '' || models.some((entry) => entry.id === model)
  const reasoningOptions = model && known ? getReasoningOptionsForModel(models, model) : []
  const showReasoning = reasoningOptions.length > 1 || (reasoningOptions.length === 1 && reasoningOptions[0].value !== 'none')
  const dirty = model !== savedModel || effort !== savedEffort

  const chooseModel = (next: string) => {
    setModel(next)
    setEffort(next ? getDefaultReasoningForModel(models, next) : '')
    setMessage(null)
  }

  const save = async () => {
    if (!dirty || saving) return
    setSaving(true)
    setMessage(null)
    try {
      const updated = await updateBud(bud.bud_id, model
        ? { default_model: model, default_reasoning_effort: effort || null }
        : { default_model: null })
      onBudUpdated?.(updated)
      setMessage({ error: false, text: 'Saved. Conversations you start from now on use it; existing ones keep their model.' })
    } catch (err) {
      setMessage({ error: true, text: describeApiError(err, 'Could not save the default model.') })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div>
      <label htmlFor="bud-default-model" className={FIELD_LABEL}>Default model</label>
      <select
        id="bud-default-model"
        value={model}
        onChange={(event) => chooseModel(event.target.value)}
        className={FIELD_INPUT}
      >
        <option value="">Service default</option>
        {!known && <option value={model}>{model} (currently unavailable)</option>}
        <ModelOptions models={models} />
      </select>
      {showReasoning && (
        <>
          <label htmlFor="bud-default-reasoning" className={`${FIELD_LABEL} mt-3 block`}>Reasoning</label>
          <select
            id="bud-default-reasoning"
            value={effort}
            onChange={(event) => { setEffort(event.target.value); setMessage(null) }}
            className={FIELD_INPUT}
          >
            {reasoningOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </>
      )}
      <p className="mt-1 text-xs text-muted-foreground">What a new conversation on this Bud starts with.</p>
      {message && (
        <p role={message.error ? 'alert' : 'status'} className={`mt-2 text-sm font-semibold ${message.error ? 'text-destructive' : ''}`}>
          {message.text}
        </p>
      )}
      <div className="mt-3 flex justify-end">
        <button type="button" onClick={() => void save()} disabled={!dirty || saving} className={PRIMARY_BUTTON}>
          {saving ? 'Saving…' : 'Save default model'}
        </button>
      </div>
    </div>
  )
}
