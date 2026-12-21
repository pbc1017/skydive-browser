import assert from 'node:assert/strict'
import { type EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { BrowserAdapter } from '../../src/broker/cdp.ts'
import { LockManager } from '../../src/broker/lock-manager.ts'
import { createDaemon } from '../../src/daemon.ts'
import { ScriptedLiveSession } from '../../src/engine/live-session.ts'
import { defined } from '../defined.ts'
import { dynamicFixture, isolatedEnv } from './daemon-fixture.ts'
import { fakeRequest, fakeTab } from './tab-fixture.ts'

test('daemon REST: leased operations, observation, layout, check-ref, close, release-all and origin checks', async t => {
  const tab = fakeTab()
  const closed: string[] = []
  const adapter: BrowserAdapter = {
    profiles: async () => ({ alpha: 'ctx-1', beta: 'ctx-2' }),
    listTabs: async () => [{ profile: 'alpha', tabId: 'tab', title: '', url: 'about:blank' }],
    openTab: async () => tab,
    getPageByTargetId: async () => tab,
    closeTab: async id => {
      closed.push(id)
    },
  }
  const daemon = createDaemon(adapter)
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  t.after(() => daemon.stop())
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const post = (path: string, data = {}, agentId = 'a') =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId, ...data }),
    })
  assert.equal((await fetch(`${base}/health`)).status, 200)
  assert.equal((await fetch(`${base}/tabs`, { headers: { origin: 'https://example.org' } })).status, 403)
  assert.deepEqual(await (await fetch(`${base}/profiles`)).json(), await adapter.profiles())
  assert.deepEqual(await (await fetch(`${base}/tabs`)).json(), await adapter.listTabs())
  assert.equal((await post('/tabs/tab/close')).status, 409)
  assert.equal((await post('/tabs/open', { profile: 'alpha', url: 'about:blank' })).status, 200)
  for (const op of ['claim', 'release', 'close', 'snapshot', 'check-layout']) {
    assert.equal((await post(`/tabs/tab/${op}`, {}, 'b')).status, 423)
  }
  assert.deepEqual(closed, [])
  for (const path of ['/tabs/tab/snapshot', '/dsl']) {
    const args = path === '/dsl' ? { dsl: 't1 snapshot' } : {}
    const small = await (await post(path, args)).text()
    assert.equal(await (await post(path, { ...args, compact: true })).text(), small)
    assert.doesNotMatch(await (await post(path, { ...args, compact: false })).text(), /"nodes":/)
    const full = await (await post(path, { ...args, verbose: true })).text()
    assert.doesNotMatch(small, /"nodes":/)
    assert.match(small, /Search/)
    assert.match(full, /"nodes":/)
    assert.ok(Buffer.byteLength(small) < Buffer.byteLength(full) / 2)
  }
  assert.equal((await (await post('/tabs/tab/snapshot', { diff: true })).json()).text, '(no change)')
  assert.equal(
    (await (await post('/tabs/tab/check-ref', { ref: 'e1', expectedEpoch: 1, cmd: { action: 'click' } })).json()).ok,
    true,
  )
  assert.equal((await (await post('/tabs/tab/check-ref', { ref: 'e1', expectedEpoch: 2 })).json()).code, 'STALE_EPOCH')
  assert.deepEqual(await (await post('/tabs/tab/check-layout')).json(), { horizontalOverflow: 12 })
  const first = Promise.withResolvers<void>()
  const unblock = Promise.withResolvers<void>()
  const order: string[] = []
  Object.assign(tab.page, {
    async waitForSelector(selector: string) {
      order.push(selector)
      if (selector === 'first') {
        first.resolve()
        await unblock.promise
        order.push('finished')
      }
    },
  })
  const run1 = post('/dsl', { dsl: 't1 wait first' })
  await first.promise
  const run2 = post('/dsl', { dsl: 't1 wait second' })
  await delay(10)
  unblock.resolve()
  assert.equal((await run1).status, 200)
  assert.equal((await run2).status, 200)
  assert.deepEqual(order, ['first', 'finished', 'second'])
  assert.deepEqual(await (await post('/tabs/tab/release')).json(), { released: true })
  assert.equal((await post('/tabs/tab/claim')).status, 200)
  assert.deepEqual(await (await post('/agents/a/release-all')).json(), { released: 1 })
  assert.equal((await post('/tabs/tab/claim', {}, 'b')).status, 200)
  assert.equal((await post('/tabs/tab/close', {}, 'b')).status, 200)
  assert.deepEqual(closed, ['tab'])
})

