import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
const { loadBudsForRoute } = await import('./buds-api')

const bud = (id: string, listed = true) => ({ bud_id: id, name: id, accent_color: 'oklch(0.7 0.23 30)', default_model: null,
  default_reasoning_effort: null, created_at: '2026-01-01T00:00:00.000Z', default_machine_id: null, machines: [],
  cloned_from_bud_id: null, listed })

async function withBuds(listed: unknown[], all: unknown[], body: (requests: string[]) => Promise<void>) {
  const original = globalThis.fetch
  const requests: string[] = []
  globalThis.fetch = ((url: string) => {
    requests.push(String(url))
    return Promise.resolve(Response.json(String(url).includes('include_unlisted=true') ? all : listed))
  }) as typeof fetch
  try { await body(requests) } finally { globalThis.fetch = original }
}

test('the Bud route: a listed Bud needs one read', async () => {
  await withBuds([bud('bud_a'), bud('bud_b')], [], async (requests) => {
    const loaded = await loadBudsForRoute('bud_b')
    assert.equal(loaded.bud.bud_id, 'bud_b')
    assert.deepEqual(loaded.buds.map((entry) => entry.bud_id), ['bud_a', 'bud_b'])
    assert.deepEqual(requests, ['/api/buds'])
  })
})

test('the Bud route: an unlisted Bud is found with include_unlisted and joins the loaded Buds; other unlisted Buds do not', async () => {
  const all = [bud('bud_a'), bud('bud_agent', false), bud('bud_agent_2', false)]
  await withBuds([bud('bud_a')], all, async (requests) => {
    const loaded = await loadBudsForRoute('bud_agent')
    assert.equal(loaded.bud.listed, false)
    assert.deepEqual(loaded.buds.map((entry) => entry.bud_id), ['bud_a', 'bud_agent'])
    assert.deepEqual(requests, ['/api/buds', '/api/buds?include_unlisted=true'])
  })
})

test('the Bud route: a Bud that does not exist is still an error', async () => {
  await withBuds([bud('bud_a')], [bud('bud_a')], async () => {
    await assert.rejects(loadBudsForRoute('bud_missing'), /Bud not found/)
  })
})
