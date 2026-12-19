import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { act, create } from 'react-test-renderer'
import { register } from 'node:module'
// The closed row links to the Data page; a plain anchor stands in for the router's Link.
const link = 'data:text/javascript,' + encodeURIComponent(
  "export const Link = ({ to, children }) => globalThis.React.createElement('a', { href: to }, children)")
Object.assign(globalThis, { React })
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format !== 'module' || !result.source) return result;
  let source = String(result.source).replaceAll('import.meta.env', '({})');
  for (const quote of ['"', "'"]) source = source.replaceAll(quote + '@tanstack/react-router' + quote, ${JSON.stringify(JSON.stringify(link))});
  return { ...result, source };
}`)}`, import.meta.url)
const { SourceRequestContent } = await import('./source-request')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

test('a request closed elsewhere loses its actions and is read again', async () => {
  const id = 'dsr_01M2KFXEFBTPXR71B57JFBW9Z1'
  const request = { request_id: id, machine_id: 'laptop', source: 'health', purpose: 'check your sleep', level: null, status: 'pending' }
  const source = { id: 'health', label: 'Health', enabled: false, agent: { allowed: false }, installations: [], apps: [] }
  const access = { bud_id: 'bud', name: 'Alex', source: 'health', review: 'revision', version: 0, automations: [],
    machines: [{ name: 'Laptop', machine_id: 'laptop', grant_id: 'grant', is_default: false, shares: 1 }] }
  const grant = { history_days: 30, health_types: ['workouts'] }
  let reads = 0
  let status = 'pending'
  const original = globalThis.fetch
  globalThis.fetch = (async () => { reads++; return Response.json({ request: { ...request, status }, source, access, grant }) }) as typeof fetch
  try {
    let tree!: ReturnType<typeof create>
    await act(async () => { tree = create(<SourceRequestContent payload={{ pending: true, request }} />) })
    const allow = tree.root.findAllByType('button').find(button => button.children.join('') === 'Allow Alex and turn on Health')
    assert.ok(allow)
    assert.match(JSON.stringify(tree.toJSON()), /Requested from/)
    assert.match(JSON.stringify(tree.toJSON()), /Laptop/)
    assert.match(JSON.stringify(tree.toJSON()), /active share/)
    assert.equal(allow.props.disabled, false)
    await act(async () => tree.root.findByType('input').props.onChange({ target: { checked: false } }))
    assert.equal(allow.props.disabled, true)
    assert.equal(reads, 1)
    // The stored answer is slower than the conversation: the card closes on the payload alone.
    await act(async () => { tree.update(<SourceRequestContent payload={{ pending: false, request_id: id, source: 'health', outcome: 'superseded' }} />) })
    assert.equal(tree.root.findAllByType('button').length, 0)
    assert.match(JSON.stringify(tree.toJSON()), /Health request closed/)
    assert.equal(reads, 2)
    status = 'superseded'
    await act(async () => { tree.unmount() })
  } finally { globalThis.fetch = original }
})
