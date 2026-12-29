import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { TabRouter } from '../../src/engine/tab-router.ts'
import { EpochWatcher } from '../../src/guard/epoch-watcher.ts'
import { takeSnapshot } from '../../src/observation/ax-snapshot.ts'
import type { EpochEvent } from '../../src/types.ts'
import { defined } from '../defined.ts'
import { engineTabs, fakeTab, options } from './tab-fixture.ts'

test('epoch: main-frame path changes and explicit checkpoints increment the version', () => {
  const { page } = fakeTab()
  const events = page as unknown as EventEmitter
  const watcher = new EpochWatcher('tab')
  const reasons: EpochEvent['reason'][] = []
  watcher.on('epoch', event => reasons.push(event.reason))
  watcher.start(page)
  events.emit('framenavigated', { url: () => 'https://frame.invalid/' })
  events.emit('framenavigated', page.mainFrame())
  events.emit('load')
  assert.equal(watcher.epoch, 1)
  Object.assign(page.mainFrame(), { url: () => 'https://example.org/next' })
  events.emit('framenavigated', page.mainFrame())
  events.emit('framenavigated', page.mainFrame())
  assert.equal(watcher.epoch, 2)
  watcher.checkpoint()
  watcher.stop()
  assert.equal(events.listenerCount('framenavigated'), 0)
  assert.deepEqual(reasons, ['framenavigated', 'checkpoint'])
})

test('TabRouter: FIFO within target, overlapping intervals across targets, global OS action lock', async () => {
  const tabs = engineTabs('A', 'B')
  let inFlight = 0
  let peak = 0
  const order: string[] = []
  for (const [id, { tab }] of tabs)
    Object.assign(tab.page, {
      async waitForSelector(selector: string) {
        order.push(id + selector)
        peak = Math.max(peak, ++inFlight)
        await delay(25)
        order.push(`${id + selector}end`)
        inFlight--
      },
    })
  const router = new TabRouter(tabs, options)
  router.enqueue({ action: 'wait', tab: 't1', selector: '1' })
  router.enqueue({ action: 'wait', tab: 'A', selector: '2' })
  router.enqueue({ action: 'wait', tab: 'B', selector: '3' })
  const start = performance.now()
  await router.drain()
  assert.ok(performance.now() - start >= 45)
  assert.equal(peak, 2)
  assert.ok(order.indexOf('B3') < order.indexOf('A1end'))
  assert.ok(order.indexOf('A2') > order.indexOf('A1end'))
  peak = 0
  await Promise.all(
    ['A', 'B'].map(tab => new TabRouter(tabs, options).enqueue({ action: 'wait', tab, selector: '4', shared: true })),
  )
  assert.equal(peak, 1)
  assert.throws(() => router.enqueue({ tab: 'other', action: 'snapshot' }))
})

test('TabRouter: fixed overflow in an attached desktop tab clears emulation without replaying clicks', async () => {
  for (const [message, expected] of [
    ['', undefined],
    ['element is outside of the viewport', 'OUT_OF_BOUNDS'],
    ['Timeout exceeded', 'ACTION_TIMEOUT'],
  ] as const) {
    const tabs = engineTabs('A')
    const { tab, registry, watcher } = defined(tabs.get('A'))
    await takeSnapshot(tab.session, registry, watcher.epoch)
    const calls: string[] = []
    const send = tab.session.send.bind(tab.session)
    Object.assign(tab.session, {
      async send(method: string, params: { width?: number }) {
        if (method === 'Runtime.callFunctionOn') return { result: { value: true } }
        if (method.startsWith('Emulation.')) {
          calls.push(method)
          if (method === 'Emulation.setDeviceMetricsOverride') assert.equal(params.width, 1640)
          return {}
        }
        return send(method as 'Page.enable')
      },
    })
    Object.assign(tab.page, {
      viewportSize: () => null,
      locator: () => ({
        boundingBox: async () => ({ x: 1600, y: 0, width: 40, height: 20 }),
        scrollIntoViewIfNeeded: async () => calls.push('scroll'),
        isEnabled: async () => true,
        count: async () => 1,
        async click() {
          calls.push('click')
          if (message) throw Object.assign(new Error(message), { name: 'TimeoutError' })
        },
      }),
    })
    const result = await new TabRouter(tabs, options).enqueue({ tab: 'A', action: 'click', ref: 'e2' })
    assert.equal(result.code, expected)
    assert.deepEqual(calls, [
      'scroll',
      'Emulation.setDeviceMetricsOverride',
      'click',
      'Emulation.clearDeviceMetricsOverride',
    ])
  }
})

