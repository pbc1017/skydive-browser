import assert from 'node:assert/strict'
import { type EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import pkg from '../../package.json' with { type: 'json' }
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
  assert.deepEqual(await (await fetch(`${base}/profiles`)).json(), {
    profiles: [
      { name: 'alpha', cdpContextId: 'ctx-1', connected: true },
      { name: 'beta', cdpContextId: 'ctx-2', connected: true },
    ],
  })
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
  for (const op of ['eval', 'cookies', 'focus']) {
    const res = await post(`/tabs/tab/${op}`, op === 'eval' ? { expression: '1' } : {})
    assert.equal(res.status, 409)
    assert.deepEqual(await res.json(), { ok: false, error: 'Tab operation in progress' })
  }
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
  assert.equal((await post('/tabs/tab/close', {}, 'b')).status, 409)
  assert.deepEqual(closed, [])
  assert.deepEqual(await (await post('/tabs/tab/release', {}, 'b')).json(), { released: true })
  await post('/tabs/open', { url: 'about:blank' })
  assert.deepEqual(await (await post('/tabs/tab/close')).json(), { closed: true })
  assert.deepEqual(closed, ['tab'])
})

test('HTTP session actions validate inputs and reject other agents before dispatch', async t => {
  const { post, request, parent } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const send = t.mock.fn(async () => ({}))
  Object.assign(parent.session, { send })
  for (const op of ['eval', 'cookies', 'focus']) {
    const res = await request(`/tabs/parent/${op}`, { agentId: 'other', ...(op === 'eval' && { expression: '1' }) })
    assert.equal(res.status, 409)
    assert.deepEqual(await res.json(), { ok: false, error: 'Tab leased by another agent' })
  }
  for (const [op, input] of [
    ['eval', { expression: ' ' }],
    ['eval', { expression: 1 }],
    ['eval', { expression: '1', urls: ['https://example.org/'] }],
    ['cookies', { url: 'https://example.org/' }],
    ['cookies', { urls: [] }],
    ['cookies', { urls: ['data:text/plain,fixture'] }],
    ['cookies', { urls: ['https://example.org/', 'javascript:void(0)'] }],
    ['cookies', { urls: ['invalid-private-url'] }],
    ['cookies', { urls: [1] }],
    ['focus', { agentId: '' }],
    ['focus', { expression: '1' }],
  ] as const) {
    const res = await request(`/tabs/parent/${op}`, input)
    assert.equal(res.status, 400)
    assert.deepEqual(await res.json(), { ok: false, error: 'Invalid request' })
  }
  assert.equal(send.mock.callCount(), 0)
})