test('REST: button names and legacy options have no effect on dispatch', async t => {
  const { post, actions } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const result = await post('/dsl', {
    dsl: 't1 snapshot\nt1 click e1\nt1 click e2\nt1 click e3\nt1 press Enter',
    allowDestructive: false,
    approvalTokens: ['legacy'],
  })
  assert.equal(result.status, 'done')
  assert.deepEqual(actions, ['parent:1', 'parent:2', 'parent:3', 'parent:Enter'])
  assert.ok(result.results.every((r: { epoch: number }) => r.epoch === 1))
})

test('REST: eval returns JSON, including strings and objects, within a 16 KiB serialized limit', async t => {
  const { post, parent } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const values = ['한글', { nested: [1, null, true] }, 'x'.repeat(16382), '가'.repeat(5500)]
  let index = 0
  Object.assign(parent.page, { evaluate: async () => values[index++] })
  const input = { dsl: 't1 eval fixture' }
  for (const value of values.slice(0, 3)) assert.deepEqual((await post('/dsl', input)).results[0].value, value)
  const result = (await post('/dsl', input)).results[0]
  assert.equal(result.code, 'EVAL_RESULT_TOO_LARGE')
  assert.ok(!('value' in result))
})

test('REST: requestId coalesces in-flight retries, replays results, and is scoped to agent and request', async t => {
  const { post, actions } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const input = { dsl: 't1 snapshot\nt1 click e2', requestId: 'one' }
  const [first, second] = await Promise.all([post('/dsl', input), post('/dsl', input)])
  assert.deepEqual(first, second)
  assert.deepEqual(await post('/dsl', input), first)
  assert.equal(first.results[1].effect, 'unchanged')
  await assert.rejects(post('/dsl', { ...input, dsl: 't1 snapshot' }), /409/)
  await assert.rejects(post('/dsl', { ...input, agentId: 'other' }), /409/)
  assert.deepEqual(actions, ['parent:2'])
  for (let i = 0; i < 2; i++) await post('/dsl', { dsl: input.dsl })
  assert.deepEqual(actions, ['parent:2', 'parent:2', 'parent:2'])
})

