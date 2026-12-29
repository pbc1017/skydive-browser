import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import test, { type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { BrowserAdapter, TabPage } from '../src/broker/cdp.ts'
import { LockManager } from '../src/broker/lock-manager.ts'
import { createDaemon } from '../src/daemon.ts'
import { AutoSession, ScriptedLiveSession } from '../src/engine/providers.ts'
import { StreamOperator } from '../src/engine/stream-operator.ts'
import { EpochWatcher } from '../src/guard/epoch-watcher.ts'
import { RefRegistry } from '../src/observation/ref-registry.ts'
import { defined } from './defined.ts'
import { isolatedEnv } from './unit/daemon-fixture.ts'

const options = { agentId: 'test', assertOwner() {} }

function fixture(tabId = 'target') {
  const pressed: string[] = []
  const page = Object.assign(new EventEmitter(), {
    url: () => 'about:blank',
    isClosed: () => false,
    evaluate: async () => ({ horizontalOverflow: 0 }),
    keyboard: {
      press: async (key: string) => {
        pressed.push(key)
      },
    },
  })
  const session = Object.assign(new EventEmitter(), {
    async send(method: string) {
      switch (method) {
        case 'Page.enable':
        case 'DOM.enable':
          return {}
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: 'root', url: 'about:blank' } } }
        case 'Accessibility.getFullAXTree':
          return { nodes: [] }
        default:
          throw new Error(`Unexpected CDP call: ${method}`)
      }
    },
  })
  const tab = { tabId, page, session } as unknown as TabPage
  const watcher = new EpochWatcher(tabId)
  const registry = new RefRegistry(tabId)
  const state = { tab, watcher, registry }
  return { tab, page, pressed, state, tabs: new Map([[tabId, state]]) }
}

async function broker(t: TestContext, makeLive?: Parameters<typeof createDaemon>[3]) {
  isolatedEnv(t)
  let now = 0
  const locks = new LockManager(() => now)
  const { tab, page } = fixture()
  const closed: string[] = []
  let present = true
  let notify: Parameters<NonNullable<BrowserAdapter['onConnectionChange']>>[0]
  const adapter: BrowserAdapter = {
    profiles: async () => ({ alpha: 'ctx-1', beta: 'ctx-2' }),
    onConnectionChange(fn) {
      notify = fn
      return () => {}
    },
    listTabs: async () => (present ? [{ tabId: tab.tabId, profile: 'alpha', title: '', url: 'about:blank' }] : []),
    openTab: async () => tab,
    getPageByTargetId: async () => tab,
    closeTab: async id => {
      closed.push(id)
      present = false
      page.emit('close')
    },
  }
  const daemon = createDaemon(adapter, locks, undefined, makeLive)
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  t.after(() => daemon.stop())
  const address = daemon.server.address()
  assert.ok(address && typeof address === 'object')
  const base = `http://127.0.0.1:${address.port}`
  const post = (path: string, body = {}) =>
    fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: options.agentId, ...body }),
    })
  return {
    base,
    post,
    page,
    locks,
    closed,
    adapter,
    advance(ms: number) {
      now += ms
    },
    disconnect() {
      notify()
      notify(new Set(present ? ['target'] : []))
    },
    remove() {
      present = false
      page.emit('close')
    },
  }
}

test('MCP: reclaiming during grace preserves close rights across reconnect', async t => {
  const b = await broker(t)
  const client = new Client({ name: 'lease-test', version: '1' })
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ['src/mcp.ts'],
        env: { SKYDIVE_BROWSER_DAEMON_URL: b.base },
      }),
    )
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args })
      assert.ok(!result.isError, JSON.stringify(result.content))
      return JSON.parse(defined((result.content as { text: string }[])[0]).text)
    }
    const { tabId, agentId } = await call('tab_open', { profile: 'alpha', url: 'about:blank', ttlMs: 180_000 })
    b.advance(180_001)
    assert.deepEqual(b.locks.listByAgent(agentId), [])
    assert.deepEqual(await call('tab_claim', { tabId }), { tabId, agentId, expiresAt: 240_001 })
    // A Playwright page handle can close before the disconnect notification.
    b.page.emit('close')
    b.disconnect()
    b.advance(1000)
    assert.deepEqual(await call('tab_close', { tabId }), { closed: true })
    assert.deepEqual(b.closed, [tabId])
    assert.deepEqual(b.locks.listByAgent(agentId), [])
  } finally {
    await client.close()
  }
})

