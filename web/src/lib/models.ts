import { useCallback, useEffect, useState } from 'react'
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

const EMPTY_MODELS: ModelInfo[] = []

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

export function isLocalModel(id: string | null | undefined) {
  return Boolean(id?.startsWith('machine-local:') || id?.startsWith('ds4-'))
}

/** An explicit choice survives a catalog refresh. Keep a missing local model
 * selected until it returns or the user deliberately chooses another. */
export function useAvailableModels(budId?: string | null, refreshKey?: string, preferredModel?: string | null) {
  const [snapshot, setSnapshot] = useState<{ budId?: string | null; data: ModelsResponse }>()
  const [choice, setChoice] = useState<{ budId?: string | null; id: string }>()
  const setSelectedModel = useCallback((id: string) => setChoice({ budId, id }), [budId])
  const data = snapshot?.budId === budId ? snapshot?.data : undefined
  const models = data?.models ?? EMPTY_MODELS
  const available = (id: string | null | undefined) =>
    id && (isLocalModel(id) || models.some(model => model.id === id)) ? id : undefined
  const selectedModel = available(choice?.budId === budId ? choice?.id : undefined)
    ?? available(preferredModel) ?? available(data?.default_model) ?? models[0]?.id ?? ''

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

        setSnapshot({ budId, data })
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
    serviceDefaultModel: data?.service_default_model ?? null,
    defaultReasoningEffort: data?.default_reasoning_effort ?? null,
  }
}
