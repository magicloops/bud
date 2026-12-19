import test from 'node:test'
import assert from 'node:assert/strict'
import React from 'react'
import { act, create } from 'react-test-renderer'
import { register } from 'node:module'
import type { AppPermission } from './app-data-permissions'

const link = 'data:text/javascript,' + encodeURIComponent(
  "export const Link = ({ to, children }) => globalThis.React.createElement('a', { href: to }, children)")
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
  const result = await next(url, context);
  if (result.format !== 'module' || !result.source) return result;
  let source = String(result.source).replaceAll('import.meta.env', '({})');
  for (const quote of ['"', "'"]) source = source.replaceAll(quote + '@tanstack/react-router' + quote, ${JSON.stringify(JSON.stringify(link))});
  return { ...result, source };
}`)}`, import.meta.url)
const { AppPermissionCard } = await import('./app-data-permissions')

const request: AppPermission = {
  request_id: 'request', app_label: 'Directory', purpose: 'Review names', status: 'pending', version: 0,
  bud_id: 'bud', machine_id: 'laptop', thread_id: 'thread', expires_at: '2099-01-01T00:00:00Z',
  data_access: { scopes: ['contacts.read'], contact_fields: ['names'], location_precision: 'none', history_days: 30 },
  review_hash: 'review', destination: { installation: 'job', proxied_site_id: null, recipient_fingerprint: 'public' }, key: null,
}

test('app approval sends the displayed link snapshot and distinguishes standalone jobs', async t => {
  let body: Record<string, unknown> = {}
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body))
    return Response.json({})
  })
  let tree!: ReturnType<typeof create>
  const card = (item: AppPermission) => <AppPermissionCard request={item} canApprove canMutate />
  await act(async () => { tree = create(card(request)) })
  assert.match(JSON.stringify(tree.toJSON()), /cannot automatically pause/)
  await act(async () => tree.update(card({ ...request, destination: { ...request.destination, proxied_site_id: 'site' },
    affected_shares: [{ share_id: 'link', site_id: 'alias', label: 'Family' }] })))
  assert.match(JSON.stringify(tree.toJSON()), /Family/)
  await act(async () => tree.root.findAllByType('button').find(button => button.children.join('') === 'Allow')!.props.onClick())
  assert.equal(body.review_hash, 'review')
  assert.equal(body.decision, 'approve')
  await act(async () => tree.unmount())
})

test('blocked keys remain revocable and link to their grouped activity', async t => {
  let path = ''
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    path = String(url)
    return Response.json({ items: [{ id: 'one', request_id: 'read-123', actor: { kind: 'app', ref: 'key', label: 'Directory' },
      operation: 'location_context', at: '2026-10-01T12:00:00Z', channel: 'cli', while_shared: true,
      sources: ['contacts', 'location'], machine_id: 'laptop', outcome: 'ok', record_count: 1 }], next_cursor: null })
  })
  let tree!: ReturnType<typeof create>
  await act(async () => { tree = create(<AppPermissionCard canApprove canMutate request={{ ...request, status: 'approved',
    binding_blocked: true, key: { key_id: 'key', version: 1, status: 'installed', last_used_at: null, setup_expires_at: request.expires_at } }} />) })
  assert.match(JSON.stringify(tree.toJSON()), /Blocked/)
  const button = (text: string) => tree.root.findAllByType('button').find(b => b.children.join('') === text)!
  assert.equal(button('Revoke app access').props.disabled, false)
  await act(async () => button('View app activity').props.onClick())
  assert.match(path, /actor_kind=app&actor_ref=key/)
  assert.match(JSON.stringify(tree.toJSON()), /read-123/)
  assert.match(JSON.stringify(tree.toJSON()), /A share link was active/)
  await act(async () => tree.unmount())
})