test('reconnect prunes a missing target even after its lease expired', async t => {
  const b = await broker(t)
  const { agentId } = await (await b.post('/tabs/open', { url: 'about:blank', ttlMs: 100 })).json()
  b.advance(101)
  assert.deepEqual(b.locks.listByAgent(agentId), [])
  b.remove()
  b.disconnect()
  assert.equal((await b.post(`/agents/${agentId}/release-all`)).status, 200)
  assert.deepEqual(b.closed, [])
})

test('the creator can still close a leased target after reconnect', async t => {
  const b = await broker(t)
  assert.equal((await b.post('/tabs/open', { url: 'about:blank' })).status, 200)
  b.page.emit('close')
  b.disconnect()
  assert.deepEqual(await (await b.post('/tabs/target/close')).json(), { closed: true })
  assert.deepEqual(b.closed, ['target'])
})

test('a real target close releases the lease; foreign and expired leases cannot close', async t => {
  const b = await broker(t)
  assert.equal((await b.post('/tabs/target/claim')).status, 200)
  assert.equal((await b.post('/tabs/target/close', { agentId: 'other' })).status, 423)
  b.advance(60_001)
  assert.equal((await b.post('/tabs/target/close')).status, 409)
  assert.equal((await b.post('/tabs/target/claim')).status, 200)
  b.remove()
  assert.equal((await b.post('/tabs/target/close')).status, 409)
  assert.deepEqual(b.closed, [])
})

test('a detached page does not release a listed target, and an old inventory cannot release a new lease', async t => {
  const b = await broker(t)
  assert.equal((await b.post('/tabs/target/claim')).status, 200)
  b.page.emit('close')
  assert.equal((await b.post('/tabs/target/claim', { agentId: 'other' })).status, 423)
  assert.equal((await b.post('/tabs/target/claim')).status, 200)
  const inventory = Promise.withResolvers<Awaited<ReturnType<BrowserAdapter['listTabs']>>>()
  const list = b.adapter.listTabs
  b.adapter.listTabs = () => inventory.promise
  b.page.emit('close')
  b.adapter.listTabs = list
  assert.equal((await b.post('/tabs/target/release')).status, 200)
  const next = { agentId: 'next' }
  assert.equal((await b.post('/tabs/target/claim', next)).status, 200)
  inventory.resolve([])
  assert.deepEqual(await (await b.post('/tabs/target/release', next)).json(), { released: true })
  assert.deepEqual(b.closed, [])
})

test('auto: a connection failure preserves every earlier mutation and the original open result', async () => {
  const { tabs, pressed } = fixture()
  const child = fixture('child')
  const open = 'open https://example.org'
  class Interrupted extends ScriptedLiveSession {
    protected override async generate() {
      if (this.stats.prompts === 4) throw new Error('Disconnected')
      await super.generate()
    }
  }
  const responses = new Interrupted([[open], ['t1 press Tab'], ['t1 press Escape']])
  const opencode = new ScriptedLiveSession([[open], ['t1 press Tab'], ['t1 press Escape'], ['done verified']])
  const auto = new AutoSession({ responses, opencode })
  let opens = 0
  const result = await new StreamOperator(tabs, auto).run('verify', {
    ...options,
    maxTurns: 16,
    operations: {
      open: async () => {
        opens++
        return child.state
      },
      close: async () => assert.fail(),
      popup: async () => assert.fail(),
    },
  })
  assert.equal(auto.providerUsed, 'opencode')
  assert.equal(auto.fallbackReason, 'connection')
  assert.equal(opens, 1)
  assert.deepEqual(pressed, ['Tab', 'Escape'])
  assert.equal(result.results.filter(r => r.code === 'LOOP_BLOCKED').length, 3)
  for (const tier of [responses, opencode])
    assert.match(defined(tier.observations[0]).text, /Task: verify[\s\S]+TAB t1/)
})

test('invalid DSL stops after three turns without switching providers', async () => {
  const invalid = () => new ScriptedLiveSession([['Nope.'], ['Again.'], ['Still loading.'], ['done late']])
  const explicit = Object.assign(invalid(), { reconnect: async () => assert.fail('unexpected reconnect') })
  const backup = invalid()
  for (const provider of [explicit, new AutoSession({ responses: invalid(), opencode: backup })]) {
    const result = await new StreamOperator(fixture().tabs, provider).run('verify', options)
    assert.equal(result.status, 'stuck')
    assert.equal(result.metrics.invalidDslTurns, 3)
  }
  assert.equal(backup.stats.prompts, 0)
})

