import assert from 'node:assert/strict'
import test from 'node:test'
import { acknowledgedKeyIds, hasQueryOrFragment, landingPathOf } from './share-web-view-state.ts'

test('a link opens at the path of the page, never its query or fragment', () => {
  assert.equal(landingPathOf('/reports/q3?invite=secret#top'), '/reports/q3')
  assert.equal(landingPathOf('/reports'), '/reports')
  assert.equal(landingPathOf('?token=abc'), '/')
  assert.equal(landingPathOf('/?token=abc'), '/')
  assert.equal(landingPathOf('//elsewhere.example/x'), '/')
  assert.equal(landingPathOf(''), '/')
  assert.equal(landingPathOf(null), '/')
  assert.equal(hasQueryOrFragment('/a?b=1'), true)
  assert.equal(hasQueryOrFragment('/a#b'), true)
  assert.equal(hasQueryOrFragment('/a'), false)
})

test('the acknowledgement covers exactly the keys ticked, on the site they were ticked for', () => {
  const ack = { siteId: 'site_a', keyIds: ['k1', 'k2'] }
  assert.deepEqual(acknowledgedKeyIds(ack, 'site_a', ['k2', 'k1']), ['k1', 'k2'])
  // The app was given another key, or lost one: the tick no longer counts.
  assert.equal(acknowledgedKeyIds(ack, 'site_a', ['k1', 'k2', 'k3']), null)
  assert.equal(acknowledgedKeyIds(ack, 'site_a', ['k1']), null)
  assert.equal(acknowledgedKeyIds(ack, 'site_a', ['k1', 'k3']), null)
  // Ticked for another web view.
  assert.equal(acknowledgedKeyIds(ack, 'site_b', ['k1', 'k2']), null)
  assert.equal(acknowledgedKeyIds(null, 'site_a', []), null)
})
