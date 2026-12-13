import assert from 'node:assert/strict'
import { register } from 'node:module'
import test from 'node:test'
import { act, createElement } from 'react'
import { create, type ReactTestRenderer } from 'react-test-renderer'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, next) {
  const result = await next(url, context);
  if (result.format === 'module' && result.source) return { ...result, source: String(result.source).replaceAll('import.meta.env', '({})') };
  return result;
}`)}`, import.meta.url)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { useWebView } = await import('./use-web-view')

test('only the latest confirmed attachment can refresh the preview or request presentation', async () => {
  const original = globalThis.fetch
  const requests: ((response: Response) => void)[] = []
  globalThis.fetch = () => new Promise(resolve => requests.push(resolve))
  let pane!: ReturnType<typeof useWebView>
  const errors: string[] = []
  function Harness() {
    pane = useWebView({ visible: false, machineId: 'm', threadId: 't',
      onError: error => errors.push(error), shouldAbortForUnauthorized: () => false })
    return null
  }
  const site = { proxied_site_id: 's', machine_id: 'm', path: '/' }
  const view = (updated_at: string) => ({ ...site, thread_id: 't', selected_path: '/', updated_at, proxied_site: site })
  const refresh = (stamp: string) => pane.refreshWebViews({ kind: 'open', view: view(stamp) })
  const respond = async (stamp?: string) => {
    await act(async () => {
      requests.shift()!(Response.json({ proxied_sites: [site] }))
      requests.shift()!(Response.json({ web_view: stamp ? view(stamp) : null }))
    })
  }
  let rendered!: ReactTestRenderer
  try {
    await act(async () => { rendered = create(createElement(Harness)) })
    await respond()
    const old = refresh('old')
    const latest = refresh('latest')
    await respond('old')
    assert.ok(!await old)
    assert.equal(requests.length, 2)
    await respond('latest')
    await act(async () => {
      requests.shift()!(Response.json({ bootstrap_url: 'preview' }))
      assert.equal(await latest, true)
    })
    assert.equal(pane.iframeSrc, 'preview')
    const stale = refresh('old')
    await respond('latest')
    assert.ok(!await stale)
    assert.equal(pane.iframeSrc, 'preview')
    assert.equal(requests.length, 0)
    const superseded = refresh('agent')
    let selected!: Promise<void>
    await act(async () => { selected = pane.selectSite('s') })
    await respond('agent')
    assert.ok(!await superseded)
    await act(async () => requests.shift()!(Response.json(view('manual'))))
    await act(async () => {
      requests.shift()!(Response.json({ bootstrap_url: 'manual' }))
      await selected
    })
    assert.equal(pane.iframeSrc, 'manual')
    const late = refresh('late')
    await act(async () => { rendered.unmount() })
    await respond('late')
    assert.ok(!await late)
    assert.equal(requests.length, 0)
    assert.deepEqual(errors, [])
  } finally {
    globalThis.fetch = original
  }
})
