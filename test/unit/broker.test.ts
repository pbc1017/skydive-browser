import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { type TestContext, test } from 'node:test'
import { chromium } from 'playwright-core'
import { CdpBroker, type TabPage } from '../../src/broker/cdp.ts'
import { LeaseRequiredError, LockManager, TabLockedError } from '../../src/broker/lock-manager.ts'
import { createDaemon } from '../../src/daemon.ts'
import { defined } from '../defined.ts'
import { fakeTab } from './tab-fixture.ts'

test('lease: other agents cannot claim, renew, release or use a locked tab', () => {
  let now = 10
  const locks = new LockManager(() => now)
  locks.claim('a', 'alice', 100)
  now += 25
  for (const run of [
    () => locks.claim('a', 'bob', 100),
    () => locks.renew('a', 'bob', 100),
    () => locks.release('a', 'bob'),
    () => locks.assertOwner('a', 'bob'),
  ]) {
    assert.throws(run, (e: unknown) => e instanceof TabLockedError && e.ownerId === 'alice' && e.remainingTtlMs === 75)
  }
  assert.equal(locks.renew('a', 'alice', 200).expiresAt, 235)
  now = 235
  assert.throws(() => locks.renew('a', 'alice', 123), LeaseRequiredError)
  assert.deepEqual(locks.listByAgent('alice'), [])
  locks.claim('a', 'bob', 100)
  assert.equal(locks.release('a', 'bob'), true)
  assert.equal(locks.release('a', 'bob'), false)
  assert.throws(() => locks.claim('x', 'bob', 0), RangeError)
})

test('lease: multiple tabs, force release, release-all and expiry are independent', () => {
  let now = 0
  const locks = new LockManager(() => now)
  for (const tab of ['a', 'b', 'c']) locks.claim(tab, 'alice', 500)
  locks.claim('d', 'bob', 100)
  assert.equal(locks.listByAgent('alice').length, 3)
  locks.forceRelease('a')
  assert.equal(locks.releaseAllForAgent('alice'), 2)
  assert.equal(locks.listByAgent('bob').length, 1)
  now = 101
  assert.equal(locks.claim('d', 'alice', 300).expiresAt, 401)
  assert.equal(locks.listByAgent('bob').length, 0)
})