test('HTTP eval returns unmodified JSON and never echoes exceptions or unsupported values', async t => {
  const { post, request, parent } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const expression = '  privateExpression()  '
  const value = { nested: ['cookie=fixture?query#part', true, null, 'x'.repeat(20000)] }
  let response: unknown = { result: { type: 'object', value } }
  const calls: unknown[] = []
  Object.assign(parent.session, {
    async send(method: string, params: unknown) {
      calls.push([method, params])
      return response
    },
  })
  const path = '/tabs/parent/eval'
  assert.deepEqual(await post(path, { expression }), { ok: true, value })
  assert.deepEqual(calls, [
    ['Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 30000 }],
  ])
  response = { result: { type: 'undefined' } }
  assert.deepEqual(await post(path, { expression }), { ok: true, value: null })
  for (response of [
    { exceptionDetails: { text: expression }, result: { type: 'string', value: 'private' } },
    { result: { type: 'object', subtype: 'error', description: expression } },
    { result: { type: 'bigint', unserializableValue: '1n' } },
    { result: { type: 'object', objectId: 'private' } },
    { result: { type: 'function', value: {} } },
  ]) {
    const res = await request(path, { expression })
    assert.equal(res.status, 422)
    const body = await res.json()
    assert.equal(body.ok, false)
    assert.match(body.error, /^Evaluation /)
    assert.doesNotMatch(JSON.stringify(body), /private|1n/)
  }
})

test('HTTP eval caps the serialized JSON value at 1 MiB in UTF-8', async t => {
  const { post, request, parent } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const value = ['é'.repeat((1024 * 1024 - 4) / 2)]
  Object.assign(parent.session, { send: async () => ({ result: { type: 'object', value } }) })
  const path = '/tabs/parent/eval'
  const input = { expression: 'fixture()' }
  assert.deepEqual(await post(path, input), { ok: true, value })
  value[0] += 'x'
  const res = await request(path, input)
  assert.equal(res.status, 413)
  assert.deepEqual(await res.json(), { ok: false, error: 'Evaluation result exceeds 1 MiB' })
})

test('HTTP eval bounds pending promises and releases the reservation after timeout', async t => {
  const { post, request, parent } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const started = Promise.withResolvers<void>()
  Object.assign(parent.session, {
    async send() {
      started.resolve()
      return new Promise(() => {})
    },
  })
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = request('/tabs/parent/eval', { expression: 'new Promise(() => {})' })
  await started.promise
  t.mock.timers.tick(30000)
  const res = await pending
  assert.equal(res.status, 504)
  assert.deepEqual(await res.json(), { ok: false, error: 'Tab operation timed out' })
  assert.deepEqual(await post('/tabs/parent/release'), { released: true })
})

test('HTTP eval rechecks the lease after lookup and never dispatches in a retryable read', async t => {
  const locks = new LockManager()
  const tab = fakeTab()
  const send = t.mock.fn(async () => {
    throw new Error('CDP disconnected: privateExpression')
  })
  Object.assign(tab.session, { send })
  let release = true
  const daemon = createDaemon(
    {
      profiles: async () => ({}),
      listTabs: async () => [],
      openTab: async () => tab,
      closeTab: async () => {},
      getPageByTargetId: async id => {
        assert.equal(id, tab.tabId)
        if (release) locks.forceRelease(id)
        return tab
      },
      readTab: async (_, read) => read(tab).catch(() => read(tab)),
    },
    locks,
  )
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  t.after(() => daemon.stop())
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const run = () =>
    fetch(`http://127.0.0.1:${address.port}/tabs/tab/eval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'a', expression: 'privateExpression()' }),
    })
  locks.claim('tab', 'a', 60000)
  assert.equal((await run()).status, 409)
  assert.equal(send.mock.callCount(), 0)
  release = false
  locks.claim('tab', 'a', 60000)
  const res = await run()
  assert.equal(res.status, 502)
  assert.deepEqual(await res.json(), { ok: false, error: 'Broker operation failed' })
  assert.equal(send.mock.callCount(), 1)
})

test('HTTP cookies and focus use the leased session and return only contract fields', async t => {
  const { post, request, parent } = await dynamicFixture(t)
  await post('/tabs/parent/claim')
  const urls = ['https://example.org/path?private#fragment', 'https://api.example.org/']
  const base = { name: 'fixture', value: 'a=b?#', domain: 'example.org', path: '/' }
  const full = { ...base, expires: 0, httpOnly: true, secure: false, sameSite: 'Lax' }
  const calls: unknown[] = []
  Object.assign(parent.session, {
    async send(method: string, params: unknown) {
      calls.push([method, params])
      return {
        cookies: [
          { ...base, size: 42 },
          { ...full, session: false },
        ],
      }
    },
  })
  for (const input of [{}, { urls }]) {
    assert.deepEqual(await post('/tabs/parent/cookies', input), { ok: true, cookies: [base, full] })
  }
  assert.deepEqual(await post('/tabs/parent/focus'), { ok: true })
  assert.deepEqual(calls, [
    ['Network.getCookies', {}],
    ['Network.getCookies', { urls }],
    ['Page.bringToFront', undefined],
  ])
  Object.assign(parent.session, {
    send: async () => {
      throw new Error(`${base.name} ${base.value} ${urls}`)
    },
  })
  const res = await request('/tabs/parent/cookies', { urls })
  assert.equal(res.status, 502)
  assert.deepEqual(await res.json(), { ok: false, error: 'Broker operation failed' })
  assert.deepEqual(await post('/tabs/parent/console'), [])
  assert.deepEqual(await post('/tabs/parent/network'), [])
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
  assert.match(result.hint, /slice.*16 KiB/)
  assert.ok(!('value' in result))
})

test('stream mode errors identify conflicting fields and missing leases explain recovery', async t => {
  const { request } = await dynamicFixture(t)
  for (const input of [
    { url: 'about:blank', tabIds: ['parent'] },
    { profile: 'beta', waitUntil: 'load', closeOnDone: false },
  ]) {
    const response = await request('/stream', { task: 'check', ...input })
    assert.equal(response.status, 400)
    const { error } = await response.json()
    for (const field of Object.keys(input)) assert.ok(error.includes(field))
  }
  const response = await request('/stream', { task: 'check', tabIds: ['parent'] })
  assert.equal(response.status, 409)
  const body = await response.json()
  assert.equal(body.retryable, true)
  assert.match(body.nextAction, /tab_claim/)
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

test('URL stream isolates existing leases, forwards navigation options and closes by default', async t => {
  const goto = t.mock.fn(async (_url: string, _options: unknown) => {})
  const { post, request, locks, closed } = await dynamicFixture(t, ['done verified'], tab =>
    Object.assign(tab.page, { goto }),
  )
  await post('/tabs/parent/claim')
  const input = { task: 'read', profile: 'beta', url: 'https://example.org/', waitUntil: 'load' }
  for (const body of [
    { ...input, tabIds: ['parent'] },
    { ...input, url: 'file:///invalid' },
    { ...input, url: undefined },
  ]) {
    assert.equal((await request('/stream', body)).status, 400)
  }
  const result = await post('/stream', input)
  assert.equal(result.summary, 'verified')
  assert.equal(result.tabId, 'beta')
  assert.equal(goto.mock.calls[0]?.arguments[0], input.url)
  assert.equal((defined(goto.mock.calls[0]).arguments[1] as { waitUntil: string }).waitUntil, 'load')
  assert.deepEqual(closed, ['beta'])
  assert.deepEqual(
    locks.listByAgent('a').map(l => l.tabId),
    ['parent'],
  )
})

test('URL stream keeps only a successful opt-out and cleans up navigation and provider errors', async t => {
  for (const fail of ['navigation', 'provider', 'none']) {
    const { request, locks, closed } = await dynamicFixture(
      t,
      ['done ok'],
      tab => {
        if (fail === 'navigation')
          Object.assign(tab.page, {
            goto: async () => {
              throw new Error('navigation')
            },
          })
      },
      fail === 'provider'
        ? () => {
            throw new Error('provider')
          }
        : undefined,
    )
    const response = await request('/stream', { task: 'read', url: 'https://example.org/', closeOnDone: false })
    assert.equal(response.ok, fail === 'none')
    assert.deepEqual(closed, fail === 'none' ? [] : ['default'])
    assert.equal(locks.listByAgent('a').length, fail === 'none' ? 1 : 0)
  }
})

test('release-all during a URL stream closes its reserved target', async t => {
  const started = Promise.withResolvers<void>()
  const { post, locks, closed, base } = await dynamicFixture(t, [], undefined, () => {
    started.resolve()
    return new ScriptedLiveSession([[{ text: 'done late', delayMs: 5000 }]])
  })
  const { runId } = await post('/stream', { task: 'read', url: 'https://example.org/', async: true })
  await started.promise
  await post('/agents/a/release-all')
  const signal = AbortSignal.timeout(3000)
  while ((await (await fetch(`${base}/stream/${runId}`, { signal })).json()).status !== 'aborted')
    await delay(2, undefined, { signal })
  assert.deepEqual(closed, ['default'])
  assert.deepEqual(locks.listByAgent('a'), [])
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

for (const flag of [undefined, 'true', '1']) {
  test(`MCP stdio: leased eval and cookie access with flag ${flag ?? 'unset'}`, async t => {
    const client = new Client({ name: 'test', version: '1' })
    t.after(() => client.close())
    const { base, parent, post } = await dynamicFixture(t)
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['src/cli.ts', 'mcp'],
        env: {
          SKYDIVE_BROWSER_DAEMON_URL: base,
          ...(flag !== undefined && { SKYDIVE_BROWSER_ENABLE_COOKIE_TOOL: flag }),
        },
      }),
    )
    const names = (await client.listTools()).tools.map(tool => tool.name)
    assert.equal(names.length, flag === '1' ? 18 : 17)
    assert.ok(names.includes('tab_eval'))
    assert.equal(names.includes('tab_cookies'), flag === '1')
    const call = (name: string, args = {}) => client.callTool({ name, arguments: { tabId: 'parent', ...args } })
    const expression = '  Promise.resolve({ count: 3 })  '
    assert.equal((await call('tab_eval', { expression })).isError, true)
    await post('/tabs/parent/claim')
    for (const name of flag === '1' ? ['tab_eval', 'tab_cookies'] : ['tab_eval']) {
      const foreign = await call(name, { agentId: 'a', ...(name === 'tab_eval' && { expression }) })
      assert.equal(foreign.isError, true)
      assert.match(JSON.stringify(foreign.content), /HTTP 409: .*Tab leased by another agent/)
    }
    await post('/tabs/parent/release')
    assert.ok(!(await call('tab_claim')).isError)
    const calls: unknown[] = []
    Object.assign(parent.session, {
      async send(method: string, params: unknown) {
        calls.push([method, params])
        return method === 'Runtime.evaluate' ? { result: { type: 'object', value: { count: 3 } } } : { cookies: [] }
      },
    })
    assert.equal((await call('tab_eval', { expression: ' ' })).isError, true)
    assert.deepEqual((await call('tab_eval', { expression })).content, [
      { type: 'text', text: JSON.stringify({ ok: true, value: { count: 3 } }) },
    ])
    assert.deepEqual(calls, [
      ['Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, timeout: 30000 }],
    ])
    calls.length = 0
    if (flag !== '1') {
      assert.equal((await call('tab_cookies')).isError, true)
      assert.deepEqual(calls, [])
      return
    }
    const urls = ['https://example.org/', 'http://example.com/path']
    for (const input of [{}, { urls }]) assert.ok(!(await call('tab_cookies', input)).isError)
    for (const urls of [[], ['file:///']]) assert.equal((await call('tab_cookies', { urls })).isError, true)
    assert.deepEqual(calls, [
      ['Network.getCookies', {}],
      ['Network.getCookies', { urls }],
    ])
  })
}

test('MCP stdio: stream controls, isolated identity and lease returned on EOF', async t => {
  isolatedEnv(t)
  const tab = fakeTab()
  const closed: string[] = []
  const locks = new LockManager()
  const sessions: ScriptedLiveSession[] = []
  const daemon = createDaemon(
    {
      profiles: async () => ({ beta: 'ctx-2', alpha: 'ctx-1' }),
      listTabs: async () => [],
      openTab: async profile => (profile ? { ...fakeTab(), tabId: profile } : tab),
      closeTab: async id => {
        closed.push(id)
      },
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
        env: { SKYDIVE_BROWSER_DAEMON_URL: '', SKYDIVE_BROWSER_URL: `http://127.0.0.1:${addr.port}` },
      }),
    )
    assert.equal(client.getServerVersion()?.version, pkg.version)
    const { tools } = await client.listTools()
    assert.match(tools.find(tool => tool.name === 'tab_open')?.description ?? '', /waitUntil/)
    const names = tools.map(tool => tool.name)
    for (const name of ['stream_task', 'stream_steer', 'stream_abort', 'stream_status']) assert.ok(names.includes(name))
    const stream = defined(tools.find(tool => tool.name === 'stream_task'))
    assert.ok(Array.isArray(stream.inputSchema.oneOf))
    for (const args of [
      { tabIds: ['tab'], url: 'about:blank' },
      { closeOnDone: false },
      { profile: 'beta' },
      { waitUntil: 'load' },
    ]) {
      const response = await client.callTool({ name: 'stream_task', arguments: { task: 'check', ...args } })
      assert.equal(response.isError, true)
      assert.match(JSON.stringify(response.content), /url/)
    }
    const call = async (name: string, args: object) => {
      const response = await client.callTool({ name, arguments: { ...args } })
      assert.ok(!response.isError, JSON.stringify(response.content))
      return JSON.parse(defined((response.content as { text: string }[])[0]).text)
    }
    assert.deepEqual(await call('browser_profiles', {}), {
      profiles: [
        { name: 'beta', cdpContextId: 'ctx-2', connected: true },
        { name: 'alpha', cdpContextId: 'ctx-1', connected: true },
      ],
    })
    const goto = t.mock.fn(async (_url: string, _options: unknown) => {})
    Object.assign(tab.page, { goto })
    const { agentId, tabId } = await call('tab_open', { url: 'https://example.org/', waitUntil: 'load' })
    assert.deepEqual(goto.mock.calls[0]?.arguments[1], { waitUntil: 'load', timeout: 15000 })
    const send = tab.session.send.bind(tab.session)
    const methods: string[] = []
    Object.assign(tab.session, {
      async send(method: string) {
        methods.push(method)
        return method === 'Page.bringToFront' || method.endsWith('.enable') ? {} : send(method as 'Page.enable')
      },
    })
    assert.deepEqual(await call('tab_focus', { tabId }), { ok: true })
    assert.deepEqual(methods, ['Page.bringToFront'])
    assert.match(agentId, /^mcp-/)
    assert.equal(locks.listByAgent(agentId).length, 1)
    const batch = await client.callTool({ name: 'run_dsl', arguments: { dsl: 't1 snapshot' } })
    assert.match(JSON.stringify(batch.content), /Search/)
    assert.doesNotMatch(JSON.stringify(batch.content), /nodes/)
    const full = await client.callTool({ name: 'tab_snapshot', arguments: { tabId: 'tab', verbose: true } })
    assert.match(JSON.stringify(full.content), /nodes/)
    assert.equal((await call('tab_snapshot', { tabId, verbose: true, diff: true })).cacheHit, true)
    assert.equal((await call('tab_snapshot', { tabId, verbose: true, forceRefresh: true })).cacheHit, false)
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
    await call('tab_open', { profile: 'alpha', url: 'about:blank', keepOpen: true })
    await call('tab_open', { profile: 'beta', url: 'about:blank' })
    await client.close()
    assert.deepEqual(closed, ['beta'])
    assert.equal(locks.listByAgent(agentId).length, 0)
    assert.equal(events.listenerCount('requestfailed'), 0)
  } finally {
    await client.close()
    await daemon.stop()
  }
})
