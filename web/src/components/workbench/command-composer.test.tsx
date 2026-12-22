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
const { CommandComposer } = await import('./command-composer')

test('a missing local model keeps the draft editable, blocks submit and leaves stop available', async () => {
  const actions: string[] = []
  const props = {
    messageText: 'unsent', onMessageChange() {}, status: 'idle' as const,
    onSubmit: () => actions.push('send'), onCancelAgentTurn: () => { actions.push('stop') },
    error: null, models: [], selectedModel: 'machine-local:m:fixture', onModelChange() {},
    reasoningEffort: 'none' as const, onReasoningChange() {},
    onRefreshMachines: () => actions.push('refresh'), onMachineSettings: () => actions.push('settings'),
  }
  let view!: ReactTestRenderer
  try {
    await act(async () => { view = create(createElement(CommandComposer, props)) })
    const input = view.root.findByType('textarea')
    assert.equal(input.props.disabled, false)
    assert.equal(input.props.value, 'unsent')
    assert.equal(view.root.findByProps({ type: 'submit' }).props.disabled, true)
    const submit = () => view.root.findByType('form').props.onSubmit({ preventDefault() {} })
    await act(async () => submit())
    assert.deepEqual(actions, [])
    for (const button of view.root.findByProps({ role: 'status' }).findAllByType('button')) {
      await act(async () => button.props.onClick())
    }
    assert.deepEqual(actions, ['settings', 'refresh'])
    await act(async () => view.update(createElement(CommandComposer, { ...props, canCancelInvocation: true })))
    const stop = view.root.findAllByType('button').find(button => /stop/i.test(button.props['aria-label']))
    assert.equal(stop?.props.disabled, false)
    await act(async () => stop!.props.onClick())
    assert.equal(actions.at(-1), 'stop')
    await act(async () => view.update(createElement(CommandComposer, { ...props, selectedModel: 'service',
      environment: { mode: 'no_machine', machines: [], last_seen_at: null } })))
    assert.equal(view.root.findByType('textarea').props.value, 'unsent')
    assert.equal(view.root.findByProps({ type: 'submit' }).props.disabled, false)
    assert.equal(actions.includes('send'), false)
    await act(async () => submit())
    assert.equal(actions.at(-1), 'send')
  } finally {
    await act(async () => view?.unmount())
  }
})