test('TabRouter: clicks preserve queued commands for HTTP query/hash changes only', async () => {
  const base = 'https://example.org/dashboard'
  for (const [initial, next, drops] of [
    [base, `${base}?from=now-1h&to=now`, false],
    [base, `${base}#section`, false],
    [base, 'https://EXAMPLE.org:443/./dashboard?q=1#section', false],
    [base, `${base}/next`, true],
    [base, 'https://other.example.org/dashboard', true],
    ['about:blank', 'about:blank#section', true],
  ] as const) {
    const tabs = engineTabs('A')
    const {
      tab: { page, session },
      watcher,
      registry,
    } = defined(tabs.get('A'))
    let url: string = initial
    const frame = page.mainFrame()
    Object.assign(frame, { url: () => url })
    Object.assign(page, {
      url: frame.url,
      evaluateHandle: async () => ({ evaluate: async () => ({ moved: true }), dispose: async () => {} }),
      locator: () => ({
        boundingBox: async () => null,
        async click() {
          url = next
          ;(page as unknown as EventEmitter).emit('framenavigated', frame)
        },
      }),
    })
    const send = session.send.bind(session)
    Object.assign(session, {
      async send(method: string) {
        if (method === 'Runtime.callFunctionOn') return { result: { objectId: 'pin' } }
        if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } }
        if (method === 'Input.dispatchMouseEvent') return {}
        return send(method as 'Page.enable')
      },
    })
    watcher.start(page)
    await takeSnapshot(session, registry, watcher.epoch)
    const router = new TabRouter(tabs, options)
    router.enqueue({ tab: 'A', action: 'click', ref: 'e2' })
    router.enqueue({ tab: 'A', action: 'scroll', direction: 'down', px: 200 })
    router.enqueue({ tab: 'A', action: 'check_layout' })
    const rows = await router.drain()
    watcher.stop()
    assert.equal(rows[0]?.effect, 'changed', next)
    assert.equal(watcher.epoch, drops ? 2 : 1, next)
    const code = drops ? 'DROPPED' : undefined
    assert.deepEqual(
      rows.map(row => row.code),
      [undefined, code, code],
      next,
    )
    if (!drops) assert.deepEqual(rows[2]?.value, { horizontalOverflow: 12 })
  }
})

test('TabRouter: lease loss during failure observation is handled before slow pin cleanup', async () => {
  const tabs = engineTabs('A')
  const { tab, registry, watcher } = defined(tabs.get('A'))
  await takeSnapshot(tab.session, registry, watcher.epoch)
  const send = tab.session.send.bind(tab.session)
  const order: string[] = []
  Object.assign(tab.session, {
    async send(method: string) {
      if (method === 'Runtime.releaseObject') {
        order.push('cleanup')
        await delay(5)
      }
      return send(method as 'Page.enable')
    },
  })
  let checks = 0
  const router = new TabRouter(tabs, {
    ...options,
    assertOwner() {
      if (++checks > 1) {
        order.push('expired')
        throw new Error('Lease expired')
      }
    },
  })
  router.enqueue({ tab: 'A', action: 'click', ref: 'e2' })
  await assert.rejects(router.drain(), /Lease expired/)
  assert.deepEqual(order, ['expired', 'cleanup'])
})

test('TabRouter: stale epochs and missing refs drop only the affected FIFO', async () => {
  const tabs = engineTabs('A', 'B', 'C')
  const router = new TabRouter(tabs, options)
  router.enqueue({ tab: 'A', action: 'click', epoch: 2, ref: 'e1' })
  router.enqueue({ tab: 'A', action: 'snapshot' })
  router.enqueue({ tab: 'B', action: 'snapshot' })
  router.enqueue({ tab: 'C', action: 'click', ref: 'e1' })
  const rows = await router.drain()
  assert.deepEqual(
    rows.map(r => r.code),
    ['STALE_EPOCH', 'DROPPED', undefined, 'AMBIGUOUS_OR_MISSING'],
  )
  assert.match(defined(rows[3]?.diff), /Search/)
  assert.equal(router.metrics.commandsExecuted, 1)
  assert.equal(router.metrics.staleDrops, 2)
})
