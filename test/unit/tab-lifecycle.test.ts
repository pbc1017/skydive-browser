import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { type TestContext, test } from 'node:test'
import { dynamicFixture, isolatedEnv } from './daemon-fixture.ts'

async function fixture(t: TestContext, idleCloseMs?: number, keepOpenCloseMs?: number) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const pages = new Map<string, EventEmitter>()
  const api = await dynamicFixture(t, [], tab => pages.set(tab.tabId, tab.page as unknown as EventEmitter), undefined, {
    idleCloseMs,
    keepOpenCloseMs,
    tidyIntervalMs: 0,
  })
  const open = (profile: string, keepOpen = false) =>
    api.post('/tabs/open', { profile, url: 'about:blank', ttlMs: 100, ...(keepOpen && { keepOpen }) })
  return { ...api, open, pages }
}

test('reclaim during grace preserves close rights and cancels the old deadline', async t => {
  const { open, post, closed, locks } = await fixture(t, 200)
  await open('temp')
  t.mock.timers.tick(100)
  assert.deepEqual(locks.listByAgent('a'), [])
  await post('/tabs/temp/claim')
  t.mock.timers.tick(200)
  assert.deepEqual(closed, [])
  assert.deepEqual(await post('/tabs/temp/close'), { closed: true })
  assert.deepEqual(closed, ['temp'])
})

test('temporary tabs close once after expiry plus the default five-minute grace', async t => {
  isolatedEnv(t)
  delete process.env.SKYDIVE_BROWSER_IDLE_CLOSE_MS
  const { open, closed, post, pages } = await fixture(t)
  await open('temp')
  await open('external')
  t.mock.timers.tick(100)
  pages.get('external')?.emit('close')
  t.mock.timers.tick(299_999)
  assert.deepEqual(closed, [])
  t.mock.timers.tick(1)
  assert.deepEqual(closed, ['temp'])
  await post('/agents/a/release-all')
  assert.deepEqual(closed, ['temp'])
})

test('kept, focused and released tabs close only after 24 hours unleased; borrowed tabs stay open', async t => {
  isolatedEnv(t)
  delete process.env.SKYDIVE_BROWSER_KEEP_OPEN_CLOSE_MS
  const { open, post, closed } = await fixture(t, 300_000)
  await open('kept', true)
  await open('focused')
  await post('/tabs/focused/focus')
  await open('released')
  await post('/tabs/released/release')
  await post('/tabs/parent/claim', { ttlMs: 100 })
  t.mock.timers.tick(100)
  t.mock.timers.tick(300_000)
  await post('/agents/a/release-all')
  assert.deepEqual(closed, [])
  await open('active', true)
  await open('front')
  await post('/tabs/front/focus')
  await post('/tabs/parent/claim')
  await post('/agents/a/release-all')
  assert.deepEqual(closed, [])
  t.mock.timers.tick(86_400_000 - 300_100 - 1)
  assert.deepEqual(closed, [])
  t.mock.timers.tick(1)
  assert.deepEqual(closed, ['released'])
  t.mock.timers.tick(100)
  assert.deepEqual(closed.sort(), ['focused', 'kept', 'released'])
  t.mock.timers.tick(300_000)
  assert.deepEqual(closed.sort(), ['active', 'focused', 'front', 'kept', 'released'])
})

test('reclaim cancels the kept timer and the next release starts a full grace period', async t => {
  const { open, post, closed } = await fixture(t, 200, 1000)
  await open('mine')
  await post('/tabs/mine/release')
  t.mock.timers.tick(500)
  await post('/tabs/mine/claim')
  t.mock.timers.tick(600)
  assert.deepEqual(closed, [])
  await post('/agents/a/release-all')
  t.mock.timers.tick(999)
  assert.deepEqual(closed, [])
  t.mock.timers.tick(1)
  assert.deepEqual(closed, ['mine'])
})

test('another agent or external close ends kept tab tracking', async t => {
  const { open, post, closed, pages } = await fixture(t, 200, 1000)
  for (const id of ['other', 'external']) {
    await open(id)
    await post(`/tabs/${id}/release`)
  }
  t.mock.timers.tick(500)
  pages.get('external')?.emit('close')
  await post('/tabs/other/claim', { agentId: 'b', ttlMs: 100 })
  t.mock.timers.tick(100)
  t.mock.timers.tick(1000)
  assert.deepEqual(closed, [])
})

test('zero kept timeout cancels the temporary timer even when handed off after expiry', async t => {
  isolatedEnv(t)
  process.env.SKYDIVE_BROWSER_KEEP_OPEN_CLOSE_MS = '0'
  const { open, post, closed } = await fixture(t, 200)
  await open('late')
  await open('kept', true)
  t.mock.timers.tick(100)
  await post('/tabs/late/release')
  await post('/agents/a/release-all')
  t.mock.timers.tick(86_400_001)
  assert.deepEqual(closed, [])
})

test('release-all closes active and idle temporary tabs but respects another agent’s claim', async t => {
  const { open, post, closed, locks } = await fixture(t, 200)
  await open('idle')
  await open('borrowed')
  t.mock.timers.tick(100)
  await post('/tabs/borrowed/claim', { agentId: 'b' })
  await open('active')
  await post('/agents/a/release-all')
  assert.deepEqual(closed, ['idle', 'active'])
  assert.deepEqual(locks.listByAgent('a'), [])
  locks.assertOwner('borrowed', 'b')
  t.mock.timers.tick(200)
  await post('/agents/b/release-all')
  assert.deepEqual(closed, ['idle', 'active'])
})

test('zero idle timeout disables only idle cleanup', async t => {
  isolatedEnv(t)
  process.env.SKYDIVE_BROWSER_IDLE_CLOSE_MS = '0'
  const { open, post, closed } = await fixture(t)
  await open('temp')
  t.mock.timers.tick(100)
  t.mock.timers.tick(600_000)
  assert.deepEqual(closed, [])
  await post('/agents/a/release-all')
  assert.deepEqual(closed, ['temp'])
})
