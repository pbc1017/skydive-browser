import assert from 'node:assert/strict'
import { type EventEmitter, once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { TabPage } from '../../src/broker/cdp.ts'
import { LockManager } from '../../src/broker/lock-manager.ts'
import { createDaemon } from '../../src/daemon.ts'
import { ScriptedLiveSession } from '../../src/engine/live-session.ts'
import { defined } from '../defined.ts'
import { fakeTab } from './tab-fixture.ts'

export async function dynamicFixture(
  t: TestContext,
  turns: string[] = [],
  onOpen?: (tab: TabPage) => void,
  factory?: Parameters<typeof createDaemon>[3],
  options?: Parameters<typeof createDaemon>[5],
) {
  const locks = new LockManager()
  const pages = new Map<string, TabPage>()
  const actions: string[] = []
  const live = new ScriptedLiveSession(turns.map(text => [text]))
  function add(tabId: string) {
    const tab = { ...fakeTab(), tabId }
    const events = tab.page as unknown as EventEmitter
    const pins = new Map<string, number>()
    const send = tab.session.send.bind(tab.session)
    Object.assign(tab.page, {
      goto: async () => {},
      waitForLoadState: async () => {},
      isClosed: () => false,
      context: () => ({
        newCDPSession: async () => ({
          send: async () => ({ targetInfo: { targetId: tabId } }),
          detach: async () => {},
        }),
      }),
      keyboard: {
        press: async (key: string) => {
          actions.push(`${tabId}:${key}`)
        },
      },
      locator(selector: string) {
        const id = pins.get(selector.split(' >> ')[0] ?? '')
        assert.ok(id)
        return {
          boundingBox: async () => null,
          hover: async () => {},
          press: (key: string) => tab.page.keyboard.press(key),
          click: async () => {
            actions.push(`${tabId}:${id}`)
            if (id === 6) events.emit('popup', defined(pages.get('child')).page)
          },
        }
      },
    })
    Object.assign(tab.session, {
      async send(
        method: string,
        params: {
          backendNodeId?: number
          objectId?: string
          arguments?: [{ value: string }, ...unknown[]]
        },
      ) {
        if (method === 'Page.bringToFront') return {}
        if (method === 'Accessibility.getFullAXTree') {
          const nodes = ['OK', 'Cancel', 'Delete', 'Message', 'Search', 'Details'].map((name, i) => ({
            nodeId: String(i + 1),
            backendDOMNodeId: i + 1,
            ignored: false,
            name: { value: name },
            role: { value: i === 3 || i === 4 ? 'textbox' : 'button' },
          }))
          return { nodes }
        }
        if (method === 'DOM.resolveNode') return { object: { objectId: String(params.backendNodeId) } }
        if (method === 'Runtime.callFunctionOn') {
          const id = Number(params.objectId)
          if (params.arguments) {
            const selector = `[data-skydive-pin="${params.arguments[0].value}"]`
            if (params.arguments.length === 1) pins.delete(selector)
            else pins.set(selector, id)
            return { result: { objectId: String(id) } }
          }
        }
        return send(method as 'Page.enable')
      },
    })
    pages.set(tabId, tab)
    return tab
  }
  const parent = add('parent')
  const child = add('child')
  const closed: string[] = []
  const daemon = createDaemon(
    {
      profiles: async () => ({ alpha: 'ctx-1', beta: 'ctx-2' }),
      listTabs: async () =>
        Array.from(pages.keys(), tabId => ({ profile: 'alpha', tabId, title: '', url: 'about:blank' })),
      getPageByTargetId: async id => defined(pages.get(id)),
      openTab: async (profile, url) => {
        assert.equal(url, 'about:blank')
        const tab = add(profile ?? 'default')
        onOpen?.(tab)
        return tab
      },
      closeTab: async id => {
        closed.push(id)
        ;(defined(pages.get(id)).page as unknown as EventEmitter).emit('close')
      },
    },
    locks,
    undefined,
    factory ?? (() => live),
    undefined,
    options,
  )
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  t.after(() => daemon.stop())
  const addr = daemon.server.address()
  assert.ok(addr && typeof addr === 'object')
  const request = (path: string, body = {}) =>
    fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method: 'POST',
      // Keep Node 22's fetch keep-alive timers out of the next fixture's mock clock.
      headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ agentId: 'a', ...body }),
    })
  const post = async (path: string, body = {}) => {
    const res = await request(path, body)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return res.json()
  }
  const dsl = (dsl: string) => post('/dsl', { dsl })
  return { post, request, dsl, parent, child, actions, closed, locks, live, base: `http://127.0.0.1:${addr.port}` }
}

export function isolatedEnv(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'skydive-env-'))
  const old = process.env
  process.env = { ...old, SKYDIVE_BROWSER_ENV_FILE: join(dir, 'env') }
  for (const key of Object.keys(process.env)) {
    if (/^(OPENAI_|ANTHROPIC_|GEMINI_|SKYDIVE_BROWSER_PROVIDER$)/.test(key)) delete process.env[key]
  }
  t.after(() => {
    process.env = old
    rmSync(dir, { recursive: true, force: true })
  })
  return dir
}