test('REST async stream: owner-only steer, status, abort and cancellation cleanup', async t => {
  const locks = new LockManager()
  const tab = fakeTab()
  const sessions: ScriptedLiveSession[] = []
  const daemon = createDaemon(
    {
      profiles: async () => ({ alpha: 'ctx-1', beta: 'ctx-2' }),
      listTabs: async () => [],
      openTab: async () => tab,
      closeTab: async () => {},
      getPageByTargetId: async () => tab,
    },
    locks,
    undefined,
    () => {
      const live = new ScriptedLiveSession([[{ text: 'done old', delayMs: 5000 }], ['done new']])
      sessions.push(live)
      return live
    },
  )
  locks.claim('tab', 'a', 30000)
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  t.after(() => daemon.stop())
  const addr = daemon.server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}/stream`
  const signal = AbortSignal.timeout(4000)
  const post = (url: string, body: object) =>
    fetch(url, {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'a', ...body }),
    })
  for (const op of ['steer', 'abort']) {
    const { runId } = await (await post(base, { task: 'old', async: true })).json()
    const url = `${base}/${runId}`
    const state = async () => (await fetch(url, { signal })).json()
    while (!(await state()).live?.prompts) await delay(2, undefined, { signal })
    assert.equal((await post(`${url}/${op}`, { agentId: 'other' })).status, 403)
    if (op === 'abort') {
      const queued = await (await post(base, { task: 'queued', async: true })).json()
      const queuedUrl = `${base}/${queued.runId}`
      assert.equal((await (await fetch(queuedUrl, { signal })).json()).status, 'queued')
      assert.equal((await (await post(`${queuedUrl}/abort`, {})).json()).status, 'aborted')
      assert.equal((await state()).status, 'running')
    }
    assert.equal((await post(`${url}/${op}`, { instruction: 'new' })).status, 200)
    while ((await state()).status === 'running') await delay(2, undefined, { signal })
    assert.equal((await state()).status, op === 'abort' ? 'aborted' : 'done')
    if (op === 'steer') assert.equal((await state()).summary, 'new')
    assert.equal(sessions.at(-1)?.stats.interruptions, 1)
  }
  assert.equal(sessions.length, 2)
})

test('MCP stdio: stream controls, isolated identity and lease returned on EOF', async t => {
  isolatedEnv(t)
  const tab = fakeTab()
  const locks = new LockManager()
  const sessions: ScriptedLiveSession[] = []
  const daemon = createDaemon(
    {
      profiles: async () => ({ beta: 'ctx-2', alpha: 'ctx-1' }),
      listTabs: async () => [],
      openTab: async () => tab,
      closeTab: async () => {},
      getPageByTargetId: async () => tab,
    },
    locks,
    undefined,
    () => {
      const session = new ScriptedLiveSession([[{ text: 'done late', delayMs: 10000 }], ['done redirected']])
      sessions.push(session)
      return session
    },
  )
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  const addr = daemon.server.address()
  assert.ok(addr && typeof addr === 'object')
  const client = new Client({ name: 'test', version: '1' })
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['src/cli.ts', 'mcp'],
        env: { SKYDIVE_BROWSER_DAEMON_URL: `http://127.0.0.1:${addr.port}` },
      }),
    )
    const names = (await client.listTools()).tools.map(tool => tool.name)
    assert.equal(names.length, 14)
    for (const name of ['stream_task', 'stream_steer', 'stream_abort', 'stream_status']) assert.ok(names.includes(name))
    const response = await client.callTool({ name: 'tab_open', arguments: { url: 'about:blank' } })
    const { agentId } = JSON.parse(defined((response.content as { text: string }[])[0]).text)
    assert.match(agentId, /^mcp-/)
    assert.equal(locks.listByAgent(agentId).length, 1)
    const batch = await client.callTool({ name: 'run_dsl', arguments: { dsl: 't1 snapshot' } })
    assert.match(JSON.stringify(batch.content), /Search/)
    assert.doesNotMatch(JSON.stringify(batch.content), /nodes/)
    const full = await client.callTool({ name: 'tab_snapshot', arguments: { tabId: 'tab', verbose: true } })
    assert.match(JSON.stringify(full.content), /nodes/)
    const call = async (name: string, args: object) => {
      const response = await client.callTool({ name, arguments: { ...args } })
      assert.ok(!response.isError, JSON.stringify(response.content))
      return JSON.parse(defined((response.content as { text: string }[])[0]).text)
    }
    Object.assign(tab.page, { waitForLoadState: async () => {} })
    const dsl = 't1 eval 1 + 2'
    assert.equal((await call('run_dsl', { dsl })).status, 'done')
    assert.equal((await call('run_dsl', { dsl, allowDestructive: false, approvalTokens: ['legacy'] })).status, 'done')
    const events = tab.page as unknown as EventEmitter
    events.emit('pageerror', new Error('fixture'))
    events.emit('requestfailed', fakeRequest())
    assert.equal((await call('tab_console', { tabId: 'tab', level: 'error', clear: true }))[0].text, 'fixture')
    assert.equal((await call('tab_network', { tabId: 'tab', failedOnly: true }))[0].pathname, '/api')
    for (const action of ['steer', 'abort']) {
      const { runId } = await call('stream_task', { task: 'wait', async: true })
      const signal = AbortSignal.timeout(5000)
      const status = () => call('stream_status', { runId })
      while (!(await status()).live?.prompts) await delay(5, undefined, { signal })
      if (action === 'abort') {
        assert.equal((await call('stream_abort', { runId })).status, 'aborted')
      } else {
        await call('stream_steer', { runId, instruction: 'redirect' })
        while ((await status()).status === 'running') await delay(5, undefined, { signal })
        assert.equal((await status()).summary, 'redirected')
        assert.equal((await status()).providerUsed, 'auto')
      }
      assert.equal(sessions.at(-1)?.stats.interruptions, 1)
    }
    await client.close()
    assert.equal(locks.listByAgent(agentId).length, 0)
    assert.equal(events.listenerCount('requestfailed'), 0)
  } finally {
    await client.close()
    await daemon.stop()
  }
})
