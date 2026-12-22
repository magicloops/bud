import test from 'node:test'
import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'
import { register } from 'node:module'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { useAvailableModels } = await import('./models')

const model = (id: string) => ({ id, provider: 'openai', provider_model: id, display_name: id, is_default: false,
  capabilities: { vision: true, tools: true, streaming: true, structured_outputs: true, context_window_tokens: 1,
    usable_context_window_tokens: null, reserved_output_tokens: null, usable_input_window_tokens: null, max_output_tokens: 1 },
  reasoning: { kind: 'none', levels: [], default_level: 'none' } })
const catalog = [model('service-model'), model('bud-model'), model('other-model')]

test("the selection starts on the service's named default and follows a changed Bud default unless a model was chosen", async () => {
  const original = globalThis.fetch
  let defaultModel = 'service-model'
  const urls: string[] = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    return Response.json({ models: catalog, service_default_model: 'service-model', default_model: defaultModel })
  }
  let current!: ReturnType<typeof useAvailableModels>
  function Harness({ refreshKey }: { refreshKey: string }) {
    current = useAvailableModels('bud-1', refreshKey)
    return null
  }
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(Harness, { refreshKey: 'a' })) })
    assert.match(urls[0], /\/api\/models\?bud_id=bud-1$/)
    assert.equal(current.selectedModel, 'service-model')

    // The Bud's default changes in settings: the picker follows it.
    defaultModel = 'bud-model'
    await act(async () => view.update(createElement(Harness, { refreshKey: 'b' })))
    assert.equal(urls.length, 2)
    assert.equal(current.selectedModel, 'bud-model')

    // A model chosen by hand stays chosen when the default changes again.
    await act(async () => current.setSelectedModel('other-model'))
    defaultModel = 'service-model'
    await act(async () => view.update(createElement(Harness, { refreshKey: 'c' })))
    assert.equal(current.selectedModel, 'other-model')
  } finally {
    await act(async () => view?.unmount())
    globalThis.fetch = original
  }
})

test('a missing local model stays selected through outages until an explicit choice', async () => {
  const original = globalThis.fetch
  const local = 'machine-local:laptop:fixture'
  let connected = false
  globalThis.fetch = async () => Response.json({
    models: connected ? [...catalog, model(local)] : catalog, default_model: 'service-model',
  })
  let current!: ReturnType<typeof useAvailableModels>
  function Harness({ revision }: { revision: string }) {
    current = useAvailableModels('bud', revision, local)
    return null
  }
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(Harness, { revision: '1' })) })
    assert.equal(current.selectedModel, local)
    assert.ok(!current.models.some(row => row.id === local))
    connected = true
    await act(async () => view.update(createElement(Harness, { revision: '2' })))
    assert.equal(current.selectedModel, local)
    assert.ok(current.models.some(row => row.id === local))
    connected = false
    await act(async () => view.update(createElement(Harness, { revision: '3' })))
    assert.equal(current.selectedModel, local)
    await act(async () => current.setSelectedModel('service-model'))
    connected = true
    await act(async () => view.update(createElement(Harness, { revision: '4' })))
    assert.equal(current.selectedModel, 'service-model')
  } finally {
    await act(async () => view?.unmount())
    globalThis.fetch = original
  }
})
