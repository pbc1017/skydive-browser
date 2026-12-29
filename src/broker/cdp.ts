import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { type Browser, type CDPSession, type ConnectOverCDPTransport, chromium, type Page } from 'playwright-core'
import { z } from 'zod'
import { executable } from '../shared/entrypoint.ts'
import { safeText, safeUrl } from '../shared/sanitize.ts'
import { type ProfileMap, profilePattern, type TabInfo } from '../types.ts'
import type { FrameSessions } from './frames.ts'
import type { TabEvents } from './tab-events.ts'

export interface TabPage {
  tabId: string
  page: Page
  session: CDPSession
  frames?: FrameSessions
  events?: TabEvents
  downloadSource?: 'browser' | 'page'
}

export interface BrowserAdapter {
  onConnectionChange?(listener: (targets?: ReadonlySet<string>) => void): () => void
  ensureConnected?(): Promise<void>
  actionFailed?(error: unknown): void
  readTab?<T>(id: string, read: (tab: TabPage) => Promise<T>): Promise<T>
  profiles(): Promise<ProfileMap>
  listTabs(profile?: string): Promise<TabInfo[]>
  listTidyTabs?(profile?: string): Promise<TabInfo[]>
  openTab(profile: string | undefined, url: string): Promise<TabPage>
  getPageByTargetId(targetId: string): Promise<TabPage>
  watchPopupTargets?(openerId: string, created: (targetId: string) => void): Promise<() => void>
  closeTab(targetId: string): Promise<void>
  closeOpener?(): Promise<void>
}

const target = z.object({
  targetId: z.string(),
  type: z.string(),
  browserContextId: z.string().optional(),
  title: z.string(),
  url: z.string(),
})
const run = promisify(execFile)
const profileMap = z.record(z.string().regex(profilePattern), z.string().min(1))
const opened = z.object({ targetId: z.string().min(1) })

function parseProfiles(json: string) {
  try {
    return profileMap.parse(JSON.parse(json))
  } catch {
    throw new Error('Invalid browser profile map')
  }
}

export class TabOpenerError extends Error {
  readonly code = 'TAB_OPENER_FAILED'
  constructor() {
    super('Tab opener failed; creation outcome unknown. Check the profile connection and list tabs before retrying.')
  }
}

export class TabAttachTimeout extends Error {
  readonly code = 'TAB_ATTACH_TIMEOUT'
  constructor() {
    super('Timed out waiting for the requested page. List tabs to verify the target.')
  }
}

// The protocol has no request IDs. Only one request may be outstanding, and
// a broken pipe invalidates its outcome even when a new child can be started.
class TabOpener {
  private path: string
  private child?: ReturnType<TabOpener['start']>
  private pending?: ReturnType<typeof Promise.withResolvers<string>>
  private tail = Promise.resolve()
  private closed = false

  constructor(path: string) {
    this.path = path
  }

