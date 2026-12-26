import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { TabOpenerError, type TabPage } from '../../src/broker/cdp.ts'
import { LeaseRequiredError } from '../../src/broker/lock-manager.ts'
import { parseLine } from '../../src/engine/dsl-parser.ts'
import type { StreamingProvider } from '../../src/engine/providers.ts'
import { StreamOperator } from '../../src/engine/stream-operator.ts'
import { defined } from '../defined.ts'
import { dynamicFixture } from './daemon-fixture.ts'
import { engineTabs, fakeRequest, options } from './tab-fixture.ts'

const navigationUrl = 'https://example.org/authorize?secret=123#private'

test('tab_open and DSL expose opener uncertainty without replaying creation', async t => {
  const open = t.mock.fn(() => {
    throw new TabOpenerError()
  })
  const { request } = await dynamicFixture(t, [], open)
  for (const res of [
    await request('/tabs/open', { url: navigationUrl }),
    await request('/dsl', { dsl: `open beta ${navigationUrl}` }),
  ]) {
    assert.equal(res.status, 502)
    assert.deepEqual(await res.json(), { code: 'TAB_OPENER_FAILED', error: new TabOpenerError().message })
  }
  assert.equal(open.mock.callCount(), 2)
})

test('a timeout after commit waits for readiness without replaying or accepting an old or unreachable page', async t => {
  for (const mode of ['ready', 'old', 'unreachable', 'slow']) {
    let current = mode === 'old' ? navigationUrl : 'about:blank'
    const timeout = Object.assign(new Error(navigationUrl), { name: 'TimeoutError' })
    const goto = t.mock.fn(async () => {
      current = navigationUrl
      throw timeout
    })
    const waitForLoadState = t.mock.fn(async () => {
      if (mode === 'slow') throw timeout
    })
    const { request, closed } = await dynamicFixture(t, [], tab => {
      Object.assign(tab.page, { url: () => current, goto, waitForLoadState })
      const send = tab.session.send.bind(tab.session)
      Object.assign(tab.session, {
        async send(method: string) {
          if (method === 'Page.getFrameTree')
            return {
              frameTree: { frame: { url: current, unreachableUrl: mode === 'unreachable' ? current : undefined } },
            }
          if (method === 'DOM.getDocument') return { root: { documentURL: current } }
          return send(method as 'Page.enable')
        },
      })
    })
    const res = await request('/tabs/open', { url: navigationUrl, waitUntil: 'load' })
    assert.equal(res.status, mode === 'ready' ? 200 : 502)
    assert.doesNotMatch(await res.text(), /secret/)
    assert.equal(closed.length, mode === 'ready' ? 0 : 1)
    assert.equal(goto.mock.callCount(), 1)
    assert.equal(waitForLoadState.mock.callCount(), mode === 'ready' || mode === 'slow' ? 1 : 0)
  }
})

function navigationMock(tab: TabPage, outcome: 'commit' | 'recover' | 'blank' | 'timeout' | 'settle') {
  const calls: unknown[] = []
  let url = ''
  const send = tab.session.send.bind(tab.session)
  Object.assign(tab.session, {
    async send(method: string) {
      if (method === 'Page.getFrameTree') {
        const frame = { id: 'root', url }
        if (outcome === 'settle') url = navigationUrl
        return { frameTree: { frame } }
      }
      if (method === 'DOM.getDocument') return { root: { nodeId: 1, documentURL: url } }
      return send(method as 'Page.enable')
    },
  })
  Object.assign(tab.page, {
    async goto(target: string, options: unknown) {
      calls.push([target, options])
      if (outcome === 'commit' || (outcome === 'recover' && calls.length === 2)) url = target
      else {
        const events = tab.page as unknown as EventEmitter
        events.emit('requestfailed', fakeRequest('/failed'))
        events.emit('response', { request: () => fakeRequest('/status'), status: () => 503 })
        if (outcome === 'timeout') throw new Error(`Timeout: ${target}`)
      }
    },
  })
  return calls
}

test('tab_open: intentional blank, committed and late commits never retry', async t => {
  for (const outcome of ['commit', 'settle', 'blank'] as const) {
    let calls: unknown[] = []
    const { post } = await dynamicFixture(t, [], tab => {
      calls = navigationMock(tab, outcome)
    })
    const url = outcome === 'blank' ? 'about:blank' : navigationUrl
    const lease = await post('/tabs/open', { profile: 'beta', url })
    assert.ok(!('recovered' in lease))
    assert.equal(calls.length, outcome === 'blank' ? 0 : 1)
  }
})

