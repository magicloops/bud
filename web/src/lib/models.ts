import { useEffect, useRef, useState } from 'react'
import { apiFetch } from '@/lib/transport'

export type ReasoningLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

export type ReasoningOption = {
  value: ReasoningLevel
  label: string
}

export type ModelInfo = {
  id: string
  provider: string
  provider_model: string
  display_name: string
  is_default: boolean
  capabilities: {
    vision: boolean
    tools: boolean
    streaming: boolean
    structured_outputs: boolean
    context_window_tokens: number
    usable_context_window_tokens: number | null
    reserved_output_tokens: number | null
    usable_input_window_tokens: number | null
    max_output_tokens: number
  }
  reasoning: {
    kind:
      | 'openai_reasoning_effort'
      | 'anthropic_output_effort'
      | 'anthropic_thinking_budget'
      | 'ds4_responses_reasoning_effort'
      | 'none'
    levels: ReasoningOption[]
    default_level: ReasoningLevel
  }
  request_mode?: string
  compatibility?: string[]
  /** Unvalidated for agentic tool use (generic machine-local models). */
  experimental?: boolean
  /** `bud_local` models are served by the named machine; their id is `machine-local:<machine_id>:<served id>`. */
  source?: { kind: 'service_local_dev' } | { kind: 'bud_local'; machine_id: string }
}

type ModelsResponse = {
  models: ModelInfo[]
  service_default_model?: string | null
  default_model?: string | null
  default_reasoning_effort?: ReasoningLevel | null
}

export function getSelectedModelInfo(models: ModelInfo[], selectedModel: string): ModelInfo | null {
  return models.find((model) => model.id === selectedModel) ?? null
}

export function getReasoningOptionsForModel(
  models: ModelInfo[],
  selectedModel: string
): ReasoningOption[] {
  return getSelectedModelInfo(models, selectedModel)?.reasoning.levels ?? [{ value: 'none', label: 'Fast' }]
}

export function getDefaultReasoningForModel(
  models: ModelInfo[],
  selectedModel: string
): ReasoningLevel {
  return getSelectedModelInfo(models, selectedModel)?.reasoning.default_level ?? 'none'
}

export function normalizeReasoningForModel(
  models: ModelInfo[],
  selectedModel: string,
  currentReasoning: ReasoningLevel
): ReasoningLevel {
  const options = getReasoningOptionsForModel(models, selectedModel)
  if (options.some((option) => option.value === currentReasoning)) {
    return currentReasoning
  }
  return getDefaultReasoningForModel(models, selectedModel)
}

/**
 * The models offered for a Bud, and the selected one, starting on the default
 * the service names (the Bud's default model, else the service's). Pass the
 * Bud's saved default as `refreshKey` to refetch when it changes; the selection
 * then follows the new default unless a different model was chosen.
 */
export function useAvailableModels(budId?: string | null, refreshKey?: string) {
  const [models, setModels] = useState<ModelInfo[]>([])
  const lastDefaultRef = useRef<string | null>(null)
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [serviceDefaultModel, setServiceDefaultModel] = useState<string | null>(null)
  const [defaultReasoningEffort, setDefaultReasoningEffort] = useState<ReasoningLevel | null>(null)

  useEffect(() => {
    let cancelled = false

    const query = budId ? `?bud_id=${encodeURIComponent(budId)}` : ''

    apiFetch(`/api/models${query}`)
      .then(async (response) => {
        if (!response.ok || cancelled) {
          return
        }

        const data = (await response.json()) as ModelsResponse

        if (cancelled) {
          return
        }

        setModels(data.models)
        setServiceDefaultModel(data.service_default_model ?? null)
        setDefaultReasoningEffort(data.default_reasoning_effort ?? null)
        const serverDefault = data.default_model
        const nextDefault = serverDefault && data.models.some((model) => model.id === serverDefault)
          ? serverDefault
          : data.models[0]?.id ?? ''
        const previousDefault = lastDefaultRef.current
        lastDefaultRef.current = nextDefault
        setSelectedModel((currentModel) => {
          const chosen = currentModel !== '' && currentModel !== previousDefault
          if (chosen && data.models.some((model) => model.id === currentModel)) {
            return currentModel
          }
          return nextDefault
        })
      })
      .catch((error) => {
        if (!cancelled) {
          console.error('Failed to fetch models', error)
        }
      })

    return () => {
      cancelled = true
    }
  }, [budId, refreshKey])

  return {
    models,
    selectedModel,
    setSelectedModel,
    serviceDefaultModel,
    defaultReasoningEffort,
  }
}
