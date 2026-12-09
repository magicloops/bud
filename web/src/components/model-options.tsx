import type { ModelInfo } from '@/lib/models'

/** `<option>`s for a model `<select>`, grouped by provider. Shared by the composer and Bud settings. */
export function ModelOptions({ models }: { models: ModelInfo[] }) {
  const byProvider = models.reduce<Record<string, ModelInfo[]>>((acc, model) => {
    if (!acc[model.provider]) acc[model.provider] = []
    acc[model.provider].push(model)
    return acc
  }, {})
  return (
    <>
      {Object.entries(byProvider).map(([provider, providerModels]) => (
        <optgroup key={provider} label={provider.toUpperCase()}>
          {providerModels.map((model) => (
            <option key={model.id} value={model.id}>
              {model.display_name}
              {model.source?.kind === 'bud_local' ? ' · Local machine' : ''}
              {model.experimental ? ' · experimental' : ''}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  )
}