test('tab_open waits for the requested load state after a failed goto commits late without retrying', async t => {
  for (const waitUntil of ['commit', 'domcontentloaded', 'load']) {
    const goto = t.mock.fn(async () => {
      throw new Error('Navigation timed out')
    })
    const waitForLoadState = t.mock.fn(async (_state: string, _options: unknown) => {})
    const { post } = await dynamicFixture(t, [], tab => {
      navigationMock(tab, 'settle')
      Object.assign(tab.page, { goto, waitForLoadState })
    })
    const lease = await post('/tabs/open', { url: navigationUrl, waitUntil })
    assert.equal(lease.recovered, undefined)
    assert.equal(goto.mock.callCount(), 1)
    assert.deepEqual(
      waitForLoadState.mock.calls.map(call => call.arguments),
      waitUntil === 'commit' ? [] : [[waitUntil, { timeout: 8000 }]],
    )
  }
})

test('tab_open: a blank documentURL is sufficient unless Chrome reports an unreachable URL', async t => {
  for (const unreachable of [true, false]) {
    let attempts = 0
    const { post } = await dynamicFixture(t, [], tab => {
      Object.assign(tab.page, {
        goto: async () => {
          attempts++
        },
      })
      Object.assign(tab.session, {
        async send(method: string) {
          if (method === 'Page.getFrameTree')
            return {
              frameTree: {
                frame: {
                  url: navigationUrl,
                  unreachableUrl: unreachable ? navigationUrl : undefined,
                },
              },
            }
          assert.equal(method, 'DOM.getDocument')
          return { root: { documentURL: attempts === 1 ? 'about:blank' : navigationUrl } }
        },
      })
    })
    const lease = await post('/tabs/open', { profile: 'beta', url: navigationUrl })
    assert.equal(attempts, unreachable ? 1 : 2)
    assert.equal(lease.recovered, unreachable ? undefined : true)
  }
})

test('tab_open preserves the selected waitUntil through recovery', async t => {
  for (const waitUntil of ['domcontentloaded', 'load']) {
    let calls: unknown[] = []
    const { post, request } = await dynamicFixture(t, [], tab => {
      calls = navigationMock(tab, 'recover')
    })
    assert.equal((await request('/tabs/open', { url: navigationUrl, waitUntil: 'networkidle' })).status, 400)
    assert.equal((await post('/tabs/open', { url: navigationUrl, waitUntil })).recovered, true)
    assert.deepEqual(calls, [
      [navigationUrl, { waitUntil, timeout: 15000 }],
      [navigationUrl, { waitUntil, timeout: 8000 }],
    ])
  }
})

test('tab_open, dynamic open and goto recover a blank main frame exactly once', async t => {
  for (const op of ['tab_open', 'open', 'goto']) {
    let calls: unknown[] = []
    const { post, parent } = await dynamicFixture(t, [], tab => {
      calls = navigationMock(tab, 'recover')
    })
    if (op === 'goto') {
      await post('/tabs/parent/claim')
      calls = navigationMock(parent, 'recover')
    }
    const result =
      op === 'tab_open'
        ? await post('/tabs/open', { profile: 'beta', url: navigationUrl })
        : (await post('/dsl', { compact: true, dsl: `${op === 'goto' ? 't1 goto' : 'open beta'} ${navigationUrl}` }))
            .results[0]
    assert.equal(result.recovered, true)
    assert.equal(calls.length, 2)
    assert.deepEqual(calls[1], [
      navigationUrl,
      {
        waitUntil: op === 'tab_open' ? 'commit' : 'domcontentloaded',
        timeout: 8000,
        ...(op === 'goto' && { signal: defined(parent.events).navigationSignal }),
      },
    ])
  }
})

