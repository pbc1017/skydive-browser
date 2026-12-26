import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { chromium } from 'playwright-core'
import { CdpBroker } from '../src/broker/cdp.ts'
import { parseLine } from '../src/engine/dsl-parser.ts'

test('open accepts a URL alone or one validated profile', () => {
  const url = 'https://example.org'
  assert.deepEqual(parseLine(`open ${url}`), { action: 'open', url })
  for (const profile of ['a_B-1', 'x'.repeat(64)]) {
    assert.deepEqual(parseLine(`open ${profile} ${url}`), { action: 'open', profile, url })
  }
  for (const bad of ['x'.repeat(65), 'a.b', 'a/b', 'a b']) {
    assert.throws(() => parseLine(`open ${bad} ${url}`), SyntaxError)
  }
})

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'cdp hooks-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const log = join(dir, 'requests')
  writeFileSync(log, '')
  function script(name: string, code: string) {
    const path = join(dir, name)
    writeFileSync(path, `#!/usr/bin/env node\n${code}`, { mode: 0o700 })
    return path
  }
  const resolver = script('profiles.cjs', `console.log(JSON.stringify({ 'qa-2': 'ctx2' }))`)
  const opener = script(
    'open.cjs',
    `
    const record = line => require('node:fs').appendFileSync(${JSON.stringify(log)}, line+'\\n')
    record('start')
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {profile,url} = JSON.parse(line)
      record(profile + ':' + url)
      if (url === 'crash') process.exit(1)
      console.log(JSON.stringify({targetId:url}))
    })`,
  )
  const entries = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
  const requests: { method: string; params: Record<string, unknown> }[] = []
  const settings = { error: '', endpoint: '' }
  const inventory = new Map([
    ['one', 'ctx1'],
    ['two', 'ctx2'],
  ])
  const pages = new Map<string, object>()
  class Socket extends EventTarget {
    static OPEN = 1
    readyState = 1
    onmessage?: (event: { data: string }) => void
    constructor(url: string) {
      super()
      settings.endpoint = url
      queueMicrotask(() => this.dispatchEvent(new Event('open')))
    }
    send(raw: string) {
      const { id, method, params } = JSON.parse(raw)
      requests.push({ method, params })
      let result: object = {}
      let error: { message: string } | undefined
      if (method === 'Target.getTargets') {
        for (const line of entries()) {
          const [, url] = line.split(':')
          if (url && !['missing', 'crash'].includes(url)) inventory.set(url, url === 'wrong' ? 'ctx1' : 'ctx2')
        }
        result = {
          targetInfos: [...inventory].map(([targetId, browserContextId]) => ({
            type: 'page',
            targetId,
            browserContextId,
            title: '',
            url: 'about:blank',
          })),
        }
      }
      if (method === 'Target.createTarget') {
        if (settings.error) error = { message: settings.error }
        else result = { targetId: 'created' }
      }
      if (method === 'Target.attachToTarget') {
        const { targetId } = params
        pages.set(targetId, {
          isClosed: () => false,
          context: () => ({
            newCDPSession: async () =>
              Object.assign(new EventEmitter(), {
                send: async () => ({ targetInfo: { targetId } }),
                detach: async () => {},
              }),
          }),
        })
      }
      this.onmessage?.({ data: JSON.stringify({ id, result, error }) })
    }
    close() {}
  }
  function mockSocket(url: string) {
    return new Socket(url)
  }
  t.mock.method(globalThis, 'WebSocket', mockSocket)
  t.mock.method(chromium, 'connectOverCDP', async () => ({
    isConnected: () => true,
    on() {},
    contexts: () => [{ pages: () => [...pages.values()] }],
  }))
  const connect = async (env: NodeJS.ProcessEnv = {}) => {
    const broker = await CdpBroker.connect({ env: { SKYDIVE_BROWSER_CDP_URL: 'ws://fixture.invalid', ...env } })
    t.after(() => broker.disconnect())
    return broker
  }
  return { connect, settings, requests, entries, resolver, opener }
}

