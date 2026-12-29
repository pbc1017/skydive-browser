import assert from 'node:assert/strict'
import { once } from 'node:events'
import { type TestContext, test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { LockManager } from '../../src/broker/lock-manager.ts'
import { tidyTabs } from '../../src/broker/tab-tidy.ts'
import { createDaemon } from '../../src/daemon.ts'
import { isolatedEnv } from './daemon-fixture.ts'
import { fakeTab } from './tab-fixture.ts'

const tab = (tabId: string, url = 'about:blank', title = '', profile = 'alpha') => ({ tabId, url, title, profile })
const secret = 'https://example.org/page?token=private'
const local = 'http://localhost:1234'

test('preview and apply use full URL, profile and confirmed local refusal; output contains counts only', async () => {
  let tabs = [
    tab('first', secret),
    tab('copy', secret),
    tab('different', `${secret}2`),
    tab('other', secret, '', 'beta'),
    tab('blank'),
    tab('dead', local),
    tab('live', 'http://127.0.0.1:4321'),
    tab('callback', `${local}/callback?code=private`, '인증 완료'),
    tab('oauth', 'https://example.org/oauth2callback/', 'Sign-in successful'),
    tab('device', 'https://github.com/login/device/success'),
    tab('error', 'https://example.org/callback?error=1', 'Login complete'),
    tab('failed', 'https://example.org/callback#denied', 'Authentication succeeded'),
    tab('pending', 'https://example.org/callback'),
    tab('file', 'file:///test'),
    tab('file2', 'file:///test'),
  ]
  const closed: string[] = []
  const context = {
    list: async () => tabs,
    close: async (id: string) => {
      closed.push(id)
      tabs = tabs.filter(t => t.tabId !== id)
    },
    protectedTab: () => false,
    probe: async (url: URL) => url.port === '1234',
  }
  const preview = await tidyTabs(context, { profile: 'alpha' })
  assert.equal(preview.profiles.length, 1)
  assert.equal(JSON.stringify(preview).includes('private'), false)
  assert.deepEqual(preview.profiles[0]?.candidates, {
    'exact-duplicate': 1,
    blank: 1,
    'dead-local': 1,
    'auth-callback': 3,
  })
  assert.equal(preview.profiles[0]?.after, 14)
  assert.deepEqual(closed, [])
  assert.equal((await tidyTabs(context, { keepDeadLocal: true })).profiles[0]?.candidates['dead-local'], 0)
  const result = await tidyTabs(context, { apply: true })
  assert.deepEqual(closed, ['copy', 'blank', 'dead', 'callback', 'oauth', 'device'])
  assert.deepEqual(result.profiles[0]?.closed, preview.profiles[0]?.candidates)
  assert.equal(result.profiles[0]?.after, 8)
  assert.equal(result.profiles[1]?.after, 1)
})

test('preserves protected copy and rechecks navigation, keeper, port and new reservations', async () => {
  const initial = [
    tab('first', secret),
    tab('leased', secret),
    tab('navigate'),
    tab('reserve'),
    tab('dead', local),
    tab('keep', `${secret}a`),
    tab('copy', `${secret}a`),
  ]
  let reads = 0
  let probes = 0
  const closed: string[] = []
  await tidyTabs(
    {
      list: async () =>
        ++reads === 1
          ? initial
          : initial
              .filter(t => t.tabId !== 'keep' && !closed.includes(t.tabId))
              .map(t => (t.tabId === 'navigate' ? tab('navigate', secret) : t)),
      protectedTab: id => id === 'leased' || (id === 'reserve' && reads >= 4),
      probe: async () => ++probes === 1,
      close: async id => {
        closed.push(id)
      },
    },
    { apply: true },
  )
  assert.deepEqual(closed, ['first'])
})

async function fixture(t: TestContext, tidyIntervalMs?: number) {
  const locks = new LockManager()
  const closed: string[] = []
  const state = {
    tabs: [tab('blank')],
    list: async (): Promise<ReturnType<typeof tab>[]> => state.tabs,
    lookup: async (id: string) => ({ ...fakeTab(), tabId: id }),
  }
  const daemon = createDaemon(
    {
      profiles: async () => ({ alpha: 'ctx' }),
      listTabs: async () => state.tabs,
      listTidyTabs: () => state.list(),
      getPageByTargetId: id => state.lookup(id),
      openTab: async () => {
        throw new Error()
      },
      closeTab: async id => {
        closed.push(id)
        state.tabs = state.tabs.filter(t => t.tabId !== id)
      },
    },
    locks,
    undefined,
    undefined,
    undefined,
    { tidyIntervalMs },
  )
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  t.after(() => daemon.stop())
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const post = (path: string, body: object) =>
    fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  return { state, locks, closed, post }
}

test('HTTP tidy skips leased, claiming and running tabs including after lease release', async t => {
  const { state, locks, closed, post } = await fixture(t, 0)
  state.tabs = [tab('blank'), tab('busy'), tab('run', secret), tab('leased', secret), tab('local', local)]
  locks.claim('leased', 'a', 60000)
  locks.claim('local', 'a', 60000)
  locks.claim('run', 'a', 60000)
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const lookup = state.lookup
  let count = 0
  state.lookup = async id => {
    if (++count === 2) started.resolve()
    await gate.promise
    return lookup(id)
  }
  const claim = post('/tabs/busy/claim', { agentId: 'a' })
  const run = post('/tabs/run/focus', { agentId: 'a' })
  await started.promise
  locks.forceRelease('run')
  try {
    assert.equal((await post('/tabs/tidy', { apply: 'true' })).status, 400)
    assert.equal((await post('/tabs/tidy', {})).status, 200)
    assert.deepEqual(closed, [])
    const result = await (await post('/tabs/tidy', { apply: true })).json()
    assert.equal(result.profiles[0].closed.blank, 1)
    assert.deepEqual(closed, ['blank'])
  } finally {
    gate.resolve()
    await Promise.all([claim, run])
  }
})

test('ticks skip overlap, reset on failure and require consecutive blank scans', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { state, closed, post } = await fixture(t, 100)
  const tick = async () => {
    t.mock.timers.tick(100)
    await setImmediate()
  }
  const gate = Promise.withResolvers<void>()
  let scans = 0
  state.list = async () => {
    scans++
    await gate.promise
    return state.tabs
  }
  await tick()
  await tick()
  assert.equal(scans, 1)
  gate.resolve()
  await setImmediate()
  state.list = async () => {
    throw new Error('offline')
  }
  await tick()
  state.list = async () => state.tabs
  await post('/tabs/tidy', {})
  await tick()
  assert.deepEqual(closed, [])
  await tick()
  assert.deepEqual(closed, ['blank'])
})

test('zero interval disables background scans', async t => {
  isolatedEnv(t)
  process.env.SKYDIVE_BROWSER_TIDY_INTERVAL_MS = '0'
  t.mock.timers.enable({ apis: ['setInterval'] })
  const { state } = await fixture(t)
  let scans = 0
  state.list = async () => {
    scans++
    return state.tabs
  }
  t.mock.timers.tick(3_600_000)
  await setImmediate()
  assert.equal(scans, 0)
})