test('persistent blank and timeout return sanitized network failures and release new tabs', async t => {
  for (const outcome of ['blank', 'timeout'] as const) {
    let calls: unknown[] = []
    const { request, closed, locks } = await dynamicFixture(t, [], tab => {
      calls = navigationMock(tab, outcome)
    })
    const response = await request('/tabs/open', { profile: 'beta', url: navigationUrl })
    assert.equal(response.status, 502)
    const body = await response.json()
    assert.equal(body.code, 'UNCOMMITTED_NAVIGATION')
    assert.match(body.error, /https:\/\/example.org\/authorize/)
    assert.match(body.error, /\/failed net::ERR_FAILED/)
    assert.match(body.error, /\/status 503/)
    assert.doesNotMatch(JSON.stringify(body), /secret|private|123|[?#]/)
    assert.equal(calls.length, 2)
    assert.deepEqual(closed, ['beta'])
    assert.throws(() => locks.assertOwner('beta', 'a'), LeaseRequiredError)
  }
})

test('DSL navigation failure closes only newly created tabs and preserves borrowed leases', async t => {
  for (const open of [true, false]) {
    const { request, post, parent, locks, closed } = await dynamicFixture(t, [], tab => navigationMock(tab, 'blank'))
    if (!open) {
      await post('/tabs/parent/claim')
      navigationMock(parent, 'blank')
    }
    const res = await request('/dsl', { dsl: `${open ? 'open beta' : 't1 goto'} ${navigationUrl}` })
    assert.equal(res.status, 502)
    assert.equal((await res.json()).code, 'UNCOMMITTED_NAVIGATION')
    assert.deepEqual(closed, open ? ['beta'] : [])
    if (open) assert.throws(() => locks.assertOwner('beta', 'a'), LeaseRequiredError)
    else assert.equal(locks.assertOwner('parent', 'a').agentId, 'a')
  }
})

test('popup: recover direct GET only, never replay a POST form or its redirect', async t => {
  for (const method of ['GET', 'POST', 'redirect']) {
    const { post, child } = await dynamicFixture(t, ['t1 click e6\n', 'done ok'])
    const calls = navigationMock(child, 'commit')
    const frame = {}
    Object.assign(child.page, {
      mainFrame: () => frame,
      requests: async () => [
        {
          isNavigationRequest: () => true,
          frame: () => frame,
          method: () => (method === 'POST' ? 'POST' : 'GET'),
          redirectedFrom: () => (method === 'redirect' ? {} : null),
          url: () => navigationUrl,
        },
      ],
    })
    await post('/tabs/parent/claim')
    const result = await post('/stream', { task: 'open details' })
    assert.equal(result.recovered, method === 'GET' ? true : undefined)
    assert.equal(calls.length, method === 'GET' ? 1 : 0)
  }
})

test('dynamic DSL: open from zero leases, stable aliases after close and refusal to close borrowed tabs', async t => {
  assert.deepEqual(parseLine('open beta https://example.org'), {
    action: 'open',
    profile: 'beta',
    url: 'https://example.org',
  })
  assert.deepEqual(parseLine('t2@v5 close'), { action: 'close', tab: 't2', epoch: 5 })
  for (const bad of [
    'open bad.name https://a',
    'open alpha file:///a',
    'open alpha https://user:pass@example.org',
    't1 close all',
  ]) {
    assert.throws(() => parseLine(bad), SyntaxError)
  }
  const { post, dsl, locks, closed } = await dynamicFixture(t)
  const created = await dsl(
    'open alpha https://example.org\nt1 snapshot\nopen beta http://example.org\nt1 close\nt2 snapshot',
  )
  assert.equal(created.status, 'done')
  assert.deepEqual(created.aliases, { t2: 'beta' })
  assert.equal(created.results[4].tab, 't2')
  assert.equal(locks.assertOwner('beta', 'a').agentId, 'a')
  assert.equal((await dsl('t1 close')).status, 'done')
  await post('/tabs/parent/claim')
  assert.equal((await dsl('t1 close')).results[0].code, 'NOT_OWNED')
  assert.deepEqual(closed, ['alpha', 'beta'])
})

test('popup: auto-lease, next-turn observation, watcher and listener cleanup, then owned close', async t => {
  const { post, dsl, parent, child, locks, live, closed } = await dynamicFixture(t, [
    't1 click e6\n',
    't2 snapshot OK',
    'done ok',
  ])
  await post('/tabs/parent/claim')
  const result = await post('/stream', { task: 'open details' })
  assert.equal(result.status, 'done')
  assert.deepEqual(result.aliases, { t1: 'parent', t2: 'child' })
  assert.match(defined(live.observations[1]).text, /TAB t2 v1 .*\ne1 button "OK"/)
  assert.equal(result.results[1].tabId, 'child')
  assert.equal(locks.assertOwner('child', 'a').agentId, 'a')
  for (const tab of [parent, child]) assert.equal((tab.page as unknown as EventEmitter).listenerCount('popup'), 0)
  Object.assign(child.page.mainFrame(), { url: () => 'https://example.org/child' })
  ;(child.page as unknown as EventEmitter).emit('framenavigated', child.page.mainFrame())
  assert.equal((await dsl('t2 snapshot')).results[0].epoch, 2)
  assert.equal((await dsl('t2 close')).status, 'done')
  assert.deepEqual(closed, ['child'])
})

test('popup: abort removes both page listeners and scoped target discovery callbacks', async () => {
  const tabs = engineTabs('A', 'B')
  const started = Promise.withResolvers<void>()
  const watched = new Set<string>()
  const op = new StreamOperator(tabs, {
    async *stream(_, { signal } = {}) {
      started.resolve()
      await delay(10000, undefined, { signal })
      yield { seq: 0, text: 'done late' }
    },
  } satisfies StreamingProvider)
  const run = op.run('wait', {
    ...options,
    operations: {
      open: async () => assert.fail(),
      close: async () => assert.fail(),
      popup: async () => assert.fail(),
      watch: async id => {
        watched.add(id)
        return () => {
          watched.delete(id)
        }
      },
    },
  })
  await started.promise
  assert.equal(watched.size, 2)
  op.abort()
  await assert.rejects(run, { name: 'AbortError' })
  assert.equal(watched.size, 0)
  for (const { tab } of tabs.values()) assert.equal((tab.page as unknown as EventEmitter).listenerCount('popup'), 0)
})