test('adapter: background creation uses the explicit context, exact target identity and a shared Playwright connection', async t => {
  const requests: unknown[] = []
  class Socket extends EventTarget {
    static OPEN = 1
    readyState = 1
    onmessage?: (event: { data: string }) => void
    constructor() {
      super()
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    send(message: string) {
      const { id, method, params } = JSON.parse(message)
      requests.push({ method, params })
      const result =
        method === 'Target.getTargets'
          ? { targetInfos: [] }
          : method === 'Target.createTarget'
            ? { targetId: 'created' }
            : { success: true }
      this.onmessage?.({ data: JSON.stringify({ id, result }) })
    }
    close() {}
  }
  function mockSocket() {
    return new Socket()
  }
  t.mock.method(globalThis, 'WebSocket', mockSocket)
  const detached: string[] = []
  const pages = ['unrelated', 'created'].map(targetId => ({
    once: () => {},
    isClosed: () => false,
    context: () => ({
      newCDPSession: async () =>
        Object.assign(new EventEmitter(), {
          send: async () => ({ targetInfo: { targetId } }),
          detach: async () => detached.push(targetId),
        }),
    }),
  }))
  const connect = t.mock.method(chromium, 'connectOverCDP', async () => ({
    on: () => {},
    isConnected: () => true,
    contexts: () => [{ pages: () => pages }],
    close: async () => {},
  }))
  const adapter = await CdpBroker.connect({
    cdpUrl: 'ws://fake.invalid',
    contextIds: { alpha: 'ctx-1', beta: 'ctx-2' },
  })
  try {
    const tab = await adapter.openTab('beta', 'about:blank')
    assert.equal(tab.page, pages[1])
    assert.equal(await adapter.getPageByTargetId('created'), tab)
    assert.deepEqual(detached, ['unrelated'])
    assert.equal(connect.mock.callCount(), 1)
    await adapter.closeTab(tab.tabId)
    assert.deepEqual(requests, [
      { method: 'Target.getTargets', params: {} },
      { method: 'Target.createTarget', params: { browserContextId: 'ctx-2', url: 'about:blank', background: true } },
      { method: 'Target.attachToTarget', params: { targetId: 'created', flatten: true } },
      { method: 'Target.closeTarget', params: { targetId: 'created' } },
    ])
  } finally {
    await adapter.disconnect()
  }
})

async function reconnectFixture(t: TestContext) {
  const ids = new Set(['tab', 'other'])
  const endpoints: string[] = []
  const requests: string[] = []
  const browsers: EventEmitter[] = []
  const tabs = new Map<string, TabPage>()
  let failure = ''
  let connected = true
  const fetchOriginal = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url: string | URL, init?: RequestInit) =>
    String(url) === 'http://cdp.invalid/json/version'
      ? Promise.resolve(Response.json({ webSocketDebuggerUrl: `ws://cdp.invalid/${endpoints.length}` }))
      : fetchOriginal(url, init),
  )
  class Socket extends EventTarget {
    readyState = 1
    onmessage?: (event: { data: string }) => void
    constructor(url: string) {
      super()
      endpoints.push(url)
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    send(raw: string) {
      const { id, method } = JSON.parse(raw)
      requests.push(method)
      const targetInfos = [...ids].map(targetId => ({
        targetId,
        type: 'page',
        title: '',
        url: '',
        browserContextId: 'ctx-2',
      }))
      const error = failure === method ? { message: 'Connection closed' } : undefined
      if (error) failure = ''
      this.onmessage?.({ data: JSON.stringify({ id, result: { targetInfos, targetId: 'tab', success: true }, error }) })
    }
    close() {
      this.readyState = 3
    }
  }
  function mockSocket(url: string) {
    return new Socket(url)
  }
  t.mock.method(globalThis, 'WebSocket', mockSocket)
  t.mock.method(chromium, 'connectOverCDP', async () => {
    connected = true
    tabs.clear()
    for (const tabId of ids) {
      const tab = { ...fakeTab(), tabId }
      const send = tab.session.send.bind(tab.session)
      Object.assign(tab.session, {
        send: async (method: string) =>
          method === 'Target.getTargetInfo' ? { targetInfo: { targetId: tabId } } : send(method as 'DOM.enable'),
        detach: async () => {},
      })
      Object.assign(tab.page, { context: () => ({ newCDPSession: async () => tab.session }) })
      tabs.set(tabId, tab)
    }
    const browser = Object.assign(new EventEmitter(), {
      isConnected: () => connected,
      contexts: () => [{ pages: () => [...tabs.values()].map(tab => tab.page) }],
    })
    browsers.push(browser)
    return browser
  })
  const adapter = await CdpBroker.connect({
    cdpUrl: 'http://cdp.invalid',
    contextIds: { alpha: 'ctx-1', beta: 'ctx-2' },
  })
  t.after(() => adapter.disconnect())
  return {
    adapter,
    ids,
    tabs,
    endpoints,
    browsers,
    requests,
    stale: () => {
      connected = false
    },
    fail: (method: string) => {
      failure = method
    },
  }
}

test('CDP: browser disconnect and silent isConnected=false both rediscover the rotated URL', async t => {
  const { adapter, browsers, endpoints, stale } = await reconnectFixture(t)
  const original = await adapter.getPageByTargetId('tab')
  defined(browsers[0]).emit('disconnected')
  assert.equal((await adapter.listTabs('beta')).length, 2)
  assert.notEqual(await adapter.getPageByTargetId('tab'), original)
  defined(browsers[0]).emit('disconnected')
  await adapter.profiles()
  assert.equal(endpoints.length, 2)
  stale()
  await adapter.listTabs()
  assert.deepEqual(
    endpoints,
    [0, 1, 2].map(n => `ws://cdp.invalid/${n}`),
  )
})

test('CDP: simultaneous lookups share one reconnect; retries are bounded to one', async t => {
  const { adapter, browsers, endpoints, fail } = await reconnectFixture(t)
  await adapter.getPageByTargetId('tab')
  defined(browsers[0]).emit('disconnected')
  await Promise.all([adapter.listTabs(), adapter.profiles(), adapter.getPageByTargetId('tab'), adapter.listTabs()])
  assert.equal(endpoints.length, 2)
  fail('Target.getTargets')
  assert.equal((await adapter.listTabs()).length, 2)
  assert.equal(endpoints.length, 3)
  let attempts = 0
  await assert.rejects(
    adapter.readTab('tab', async () => {
      attempts++
      throw new Error('Target page, context or browser has been closed')
    }),
    /closed/,
  )
  assert.equal(attempts, 2)
  assert.equal(endpoints.length, 4)
})