test('split CRLF fences are ignored and quoted payloads survive chunk boundaries', async () => {
  const { tabs, pressed } = fixture()
  const live = new ScriptedLiveSession([
    ['`', '``browser-', 'dsl\r', '\nt1 type e99 "a\\n', '```', 'ts\\nb"\r\n``', '`'],
    ['```dsl\nt1 press Tab\n```'],
    ['```dsl\ndone "```"\n```'],
  ])
  const seen: string[] = []
  const result = await new StreamOperator(tabs, live).run('verify', {
    ...options,
    validate(cmd) {
      if (cmd.action === 'type') seen.push(cmd.text)
    },
  })
  assert.deepEqual(seen, ['a\n```ts\nb'])
  assert.deepEqual(pressed, ['Tab'])
  assert.equal(result.metrics.invalidDslTurns, 0)
  assert.equal(result.summary, '"```"')
})

test('prose, malformed fences and fence-only responses remain invalid', async () => {
  const { tabs, pressed } = fixture()
  const live = new ScriptedLiveSession([
    ['```dsl\nHere you go:\nt1 press Tab\n```'],
    ['``` dsl\ndone no'],
    ['```\n```'],
  ])
  const result = await new StreamOperator(tabs, live).run('verify', options)
  assert.equal(result.status, 'stuck')
  assert.equal(result.metrics.invalidDslTurns, 3)
  assert.deepEqual(pressed, [])
})

test('multiline summaries survive fences and split tokens; command-like suffixes are inert', async () => {
  const { tabs, pressed } = fixture()
  const live = new ScriptedLiveSession([['```dsl\ndo', 'ne first\r', '\n```\n\n  second \nt1 press Enter']])
  const result = await new StreamOperator(tabs, live).run('verify', options)
  assert.equal(result.metrics.invalidDslTurns, 0)
  assert.equal(result.summary, 'first\nsecond\nt1 press Enter')
  assert.deepEqual(pressed, [])
})

test('five action turns followed by multiline verification no longer produce eight invalid turns and stuck', async () => {
  const a = fixture(),
    b = fixture('other')
  const turns = [
    't2 press Tab\nt1 press Tab',
    't1 press Home\nt2 press Home',
    't1 press End',
    't2 press End\nt2 press Tab',
    't2 press Escape',
  ]
  const live = new ScriptedLiveSession([
    ...turns.map(commands => [`${commands}\n`, 'done tentative\n', 'second tab pending']),
    ...Array.from({ length: 3 }, () => ['done first tab verified\n', 'second tab verified']),
  ])
  const result = await new StreamOperator(new Map([...a.tabs, ...b.tabs]), live).run('verify', options)
  assert.equal(result.status, 'done')
  assert.equal(result.metrics.turns, 6)
  assert.equal(result.metrics.invalidDslTurns, 0)
  assert.equal(result.metrics.commandsExecuted, 8)
  assert.equal(result.summary, 'first tab verified\nsecond tab verified')
  for (const next of live.observations.slice(1))
    assert.match(next.text, /Actions executed; inspect updated observations/)
})

test('trailing commentary preserves the queued batch and cannot introduce commands', async () => {
  const { tabs, pressed } = fixture()
  const live = new ScriptedLiveSession([
    ['t1 press Tab\nt1 press Escape\nChecking the result.\nt1 press Enter'],
    ['done verified'],
  ])
  const result = await new StreamOperator(tabs, live).run('verify', options)
  assert.equal(result.metrics.invalidDslTurns, 0)
  assert.deepEqual(pressed, ['Tab', 'Escape'])
  assert.equal(result.summary, 'verified')
})

test('an incomplete eval never runs a prefix or consumes a following command', async () => {
  const live = new ScriptedLiveSession([['t1 eval (() => {\nt1 press Enter'], ['done verified']])
  const result = await new StreamOperator(fixture().tabs, live).run('verify', options)
  assert.equal(result.metrics.invalidDslTurns, 1)
  assert.equal(result.metrics.commandsExecuted, 0)
  assert.equal(result.summary, 'verified')
})

test('operator and HTTP default to ten turns; explicit budgets remain bounded', async t => {
  const live = () => new ScriptedLiveSession([...Array.from({ length: 10 }, () => ['t1 check_layout']), ['done late']])
  const result = await new StreamOperator(fixture().tabs, live()).run('verify', options)
  assert.equal(result.status, 'max_turns')
  assert.equal(result.metrics.turns, 10)
  const b = await broker(t, live)
  assert.equal((await b.post('/tabs/target/claim')).status, 200)
  const stream = (maxTurns?: number) => b.post('/stream', { task: 'verify', maxTurns })
  assert.equal((await (await stream()).json()).metrics.turns, 10)
  assert.equal((await (await stream(1)).json()).metrics.turns, 1)
  assert.equal((await (await stream(20)).json()).status, 'done')
  for (const limit of [0, 21]) assert.equal((await stream(limit)).status, 400)
})
