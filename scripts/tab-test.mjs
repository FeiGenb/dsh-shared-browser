/**
 * Unit checks for the tab registry: canonical addresses, ownership, transfer
 * after idle, the human state and reuse matching. Run with:
 *
 *     node scripts/tab-test.mjs
 */

import assert from 'node:assert/strict'

import { TabRegistry, canonicalUrl, shortId } from '../lib/tab-registry.mjs'

let clock = 1_000_000
const now = () => clock
const advance = ms => { clock += ms }

const registry = new TabRegistry({ now })

/* ---------------------------------------------------------------- addresses */
assert.equal(canonicalUrl('https://TBR.example.com:8080/#/ap/62738'), 'https://tbr.example.com:8080/#/ap/62738')
assert.equal(canonicalUrl('https://a.com/x/?b=2&a=1'), 'https://a.com/x?a=1&b=2')
assert.equal(canonicalUrl('http://a.com:80/x/'), 'http://a.com/x')
assert.equal(canonicalUrl('https://a.com/x#one'), canonicalUrl('https://a.com/x#one'))
assert.notEqual(canonicalUrl('https://a.com/x#one'), canonicalUrl('https://a.com/x#two'))
assert.equal(canonicalUrl('not a url'), 'not a url')

/* ------------------------------------------------------------------- sync */
registry.sync([
  { id: 'tab1', url: 'https://a.com/x', title: 'A', visible: true, session: 's1' },
  { id: 'tab2', url: 'https://b.com/y', title: 'B', visible: false, session: 's2' },
], { activeTabId: 'tab1' })
assert.equal(registry.list().length, 2)
assert.equal(registry.resolve('s1').id, 'tab1')
assert.equal(registry.resolve('s2').id, 'tab2')
assert.equal(registry.resolve('s3'), null)
assert.equal(registry.resolve('').id, 'tab1')

/* -------------------------------------------------------------- ownership */
const first = registry.acquire({ tabId: 'tab1', sessionId: 's1', purpose: 'toolbox:787', write: true, transferAfterMs: 600000 })
assert.equal(first.record.ownerSessionId, 's1')
assert.equal(registry.describe(first.record, 's1').mine, true)
assert.equal(registry.describe(first.record, 's2').mine, false)

assert.throws(
  () => registry.acquire({ tabId: 'tab1', sessionId: 's2', write: true, transferAfterMs: 600000 }),
  error => error.code === 'TAB_BUSY' && error.details.owner.sessionId === 's1',
)

/* reads never conflict */
registry.acquire({ tabId: 'tab1', sessionId: 's2', write: false })
assert.equal(registry.get('tab1').ownerSessionId, 's1')

/* the owner is transferred only after it has been idle for the transfer window */
advance(600001)
const transferred = registry.acquire({ tabId: 'tab1', sessionId: 's2', write: true, transferAfterMs: 600000 })
assert.equal(transferred.record.ownerSessionId, 's2')
assert.ok(typeof transferred.notice === 'string')

/* --------------------------------------------------------------- human */
registry.markHuman('tab1')
assert.throws(
  () => registry.acquire({ tabId: 'tab1', sessionId: 's2', write: true }),
  error => error.code === 'TAB_HUMAN',
)
assert.deepEqual(registry.releaseIdleHumans(8000), [])
advance(8001)
assert.deepEqual(registry.releaseIdleHumans(8000), ['tab1'])
assert.equal(registry.get('tab1').state, 'free')

/* ------------------------------------------------------------ reuse rules */
const reusable = registry.findReusable({ url: 'https://b.com/y/', sessionId: 's2' })
assert.equal(reusable.record.id, 'tab2')
/* the tab was opened by s2 and nobody owns it yet: s2 sees it as its own */
assert.equal(reusable.reason, 'own')
assert.equal(registry.findReusable({ url: 'https://b.com/y', sessionId: 's1' }).reason, 'free')
registry.acquire({ tabId: 'tab2', sessionId: 's2', write: true })
assert.equal(registry.findReusable({ url: 'https://b.com/y', sessionId: 's2' }).reason, 'own')
assert.equal(registry.findReusable({ url: 'https://b.com/y', sessionId: 's9' }), null)
assert.equal(registry.findReusable({ url: 'https://b.com/y', sessionId: 's9', allowOther: true }).reason, 'other')

/* ----------------------------------------------------------------- quota */
registry.sync([
  { id: 'tab1', url: 'https://a.com/1', session: 's1' },
  { id: 'tab2', url: 'https://a.com/2', session: 's1' },
  { id: 'tab3', url: 'https://a.com/3', session: 's1' },
], { activeTabId: 'tab1' })
/* forget the ownership from the earlier scenarios; this block tests quota only */
for (const tab of registry.list()) registry.release(tab.id, '')
registry.get('tab2').lastUsedAt = 200
registry.get('tab3').lastUsedAt = 300
assert.equal(registry.pickVictim('s1', { keep: 'tab1' }).id, 'tab2')
assert.equal(registry.countOwned('s1'), 3)

/* ------------------------------------------------------- release/session */
registry.acquire({ tabId: 'tab3', sessionId: 's1', write: true })
assert.deepEqual(registry.release('tab3', 's1'), { released: true, owner: null })
assert.equal(registry.release('tab2', 's9').released, false)
registry.acquire({ tabId: 'tab1', sessionId: 's1', write: true })
assert.equal(registry.releaseSession('s1'), 1)
assert.equal(registry.get('tab1').ownerSessionId, null)

/* ------------------------------------------------------------- closed list */
registry.sync([], {})
assert.ok(registry.recentlyClosed.length >= 1)
assert.equal(registry.list().length, 0)
assert.equal(shortId('session-0123456789abcdef').length <= 10, true)

console.log('tab registry: all checks passed')