test('default CDP discovery, unfiltered list and background creation without a context override', async t => {
  const { connect, requests, settings } = fixture(t)
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    assert.equal(url.href, 'http://127.0.0.1:9222/json/version')
    return Response.json({ webSocketDebuggerUrl: 'ws://fixture.invalid/discovered' })
  })
  const broker = await connect({ SKYDIVE_BROWSER_CDP_URL: undefined })
  assert.equal(settings.endpoint, 'ws://fixture.invalid/discovered')
  assert.deepEqual(await broker.profiles(), { default: 'ctx1' })
  assert.deepEqual(
    (await broker.listTabs()).map(t => t.tabId),
    ['one', 'two'],
  )
  assert.deepEqual(
    (await broker.listTabs('default')).map(t => t.tabId),
    ['one'],
  )
  assert.equal(
    requests.some(r => r.method === 'Target.attachToTarget'),
    false,
  )
  await broker.openTab(undefined, 'about:blank')
  assert.deepEqual(
    requests.filter(r => r.method === 'Target.attachToTarget').map(r => r.params.targetId),
    ['created'],
  )
  assert.deepEqual(requests.find(r => r.method === 'Target.createTarget')?.params, {
    url: 'about:blank',
    background: true,
  })
})

test('JSON and executable profiles validate names and never fall through to another context', async t => {
  const { connect, resolver, opener, requests, entries, settings } = fixture(t)
  await assert.rejects(connect({ SKYDIVE_BROWSER_PROFILES: '{"bad.name":"ctx1"}' }), /Invalid browser profile/)
  for (const config of [
    { SKYDIVE_BROWSER_PROFILES: '{"qa-2":"ctx2"}' },
    { SKYDIVE_BROWSER_PROFILE_RESOLVER: resolver },
  ]) {
    const broker = await connect({ ...config, SKYDIVE_BROWSER_TAB_OPENER: opener })
    assert.deepEqual(
      (await broker.listTabs('qa-2')).map(t => t.tabId),
      ['two'],
    )
    await assert.rejects(broker.openTab('constructor', 'about:blank'), /Unknown profile/)
    await broker.openTab('qa-2', 'about:blank')
    settings.error = 'Permission denied'
    await assert.rejects(broker.openTab('qa-2', 'about:blank'), /Permission denied/)
    settings.error = ''
  }
  assert.equal(requests.filter(r => r.method === 'Target.createTarget').length, 4)
  assert.deepEqual(entries(), [])
})

test('opener serializes JSON lines, verifies fresh target contexts and restarts only for a new request', async t => {
  const { connect, opener, entries, settings, requests } = fixture(t)
  settings.error = 'Cannot find browser context with id ctx2'
  const env = { SKYDIVE_BROWSER_PROFILES: '{"qa":"ctx2"}' }
  const direct = await connect(env)
  await assert.rejects(direct.openTab('qa', 'none'), { message: settings.error })
  const broker = await connect({ ...env, SKYDIVE_BROWSER_TAB_OPENER: opener })
  const open = (url: string) => broker.openTab('qa', url)
  assert.deepEqual(
    (await Promise.all([open('new1'), open('new2')])).map(t => t.tabId),
    ['new1', 'new2'],
  )
  for (const invalid of ['wrong', 'missing', 'two']) await assert.rejects(open(invalid), /Unverified/)
  await assert.rejects(open('crash'), { code: 'TAB_OPENER_FAILED', message: /outcome unknown/ })
  assert.equal((await open('new3')).tabId, 'new3')
  assert.deepEqual(entries(), [
    'start',
    'qa:new1',
    'qa:new2',
    'qa:wrong',
    'qa:missing',
    'qa:two',
    'qa:crash',
    'start',
    'qa:new3',
  ])
  assert.deepEqual(
    requests.filter(r => r.method === 'Target.attachToTarget').map(r => r.params.targetId),
    ['new1', 'new2', 'new3'],
  )
  assert.ok(!requests.some(r => r.method === 'Target.closeTarget'))
})