test('CDP: a missing page times out without borrowing another target or replaying creation', async t => {
  const { adapter, ids, requests } = await reconnectFixture(t)
  ids.delete('tab')
  let now = Date.now()
  t.mock.method(Date, 'now', () => (now += 16000))
  await assert.rejects(adapter.openTab('beta', 'about:blank'), { code: 'TAB_ATTACH_TIMEOUT' })
  assert.equal(requests.filter(method => method === 'Target.createTarget').length, 1)
  assert.equal(requests.filter(method => method === 'Target.closeTarget').length, 1)
})

test('CDP: after sleep even cached profiles probe an apparently open socket once', async t => {
  const { adapter, endpoints, fail, requests } = await reconnectFixture(t)
  await adapter.profiles()
  const wake = Date.now() + 3_600_000
  t.mock.method(Date, 'now', () => wake)
  fail('Target.getTargets')
  await Promise.all([adapter.profiles(), adapter.ensureConnected(), adapter.profiles()])
  assert.equal(endpoints.length, 2)
  assert.deepEqual(requests, ['Target.getTargets', 'Target.getTargets'])
})

test('CDP: retry the open preflight, never an ambiguous create or close', async t => {
  const { adapter, fail, requests, endpoints } = await reconnectFixture(t)
  fail('Target.getTargets')
  assert.equal((await adapter.openTab('beta', 'about:blank')).tabId, 'tab')
  assert.equal(endpoints.length, 2)
  requests.length = 0
  fail('Target.createTarget')
  await assert.rejects(adapter.openTab('beta', 'about:blank'), /Connection closed/)
  fail('Target.closeTarget')
  await assert.rejects(adapter.closeTab('tab'), /Connection closed/)
  await adapter.listTabs()
  assert.equal(endpoints.length, 4)
  for (const op of ['Target.createTarget', 'Target.closeTarget']) assert.equal(requests.filter(m => m === op).length, 1)
})

test('CDP: recover snapshots, dispose old watchers and logs, prune dead leases and never replay DSL', async t => {
  const { adapter, ids, tabs, browsers } = await reconnectFixture(t)
  const locks = new LockManager()
  const daemon = createDaemon(adapter, locks)
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  t.after(() => daemon.stop())
  const addr = daemon.server.address()
  assert.ok(addr && typeof addr === 'object')
  const post = (path: string, body = {}) =>
    fetch(`http://127.0.0.1:${addr.port}/${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'a', ...body }),
    })
  for (const id of ids) {
    assert.equal((await post(`tabs/${id}/claim`)).status, 200)
    assert.equal((await post(`tabs/${id}/snapshot`)).status, 200)
  }
  const original = [...tabs.values()]
  const lease = locks.assertOwner('tab', 'a')
  ids.delete('other')
  defined(browsers[0]).emit('disconnected')
  for (const tab of original) {
    const page = tab.page as unknown as EventEmitter
    for (const event of ['framenavigated', 'close', 'console', 'requestfailed', 'dialog', 'download'])
      assert.equal(page.listenerCount(event), 0)
    for (const event of ['Page.downloadWillBegin', 'Page.downloadProgress']) {
      assert.equal((tab.session as unknown as EventEmitter).listenerCount(event), 0)
    }
    page.emit('close')
  }
  assert.deepEqual(await (await post('tabs/tab/console')).json(), [])
  assert.equal(locks.assertOwner('tab', 'a'), lease)
  assert.throws(() => locks.assertOwner('other', 'a'), LeaseRequiredError)
  const next = await (await post('tabs/tab/snapshot')).json()
  assert.ok(next.epoch > 1)
  assert.doesNotMatch(next.text, /\be1\b/)
  const stale = defined(tabs.get('tab'))
  Object.assign(stale.session, {
    send: async () => {
      throw new Error('Session closed')
    },
  })
  assert.equal((await post('tabs/tab/snapshot')).status, 200)
  assert.notEqual(tabs.get('tab'), stale)
  let pressed = 0
  Object.assign(defined(tabs.get('tab')).page, {
    keyboard: {
      press: async () => {
        pressed++
        throw new Error('ECONNRESET')
      },
    },
  })
  const interrupted = await post('dsl', { dsl: 't1 press Tab' })
  assert.equal(interrupted.status, 502)
  assert.equal((await interrupted.json()).code, 'CDP_DISCONNECTED')
  assert.equal(pressed, 1)
  assert.equal((await post('tabs/tab/snapshot')).status, 200)
  assert.equal((await post('tabs/tab/release')).status, 200)
})
