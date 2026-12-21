import assert from 'node:assert/strict'
import { type EventEmitter, once } from 'node:events'
import { type TestContext, test } from 'node:test'
import { LockManager } from '../../src/broker/lock-manager.ts'
import { createDaemon } from '../../src/daemon.ts'
import { collectDiagnostics } from '../../src/observation/diagnostics.ts'
import { fakeRequest, fakeTab } from './tab-fixture.ts'

async function diagnosticsFixture(t: TestContext) {
  const tab = fakeTab()
  const events = tab.page as unknown as EventEmitter
  const log = (level: string, text: string) => events.emit('console', { type: () => level, text: () => text })
  Object.assign(tab.page, {
    goto: async () => {
      log('log', 'initial')
      events.emit('response', {
        request: () => fakeRequest('/initial'),
        status: () => 200,
        body: () => assert.fail('must not read response body'),
      })
    },
  })
  let now = 0
  const locks = new LockManager(() => now)
  const daemon = createDaemon(
    {
      profiles: async () => ({ alpha: 'ctx-1', beta: 'ctx-2' }),
      listTabs: async () => [{ profile: 'alpha', tabId: 'tab', title: '', url: 'about:blank' }],
      openTab: async (_profile, url) => {
        assert.equal(url, 'about:blank')
        return tab
      },
      getPageByTargetId: async () => tab,
      closeTab: async () => {},
    },
    locks,
  )
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  t.after(() => daemon.stop())
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const post = (op: string, data = {}) =>
    fetch(`http://127.0.0.1:${address.port}/tabs/${op === 'open' ? '' : 'tab/'}${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: 'a', ...data }),
    })
  const read = async (op: string, data = {}) => {
    const response = await post(op, data)
    assert.equal(response.status, 200)
    return response.json()
  }
  await read('open', { profile: 'alpha', url: 'https://example.org' })
  return {
    events,
    log,
    post,
    read,
    expire: () => {
      now += 60001
    },
  }
}

test('tab_console: initial messages, warnings, page errors, redaction, filters and clear', async t => {
  const { log, events, read } = await diagnosticsFixture(t)
  log('warning', 'check')
  log('error', 'fetch /api?secret=123#private')
  events.emit('pageerror', new Error('uncaught'))
  log('info', 'Cookie: private')
  log('log', 'x'.repeat(600))
  const all = await read('console')
  assert.equal(all[0].text, 'initial')
  assert.equal(all.at(-1).text.length, 500)
  assert.doesNotMatch(JSON.stringify(all), /secret|private/)
  assert.deepEqual(await read('console', { level: 'warn' }), [{ ts: all[1].ts, level: 'warn', text: 'check' }])
  const errors = await read('console', { level: 'error', clear: true })
  assert.deepEqual(errors, [
    { ts: all[2].ts, level: 'error', text: 'fetch /api' },
    { ts: all[3].ts, level: 'error', text: 'uncaught' },
  ])
  assert.deepEqual(await read('console'), [])
  assert.equal((await read('network')).length, 1)
})

test('tab_network: only HTTP metadata survives ingestion; filter HTTP and transport failures before limiting', async t => {
  const { events, read } = await diagnosticsFixture(t)
  events.emit('response', { request: () => fakeRequest('/missing'), status: () => 404 })
  events.emit('requestfailed', fakeRequest())
  events.emit('requestfailed', { ...fakeRequest(), url: () => 'data:text/plain,private' })
  events.emit('requestfailed', { ...fakeRequest(), url: () => 'bad url?secret=123' })
  events.emit('response', { request: () => fakeRequest('/ok'), status: () => 204 })
  const all = await read('network')
  assert.equal(all.length, 4)
  assert.doesNotMatch(JSON.stringify(all), /secret|123#|private|\?|#/)
  const meta = { method: 'POST', resourceType: 'fetch', origin: 'https://example.org' }
  assert.deepEqual(all[0], { ...meta, ts: all[0].ts, pathname: '/initial', status: 200, failed: false })
  assert.deepEqual(all[2], { ...meta, ts: all[2].ts, pathname: '/api', failed: true, errorText: 'net::ERR_FAILED' })
  assert.deepEqual(await read('network', { failedOnly: true }), all.slice(1, 3))
  assert.deepEqual(await read('network', { failedOnly: true, limit: 1, clear: true }), [all[2]])
  assert.deepEqual(await read('network'), [])
})

test('diagnostics: bounded per-page rings retain only the latest 200 sanitized entries', () => {
  const tab = fakeTab()
  const events = tab.page as unknown as EventEmitter
  const buffers = collectDiagnostics(tab.page)
  const other = collectDiagnostics(fakeTab().page)
  for (let i = 0; i < 401; i++) {
    events.emit('console', { type: () => 'log', text: () => String(i) })
    events.emit('requestfailed', fakeRequest(`/${i}`))
  }
  const options = { limit: 200, clear: false, level: 'all', failedOnly: false }
  const stored = buffers.network(options)
  assert.doesNotMatch(JSON.stringify(stored), /secret|private|\?|#/)
  const expected = Array.from({ length: 200 }, (_, i) => String(201 + i))
  assert.deepEqual(
    stored.map(entry => entry.pathname),
    expected.map(i => `/${i}`),
  )
  assert.deepEqual(
    buffers.console(options).map(entry => entry.text),
    expected,
  )
  assert.deepEqual(other.console(options), [])
  assert.deepEqual(other.network(options), [])
  buffers.dispose()
  other.dispose()
})

test('diagnostics: foreign reads and clears return 409; renewal, release, expiry and close isolate leases', async t => {
  const { events, read, post, expire } = await diagnosticsFixture(t)
  await read('claim')
  for (const op of ['console', 'network']) {
    assert.equal((await post(op, { agentId: 'b', clear: true })).status, 409)
    assert.equal((await post(op, { limit: 201 })).status, 400)
    assert.equal((await read(op)).length, 1)
  }
  await read('release')
  assert.equal(events.listenerCount('console'), 0)
  await read('claim', { agentId: 'b' })
  for (const op of ['console', 'network']) assert.deepEqual(await read(op, { agentId: 'b' }), [])
  events.emit('pageerror', new Error('old lease'))
  expire()
  assert.equal((await post('console', { agentId: 'b' })).status, 409)
  assert.equal(events.listenerCount('response'), 0)
  await read('claim')
  assert.deepEqual(await read('console'), [])
  events.emit('close')
  assert.equal((await post('network')).status, 409)
  assert.equal(events.listenerCount('pageerror'), 0)
})