  private start() {
    const child = spawn(...executable(this.path), { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
    const fail = () => {
      if (child !== this.child) return
      this.child = undefined
      this.pending?.reject(new TabOpenerError())
      this.pending = undefined
      child.kill()
    }
    child.once('error', fail)
    child.once('exit', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.once('close', fail)
    lines.on('line', line => {
      if (child !== this.child) return
      if (!this.pending) return fail()
      try {
        this.pending.resolve(opened.parse(JSON.parse(line)).targetId)
        this.pending = undefined
      } catch {
        fail()
      }
    })
    return Object.assign(child, { fail })
  }

  open(profile: string, url: string) {
    const job = this.tail.then(async () => {
      if (this.closed) throw new Error('Tab opener closed')
      this.child ??= this.start()
      const child = this.child
      const reply = Promise.withResolvers<string>()
      this.pending = reply
      const timer = setTimeout(child.fail, 15_000)
      try {
        child.stdin.write(`${JSON.stringify({ profile, url })}\n`)
        return await reply.promise
      } finally {
        clearTimeout(timer)
      }
    })
    this.tail = job.then(
      () => {},
      () => {},
    )
    return job
  }

  async close() {
    this.closed = true
    this.child?.fail()
    await this.tail
  }
}

// Playwright normally auto-attaches to every existing page. Share the socket
// but attach explicitly only on getPageByTargetId. Reserve negative IDs for
// broker requests; Playwright uses positive IDs.
class TargetSocket implements ConnectOverCDPTransport {
  onmessage?: (message: object) => void
  onclose?: () => void
  disconnected?: () => void
  get connected() {
    return this.ws.readyState === WebSocket.OPEN
  }
  private lastMessage = Date.now()
  get idle() {
    return Date.now() - this.lastMessage >= 60_000
  }
  private readonly ws: WebSocket
  private sequence = 0
  private discovery?: Promise<unknown>
  private openers = new Map<string, (targetId: string) => void>()
  private pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>()

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.onmessage = event => {
      this.lastMessage = Date.now()
      const message = JSON.parse(event.data)
      const { id, error, result } = message
      if (message.method === 'Target.targetCreated' && !message.sessionId) {
        const info = message.params.targetInfo
        if (info.type === 'page' && info.openerId) this.openers.get(info.openerId)?.(info.targetId)
        return
      }
      if (!(id < 0)) return this.onmessage?.(message)
      const request = this.pending.get(id)
      if (error) request?.reject(new Error(error.message))
      else request?.resolve(result)
    }
    ws.onclose = () => {
      this.disconnected?.()
      this.openers.clear()
      for (const request of this.pending.values()) request.reject(new Error('CDP disconnected'))
      this.onclose?.()
    }
  }

  static async connect(url: string) {
    const signal = AbortSignal.timeout(10_000)
    let endpoint = url
    if (!/^wss?:/.test(url)) {
      const response = await fetch(new URL('/json/version', url), { signal })
      if (!response.ok) throw new Error(`CDP discovery: HTTP ${response.status}`)
      endpoint = z.object({ webSocketDebuggerUrl: z.string() }).parse(await response.json()).webSocketDebuggerUrl
    }
    const ws = new WebSocket(endpoint)
    try {
      await Promise.race([
        once(ws, 'open', { signal }),
        once(ws, 'error', { signal }).then(() => {
          throw new Error('CDP WebSocket connection failed')
        }),
      ])
      return new TargetSocket(ws)
    } catch (e) {
      ws.close()
      throw e
    }
  }

  send(message: { id?: number; method?: string; sessionId?: string }) {
    if (!message.sessionId && message.method === 'Target.setAutoAttach') {
      queueMicrotask(() => this.onmessage?.({ id: message.id, result: {} }))
      return
    }
    if (message.method === 'Browser.close') return this.close()
    this.ws.send(JSON.stringify(message))
  }

  // Root auto-attach is deliberately disabled. Ignore the initial inventory:
  // only NEW children of a currently monitored opener may be attached.
  async watchPopupTargets(openerId: string, created: (targetId: string) => void) {
    this.discovery ??= this.request('Target.setDiscoverTargets', { discover: true, filter: [{ type: 'page' }] }).catch(
      error => {
        this.discovery = undefined
        throw error
      },
    )
    await this.discovery
    this.openers.set(openerId, created)
    return () => {
      this.openers.delete(openerId)
      if (!this.openers.size) {
        this.discovery = undefined
        void this.request('Target.setDiscoverTargets', { discover: false }).catch(() => {})
      }
    }
  }

  async request(
    method:
      | 'Target.getTargets'
      | 'Target.createTarget'
      | 'Target.closeTarget'
      | 'Target.attachToTarget'
      | 'Target.setDiscoverTargets',
    params = {},
  ) {
    if (this.ws.readyState !== WebSocket.OPEN) throw new Error('CDP socket closed')
    const id = --this.sequence
    const request = Promise.withResolvers<unknown>()
    const timer = setTimeout(() => request.reject(new Error(`${method} timed out`)), 10_000)
    this.pending.set(id, request)
    try {
      this.ws.send(JSON.stringify({ id, method, params }))
      return await request.promise
    } finally {
      this.pending.delete(id)
      clearTimeout(timer)
    }
  }

  close() {
    this.ws.close()
  }
}

// All handles belong to one socket. A late event or attach completion from an
// old connection must never modify the replacement connection's caches.
class Connection {
  readonly socket: TargetSocket
  private mapping?: Promise<ProfileMap>
  private browser?: Browser
  private connecting?: Promise<Browser>
  private readonly pages = new Map<string, TabPage>()
  private readonly identities = new WeakMap<Page, string>()
  private readonly attaching = new Map<string, Promise<TabPage>>()
  private probe?: Promise<void>
  private stopDownloads?: () => void

  private readonly resolver?: string
  constructor(socket: TargetSocket, contextIds?: ProfileMap, resolver?: string) {
    this.socket = socket
    this.resolver = resolver
    if (contextIds) this.mapping = Promise.resolve(contextIds)
  }

  get connected() {
    return this.socket.connected && (!this.browser || this.browser.isConnected())
  }

  // After sleep the OS can still report OPEN until a round trip fails.
  checkIdle() {
    if (!this.socket.idle) return
    this.probe ??= this.targets()
      .then(() => {})
      .finally(() => {
        this.probe = undefined
      })
    return this.probe
  }

  async targets() {
    return z.object({ targetInfos: z.array(target) }).parse(await this.socket.request('Target.getTargets')).targetInfos
  }

  async profiles(targets?: Awaited<ReturnType<Connection['targets']>>): Promise<ProfileMap> {
    if (this.mapping) return { ...(await this.mapping) }
    if (!this.resolver) {
      const page = (targets ?? (await this.targets())).find(t => t.type === 'page')
      return page ? { default: page.browserContextId ?? '' } : {}
    }
    this.mapping = run(...executable(this.resolver), { timeout: 10_000, encoding: 'utf8', windowsHide: true })
      .then(
        ({ stdout }) => parseProfiles(stdout),
        () => {
          throw new Error('Profile resolver failed')
        },
      )
      .catch(error => {
        this.mapping = undefined
        throw error
      })
    return { ...(await this.mapping) }
  }

  context(profile: string, contexts: ProfileMap) {
    if (!profilePattern.test(profile) || !Object.hasOwn(contexts, profile)) throw new Error('Unknown profile')
    return contexts[profile] || undefined
  }

  async listTidyTabs(profile?: string) {
    const targets = await this.targets()
    const contexts = await this.profiles(targets)
    const context = profile === undefined ? undefined : this.context(profile, contexts)
    const tabs: TabInfo[] = []
    for (const t of targets) {
      if (t.type === 'page' && (profile === undefined || context === t.browserContextId)) {
        const name = profile ?? Object.keys(contexts).find(n => contexts[n] === (t.browserContextId ?? ''))
        tabs.push({ profile: name, tabId: t.targetId, title: t.title, url: t.url })
      }
    }
    return tabs
  }

  async getPageByTargetId(targetId: string): Promise<TabPage> {
    const existing = this.pages.get(targetId)
    if (existing && !existing.page.isClosed()) return existing
    this.pages.delete(targetId)
    let pending = this.attaching.get(targetId)
    if (!pending) {
      pending = this.attach(targetId).finally(() => this.attaching.delete(targetId))
      this.attaching.set(targetId, pending)
    }
    return pending
  }

  private async watchDownloads(browser: Browser) {
    const session = await browser.newBrowserCDPSession()
    try {
      // Events are session-wide, but behavior belongs to a browser context.
      // Changing even "default" on the user's context can cancel downloads.
      const { browserContextId } = await session.send('Target.createBrowserContext', { disposeOnDetach: true })
      if (!browserContextId) throw new Error('Missing temporary browser context')
      try {
        await session.send('Browser.setDownloadBehavior', {
          browserContextId,
          behavior: 'default',
          eventsEnabled: true,
        })
      } finally {
        await session.send('Target.disposeBrowserContext', { browserContextId })
      }
    } catch (error) {
      await session.detach().catch(() => {})
      throw error
    }
    const begin = (event: Parameters<TabEvents['begin']>[0] & { frameId: string }) => {
      const tab = this.pages.get(event.frameId) ?? [...this.pages.values()].find(t => t.frames?.owns(event.frameId))
      tab?.events?.begin(event)
    }
    const progress = (event: Parameters<TabEvents['progress']>[0]) => {
      if (event.state === 'inProgress') return
      for (const tab of this.pages.values()) tab.events?.progress(event)
    }
    session.on('Browser.downloadWillBegin', begin)
    session.on('Browser.downloadProgress', progress)
    return () => {
      session.off('Browser.downloadWillBegin', begin)
      session.off('Browser.downloadProgress', progress)
      void session.detach().catch(() => {})
    }
  }

  private async attach(targetId: string) {
    this.connecting ??= chromium
      .connectOverCDP(this.socket, { noDefaults: true })
      .then(async browser => {
        this.browser = browser
        browser.on('disconnected', () => this.socket.disconnected?.())
        this.stopDownloads = await this.watchDownloads(browser).catch(() => undefined)
        return browser
      })
      .catch(error => {
        this.connecting = undefined
        throw error
      })
    const browser = await this.connecting
    if (!this.connected) throw new Error('CDP disconnected')
    await this.socket.request('Target.attachToTarget', { targetId, flatten: true })
    const seen = new Set<Page>()
    const deadline = Date.now() + 15_000
    do {
      if (!this.connected) throw new Error('CDP disconnected')
      for (const page of browser.contexts().flatMap(c => c.pages())) {
        if (seen.has(page) || page.isClosed()) continue
        seen.add(page)
        // Parallel opens used to reattach to every previously mapped page
        // before inspecting the newly published target. Reuse identity only,
        // never a detached CDP session.
        const known = this.identities.get(page)
        if (known && known !== targetId) continue
        let session: CDPSession | undefined
        try {
          session = await page.context().newCDPSession(page)
          const { targetInfo } = await session.send('Target.getTargetInfo')
          this.identities.set(page, targetInfo.targetId)
          if (targetInfo.targetId !== targetId) continue
          const cached = this.pages.get(targetId)
          if (cached) return cached
          // Restricted CDP endpoints may prohibit temporary browser contexts.
          // Page events still report completion, without a filesystem path.
          if (!this.stopDownloads) await session.send('Page.enable').catch(() => {})
          const tab: TabPage = {
            tabId: targetId,
            session,
            page,
            downloadSource: this.stopDownloads ? 'browser' : 'page',
          }
          this.pages.set(targetId, tab)
          session.once('close', () => {
            if (this.pages.get(targetId) === tab) this.pages.delete(targetId)
          })
          return tab
        } catch (error) {
          if (!page.isClosed()) throw error
        } finally {
          if (session && session !== this.pages.get(targetId)?.session) await session.detach().catch(() => {})
        }
      }
      // CDP can acknowledge createTarget before Playwright publishes the page.
      await new Promise(resolve => setTimeout(resolve, 40))
    } while (Date.now() < deadline)
    throw new TabAttachTimeout()
  }

  dispose() {
    this.socket.disconnected = undefined
    this.stopDownloads?.()
    for (const tab of this.pages.values()) {
      tab.events?.dispose()
      tab.frames?.dispose()
    }
    this.pages.clear()
    this.attaching.clear()
    this.socket.close()
  }
}

function transportClosed(error: unknown) {
  if (!(error instanceof Error)) return false
  return /(?:browser|session|connection|CDP socket) (?:has been )?closed|CDP disconnected|WebSocket is not open|ECONNRESET|Target\.getTargets timed out/i.test(
    `${(error as NodeJS.ErrnoException).code} ${error.message}`,
  )
}

export class CdpBroker implements BrowserAdapter {
  private readonly url: string
  private readonly contexts?: ProfileMap
  private current?: Connection
  private connecting?: Promise<Connection>
  private closed = false
  private readonly listeners = new Set<(targets?: ReadonlySet<string>) => void>()
  private readonly opener?: TabOpener
  private readonly resolver?: string

  private constructor(url: string, env: NodeJS.ProcessEnv, contexts?: ProfileMap) {
    this.url = url
    this.contexts = contexts
      ? profileMap.parse(contexts)
      : env.SKYDIVE_BROWSER_PROFILES !== undefined
        ? parseProfiles(env.SKYDIVE_BROWSER_PROFILES)
        : undefined
    // Optional multi-context hook: resolve profile names once per connection
    // when the caller hasn't supplied a static map.
    this.resolver = env.SKYDIVE_BROWSER_PROFILE_RESOLVER
    // Custom Chromium hosts can provide a persistent opener for named contexts.
    if (env.SKYDIVE_BROWSER_TAB_OPENER) this.opener = new TabOpener(env.SKYDIVE_BROWSER_TAB_OPENER)
  }

  static async connect({
    env = process.env,
    cdpUrl = env.SKYDIVE_BROWSER_CDP_URL ?? 'http://127.0.0.1:9222',
    contextIds,
  }: {
    env?: NodeJS.ProcessEnv
    cdpUrl?: string
    contextIds?: ProfileMap
  } = {}) {
    const adapter = new CdpBroker(cdpUrl, env, contextIds)
    await adapter.establish(false)
    return adapter
  }

  onConnectionChange(listener: (targets?: ReadonlySet<string>) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private invalidate(connection: Connection) {
    if (connection !== this.current) return
    this.current = undefined
    // Detach page-close listeners before Playwright reports synthetic closes.
    for (const listener of this.listeners) listener()
    connection.dispose()
  }

  private async establish(reconnect: boolean) {
    const socket = await TargetSocket.connect(this.url)
    const connection = new Connection(socket, this.contexts, this.resolver)
    try {
      const targets = reconnect ? await connection.targets() : undefined
      if (this.closed || !connection.connected) throw new Error('CDP disconnected')
      socket.disconnected = () => this.invalidate(connection)
      this.current = connection
      if (targets) {
        const pages = new Set(targets.filter(t => t.type === 'page').map(t => t.targetId))
        for (const listener of this.listeners) listener(pages)
      }
      return connection
    } catch (error) {
      connection.dispose()
      throw error
    }
  }

  private async connection() {
    if (this.closed) throw new Error('Adapter stopped')
    if (this.current?.connected) return this.current
    if (this.current) this.invalidate(this.current)
    this.connecting ??= this.establish(true).finally(() => {
      this.connecting = undefined
    })
    return this.connecting
  }

  async ensureConnected() {
    await this.read(async () => {})
  }

  actionFailed(error: unknown) {
    if (this.current && transportClosed(error)) this.invalidate(this.current)
  }

  private async read<T>(operation: (connection: Connection) => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const connection = await this.connection()
      try {
        await connection.checkIdle()
        const result = await operation(connection)
        if (this.current !== connection || !connection.connected) throw new Error('CDP disconnected')
        return result
      } catch (error) {
        if (!transportClosed(error) && connection.connected && this.current === connection) throw error
        this.invalidate(connection)
        if (attempt) throw error
      }
    }
  }

  profiles() {
    return this.read(c => c.profiles())
  }
  // Only tidy may compare raw URLs. Never expose this inventory through /tabs.
  listTidyTabs(profile?: string) {
    return this.read(c => c.listTidyTabs(profile))
  }
  async listTabs(profile?: string) {
    return (await this.listTidyTabs(profile)).map(t => ({ ...t, title: safeText(t.title), url: safeUrl(t.url) }))
  }
  getPageByTargetId(id: string) {
    return this.read(c => c.getPageByTargetId(id))
  }
  readTab<T>(id: string, read: (tab: TabPage) => Promise<T>) {
    return this.read(async c => read(await c.getPageByTargetId(id)))
  }

  async watchPopupTargets(openerId: string, created: (targetId: string) => void) {
    return (await this.connection()).socket.watchPopupTargets(openerId, created)
  }

  async openTab(profile: string | undefined, url: string) {
    // Probe a potentially idle socket before sending the non-idempotent create.
    const { connection, browserContextId, targets } = await this.read(async connection => {
      const targets = await connection.targets()
      const browserContextId =
        profile === undefined ? undefined : connection.context(profile, await connection.profiles(targets))
      return { connection, browserContextId, targets }
    })
    let targetId: string
    try {
      const result = await connection.socket.request('Target.createTarget', { url, browserContextId, background: true })
      targetId = opened.parse(result).targetId
    } catch (error) {
      if (transportClosed(error)) this.invalidate(connection)
      if (
        !this.opener ||
        !profile ||
        !browserContextId ||
        !(error instanceof Error && /^(?:Failed to|Cannot) find browser context\b/.test(error.message))
      )
        throw error
      targetId = await this.opener.open(profile, url)
      if (
        targets.some(t => t.targetId === targetId) ||
        !(await this.read(async c =>
          (
            await c.targets()
          ).some(t => t.type === 'page' && t.targetId === targetId && t.browserContextId === browserContextId),
        ))
      ) {
        throw new Error('Unverified tab opener target')
      }
    }
    try {
      return await this.getPageByTargetId(targetId)
    } catch (error) {
      await this.closeTab(targetId).catch(() => {})
      throw error
    }
  }

  async closeTab(targetId: string) {
    const connection = await this.connection()
    try {
      z.object({ success: z.literal(true) }).parse(await connection.socket.request('Target.closeTarget', { targetId }))
    } catch (error) {
      if (transportClosed(error)) this.invalidate(connection)
      throw error
    }
  }

  async closeOpener() {
    await this.opener?.close()
  }

  async disconnect() {
    this.closed = true
    if (this.current) this.invalidate(this.current)
    await this.connecting?.catch(() => {})
    await this.closeOpener()
  }
}
