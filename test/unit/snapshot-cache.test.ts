import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { type TestContext, test } from 'node:test'
import { dynamicFixture } from './daemon-fixture.ts'

async function setup(t: TestContext, fail?: string) {
  const { parent, post, request, dsl, actions } = await dynamicFixture(t)
  const { session, page } = parent
  const events = session as unknown as EventEmitter
  const calls: string[] = []
  const send = session.send.bind(session)
  Object.assign(session, {
    async send(method: string, params: never) {
      calls.push(method)
      if (fail === method) throw new Error('Unsupported domain')
      if (method.endsWith('.enable') || method.endsWith('.disable') || method === 'Page.bringToFront') return {}
      if (method === 'Runtime.evaluate') return { result: { type: 'number', value: 1 } }
      return send(method as 'Page.enable', params)
    },
  })
  await post('/tabs/parent/claim')
  const snapshot = (options = {}) => post('/tabs/parent/snapshot', options)
  const reads = () => calls.filter(m => m === 'Accessibility.getFullAXTree').length
  return { snapshot, calls, reads, events, page: page as unknown as EventEmitter, post, request, dsl, actions }
}

test('snapshot: invalid CSS is a sanitized client error; other CDP failures stay broker errors', async t => {
  const { parent, post, request } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const send = parent.session.send.bind(parent.session)
  for (const [message, status] of [
    ['DOM Error while querying', 400],
    ['Transport failed', 502],
  ] as const) {
    Object.assign(parent.session, {
      async send(method: string) {
        if (method === 'DOM.querySelectorAll') throw new Error(`${message}: private`)
        return send(method as 'Page.enable')
      },
    })
    const res = await request('/tabs/parent/snapshot', { selector: 'button:has-text("private")' })
    assert.equal(res.status, status)
    assert.deepEqual(await res.json(), { error: status === 400 ? 'Invalid CSS selector' : 'Broker operation failed' })
  }
})

test('snapshot: reuse one AX read across full and empty diff views, including clipped results', async t => {
  const { snapshot, reads, calls } = await setup(t)
  const view = { maxNodes: 1, verbose: true }
  const first = await snapshot(view)
  assert.equal(first.cacheHit, false)
  assert.ok(first.hidden)
  assert.deepEqual(await snapshot(view), { ...first, cacheHit: true })
  const diff = await snapshot({ ...view, diff: true })
  assert.equal(diff.epoch, first.epoch)
  assert.equal(diff.cacheHit, true)
  assert.equal(diff.text, '(no change)')
  assert.deepEqual([diff.added, diff.changed, diff.removed], [[], [], []])
  assert.equal(reads(), 1)
  for (const view of [{ query: 'Search' }, { selector: 'form' }, { maxLabelChars: 2 }, { compact: false }, {}]) {
    assert.equal((await snapshot(view)).cacheHit, false)
    const before = calls.length
    assert.equal((await snapshot(view)).cacheHit, true)
    assert.equal(calls.length, before)
  }
  assert.equal(reads(), 6)
})

test('snapshot: DOM, frame, AX and Playwright changes invalidate immediately, even during a read', async t => {
  const { snapshot, events, page, reads } = await setup(t)
  await snapshot()
  for (const event of [
    'DOM.documentUpdated',
    'DOM.attributeModified',
    'DOM.attributeRemoved',
    'DOM.characterDataModified',
    'DOM.childNodeInserted',
    'DOM.childNodeRemoved',
    'DOM.childNodeCountUpdated',
    'Page.frameNavigated',
    'Page.navigatedWithinDocument',
    'Page.frameAttached',
    'Page.frameDetached',
    'Accessibility.nodesUpdated',
    'Accessibility.loadComplete',
  ]) {
    assert.equal((await snapshot()).cacheHit, true)
    const prior = reads()
    events.emit(event)
    assert.equal((await snapshot()).cacheHit, false, event)
    assert.equal(reads(), prior + 1)
  }
  page.emit('frameattached')
  assert.equal((await snapshot()).cacheHit, false)
  const session = events as EventEmitter & { send(method: string): Promise<unknown> }
  const send = session.send.bind(session)
  session.send = async method => {
    const result = await send(method)
    if (method === 'Accessibility.getFullAXTree') events.emit('DOM.attributeModified')
    return result
  }
  await snapshot({ forceRefresh: true })
  assert.equal((await snapshot()).cacheHit, false)
})

test('snapshot: DSL, eval (including failure) and focus invalidate without CDP events', async t => {
  const { snapshot, post, request, dsl, actions, events } = await setup(t)
  await snapshot()
  for (const action of [
    () => dsl('t1 click e1'),
    () => dsl('t1 press Tab'),
    () => post('/tabs/parent/eval', { expression: '1' }),
    () => post('/tabs/parent/focus'),
  ]) {
    assert.equal((await snapshot()).cacheHit, true)
    await action()
    assert.equal((await snapshot()).cacheHit, false)
  }
  assert.deepEqual(actions, ['parent:1', 'parent:Tab'])
  const session = events as EventEmitter & { send(method: string): Promise<unknown> }
  const send = session.send.bind(session)
  session.send = async method => (method === 'Runtime.evaluate' ? { exceptionDetails: {} } : send(method))
  assert.equal((await request('/tabs/parent/eval', { expression: 'throw 1' })).status, 422)
  assert.equal((await snapshot()).cacheHit, false)
})

test('snapshot: forceRefresh renews the absolute TTL; hits never extend it', async t => {
  const { snapshot, request, reads } = await setup(t)
  let now = 0
  t.mock.method(performance, 'now', () => now)
  await snapshot()
  now = 2000
  assert.equal((await snapshot({ forceRefresh: true })).cacheHit, false)
  now = 4499
  assert.equal((await snapshot()).cacheHit, true)
  now++
  assert.equal((await snapshot()).cacheHit, false)
  assert.equal(reads(), 3)
  assert.equal((await request('/tabs/parent/snapshot', { forceRefresh: 'true' })).status, 400)
})

test('snapshot: failed domain activation disables reuse and removes partial listeners', async t => {
  const { snapshot, events, reads, calls } = await setup(t, 'Accessibility.enable')
  for (let i = 0; i < 3; i++) assert.equal((await snapshot()).cacheHit, false)
  assert.equal(reads(), 3)
  assert.equal(calls.filter(m => m === 'Accessibility.enable').length, 1)
  assert.equal(events.listenerCount('DOM.attributeModified'), 0)
})

test('snapshot: release clears listeners and baseline, CDP session close stops reuse', async t => {
  const { snapshot, events, page, post } = await setup(t)
  await snapshot()
  assert.equal(events.listenerCount('DOM.attributeModified'), 1)
  await post('/tabs/parent/release')
  assert.equal(events.listenerCount('DOM.attributeModified'), 0)
  assert.equal(page.listenerCount('frameattached'), 0)
  await post('/tabs/parent/claim')
  const next = await snapshot({ diff: true })
  assert.equal(next.cacheHit, false)
  assert.match(next.text, /Search/)
  events.emit('close')
  assert.equal(events.listenerCount('Accessibility.nodesUpdated'), 0)
  assert.equal(page.listenerCount('frameattached'), 0)
  assert.equal((await snapshot()).cacheHit, false)
})
