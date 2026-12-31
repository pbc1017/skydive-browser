import { createHash, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { z } from 'zod'
import { type BrowserAdapter, CdpBroker, TabAttachTimeout, TabOpenerError, type TabPage } from './broker/cdp.ts'
import { LeaseRequiredError, LockManager, TabLockedError } from './broker/lock-manager.ts'
import { ensureCommittedNavigation, UncommittedNavigation } from './broker/navigation.ts'
import { trackEvents } from './broker/tab-events.ts'
import { type TidyOptions, tidyTabs } from './broker/tab-tidy.ts'
import { configuredProvider, localEnv, providers } from './config/env.ts'
import { type Command, LineParser } from './engine/dsl-parser.ts'
import { OpenCodeServer } from './engine/opencode-server.ts'
import { measureLayout } from './engine/page-actions.ts'
import {
  AutoSession,
  canonicalProvider,
  LiveError,
  liveProvider,
  openAICompatibleConfigured,
  ProviderInterrupted,
  ResponsesWsPool,
  ScriptedStreamProvider,
  type StreamingProvider,
} from './engine/providers.ts'
import { StreamOperator } from './engine/stream-operator.ts'
import { compactResults, type Observation, type TabOperations } from './engine/tab-router.ts'
import { EpochWatcher } from './guard/epoch-watcher.ts'
import { diffSnapshots } from './observation/ax-diff.ts'
import { InvalidSelector, scopeIds, takeSnapshot } from './observation/ax-snapshot.ts'
import { collectDiagnostics, consoleOptions, networkOptions } from './observation/diagnostics.ts'
import { RefRegistry } from './observation/ref-registry.ts'
import { SnapshotCache } from './observation/snapshot-cache.ts'
import { isMain } from './shared/entrypoint.ts'
import { safeText } from './shared/sanitize.ts'
import { streamTarget, validateStreamTarget } from './shared/stream-target.ts'
import { type BrowserProfile, navigationWaits, profilePattern } from './types.ts'

const id = z.string().trim().min(1).max(256)
const profile = z.string().regex(profilePattern).optional()
const tidyInput = z.strictObject({ apply: z.boolean().optional(), profile, keepDeadLocal: z.boolean().optional() })
const agent = z.object({ agentId: id })
const sessionRoute = /^\/tabs\/([^/]+)\/(eval|cookies|focus)$/
const sessionAgent = agent.strict()
const evaluate = sessionAgent.extend({ expression: z.string().refine(text => !!text.trim()) })
const cookies = sessionAgent.extend({
  urls: z
    .array(z.url({ protocol: /^https?$/ }))
    .min(1)
    .optional(),
})
const maxEvalBytes = 1024 * 1024
const sessionTimeout = 30_000
const readConsole = agent.extend(consoleOptions)
const readNetwork = agent.extend(networkOptions)
const claim = agent.extend({
  ttlMs: z
    .number()
    .int()
    .positive()
    .max(2 ** 31 - 1)
    .default(60_000),
})
const open = claim.extend({
  keepOpen: z.boolean().default(false),
  profile,
  waitUntil: z.enum(navigationWaits).default('commit'),
  url: streamTarget.url.unwrap(),
})
const output = { compact: z.boolean().default(true), verbose: z.boolean().optional() }
const budget = { maxNodes: z.int().min(1).max(2000).optional(), maxLabelChars: z.int().min(1).max(2048).optional() }
const snapshot = agent.extend({
  ...output,
  ...budget,
  selector: z.string().optional(),
  query: z.string().optional(),
  diff: z.boolean().default(false),
  forceRefresh: z.boolean().default(false),
})
const check = agent.extend({ ref: z.string().regex(/^e[1-9]\d*$/), expectedEpoch: z.int().positive().optional() })
const run = agent.extend({
  ...budget,
  tabIds: z.array(id).min(1).optional(),
  allowDestructive: z.boolean().optional(),
  approvalTokens: z.array(z.string()).optional(),
})
const dsl = run.extend({ ...output, dsl: z.string().min(1), requestId: id.optional() })
const stream = run
  .extend({
    ...streamTarget,
    async: z.boolean().default(false),
    task: z.string().min(1),
    provider: z.enum(providers).optional(),
    model: id.optional(),
    maxTurns: z.int().min(1).max(20).default(10),
  })
  .superRefine(validateStreamTarget)

class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

class ActionDisconnected extends Error {
  readonly code = 'CDP_DISCONNECTED'
  constructor() {
    super('CDP disconnected during execution. Verify the tab before retrying.')
  }
}

function isPublicBrokerError(error: unknown) {
  return (
    error instanceof UncommittedNavigation ||
    error instanceof ActionDisconnected ||
    error instanceof TabOpenerError ||
    error instanceof TabAttachTimeout
  )
}

function sessionInput(op: string, body: unknown) {
  if (op === 'eval') return { op, ...evaluate.parse(body) } as const
  if (op === 'cookies') return { op, ...cookies.parse(body) } as const
  return { op: 'focus', ...sessionAgent.parse(body) } as const
}

async function dispatchSessionAction(session: TabPage['session'], input: ReturnType<typeof sessionInput>) {
  if (input.op === 'focus') {
    await session.send('Page.bringToFront')
    return { ok: true }
  }
  if (input.op === 'cookies') {
    const { urls } = input
    const { cookies } = await session.send('Network.getCookies', urls ? { urls } : {})
    return {
      ok: true,
      cookies: cookies.map(({ name, value, domain, path, expires, httpOnly, secure, sameSite }) => ({
        name,
        value,
        domain,
        path,
        expires,
        httpOnly,
        secure,
        sameSite,
      })),
    }
  }
  const { result, exceptionDetails } = await session.send('Runtime.evaluate', {
    expression: input.expression,
    awaitPromise: true,
    returnByValue: true,
    timeout: sessionTimeout,
  })
  // Exception descriptions and protocol errors can quote the expression or its result.
  if (exceptionDetails || result.subtype === 'error') throw new HttpError(422, 'Evaluation failed')
  if (result.type === 'undefined') return { ok: true, value: null }
  // Chromium can send a function as type "function" with an empty object value.
  if (
    result.unserializableValue !== undefined ||
    result.value === undefined ||
    ['function', 'symbol', 'bigint'].includes(result.type)
  ) {
    throw new HttpError(422, 'Evaluation result is not JSON')
  }
  const value = result.value
  if (
    (typeof value === 'string' && value.length > maxEvalBytes) ||
    Buffer.byteLength(JSON.stringify(value)) > maxEvalBytes
  ) {
    throw new HttpError(413, 'Evaluation result exceeds 1 MiB')
  }
  return { ok: true, value }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 65536) throw new HttpError(413, 'Body too large')
    chunks.push(chunk)
  }
  if (!size) return {}
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError(415, 'Expected application/json')
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new HttpError(400, 'Invalid JSON')
  }
}

interface StreamRun {
  agentId: string
  controller: AbortController
  operator?: StreamOperator
  pending: string[]
  state: { runId: string; status: string; error?: string; code?: string }
  work?: Promise<unknown>
}

class StreamFailure extends HttpError {
  readonly details: StreamRun['state']
  constructor(status: number, details: StreamRun['state']) {
    super(status, 'Stream failed')
    this.details = details
  }
}

function conflictAdvice(message: string) {
  if (message.includes('in progress'))
    return { retryable: true, nextAction: 'Wait for the current operation to finish, then retry.' }
  if (message.includes('Claim tab') || message.includes('leased') || message.includes('Unleased'))
    return {
      retryable: true,
      nextAction: 'Check ownership, claim available tabs with tab_claim, then resume stream_task with distinct tabIds.',
    }
  return { retryable: false, nextAction: 'Check the request and current tab or stream status before continuing.' }
}

function streamFailure(run: StreamRun, error: unknown, opening: boolean) {
  const cause = error instanceof ProviderInterrupted ? error.cause : error
  const info = run.operator?.diagnostics() ?? {
    stage: opening ? 'open' : 'attach',
    transport: 'cdp',
    commandsExecuted: 0,
    dispatched: opening,
    lastObservation: null,
    fallbackReason: null,
  }
  const conflict = cause instanceof LeaseRequiredError || (cause instanceof HttpError && cause.status === 409)
  const broker = isPublicBrokerError(cause)
  const cdp = broker || conflict || ['observe', 'action', 'open', 'attach'].includes(info.stage)
  const transport = cdp ? 'cdp' : info.transport
  const reason = cause instanceof LiveError ? cause.code : 'failed'
  const suffix = reason === 'response_failed' ? 'failed' : reason
  const code = broker ? cause.code : conflict ? 'LEASE_CONFLICT' : `${transport}_${info.stage}_${suffix}`.toUpperCase()
  const retryable =
    !info.dispatched &&
    (conflict || reason === 'connection' || reason === 'timeout' || cause instanceof ActionDisconnected)
  Object.assign(run.state, info, {
    transport,
    code,
    retryable,
    error: broker ? cause.message : conflict ? 'Check tab ownership' : `${transport} ${info.stage}: ${reason}`,
    nextAction: info.dispatched
      ? 'Inspect the browser for prior effects before resuming stream_task. Do not repeat uncertain actions.'
      : conflict
        ? conflictAdvice('Claim tab').nextAction
        : retryable
          ? 'Retry stream_task after checking the connection.'
          : 'Check provider and tab status before resuming stream_task.',
  })
  return new StreamFailure(conflict ? 409 : cause instanceof TabAttachTimeout ? 504 : 502, run.state)
}

interface CreatedTab {
  agentId: string
  keepOpen: boolean
  timer?: NodeJS.Timeout
}

export function createDaemon(
  adapter: BrowserAdapter,
  locks = new LockManager(),
  validate?: (cmd: Command) => void,
  makeLive: (
    ...args: Parameters<typeof liveProvider>
  ) => ReturnType<typeof liveProvider> | StreamingProvider = liveProvider,
  openCode = new OpenCodeServer(),
  {
    idleCloseMs = Number(process.env.SKYDIVE_BROWSER_IDLE_CLOSE_MS ?? 300_000),
    keepOpenCloseMs = Number(process.env.SKYDIVE_BROWSER_KEEP_OPEN_CLOSE_MS ?? 86_400_000),
    tidyIntervalMs = Number(process.env.SKYDIVE_BROWSER_TIDY_INTERVAL_MS ?? 1_800_000),
  } = {},
) {
  for (const [name, ms] of Object.entries({
    SKYDIVE_BROWSER_IDLE_CLOSE_MS: idleCloseMs,
    SKYDIVE_BROWSER_KEEP_OPEN_CLOSE_MS: keepOpenCloseMs,
    SKYDIVE_BROWSER_TIDY_INTERVAL_MS: tidyIntervalMs,
  })) {
    if (!Number.isInteger(ms) || ms < 0 || ms > 2 ** 31 - 1) throw new RangeError(`Invalid ${name}`)
  }
  const observations = new Map<string, Observation>()
  const createdTabs = new Map<string, CreatedTab>()
  const dslCreatedBy = new Map<string, string>()
  const closeListeners = new Map<string, () => void>()
  const busy = new Set<string>()
  const runs = new Map<string, Promise<void>>()
  const streams = new Map<string, StreamRun>()
  const requests = new Map<string, { digest: string; work: Promise<unknown> }>()
  const shutdown = new AbortController()
  const pool = process.env.NODE_TEST_CONTEXT ? undefined : new ResponsesWsPool()
  const diagnostics = new Map<string, ReturnType<typeof collectDiagnostics>>()
  const checkingClose = new Map<string, symbol>()
  const retired = new Map<string, { registry: RefRegistry; epoch: number }>()
  let connection = new AbortController()
  const blanks = new Set<string>()
  let tidyTimer: NodeJS.Timeout | undefined
  let tidying: ReturnType<typeof tidyTabs> | undefined

  async function tidy(options: TidyOptions, background = false) {
    if (tidying) throw new HttpError(409, 'Tab tidy in progress')
    const signal = connection.signal
    tidying = tidyTabs(
      {
        list: () => (adapter.listTidyTabs ?? adapter.listTabs).call(adapter, options.profile),
        protectedTab: id =>
          shutdown.signal.aborted || signal.aborted || locks.isLeased(id) || busy.has(id) || runs.has(id),
        previousBlanks: background ? blanks : undefined,
        async close(id) {
          busy.add(id)
          try {
            await adapter.closeTab(id)
            forget(id)
          } finally {
            busy.delete(id)
          }
        },
      },
      options,
    )
    try {
      return await tidying
    } finally {
      tidying = undefined
    }
  }

  function detach(tabId: string, watchClose = false) {
    const state = observations.get(tabId)
    if (state) {
      observations.delete(tabId)
      retired.set(tabId, { registry: state.registry.successor(), epoch: state.watcher.epoch + 1 })
      state.watcher.stop()
      state.cache?.dispose()
    }
    diagnostics.get(tabId)?.dispose()
    diagnostics.delete(tabId)
    if (!watchClose) closeListeners.get(tabId)?.()
  }

  const unsubscribe = adapter.onConnectionChange?.(targets => {
    checkingClose.clear()
    if (targets) {
      locks.prune(targets)
      for (const id of createdTabs.keys()) if (!targets.has(id)) forget(id)
      for (const id of retired.keys()) if (!targets.has(id)) retired.delete(id)
      return
    }
    const stale = connection
    blanks.clear()
    connection = new AbortController()
    for (const id of new Set([...observations.keys(), ...closeListeners.keys()])) detach(id)
    stale.abort(new ActionDisconnected())
  })

  function forget(tabId: string) {
    clearTimeout(createdTabs.get(tabId)?.timer)
    createdTabs.delete(tabId)
    if (!diagnostics.has(tabId)) closeListeners.get(tabId)?.()
  }

  async function autoClose(tabId: string) {
    forget(tabId)
    const reserved = !busy.has(tabId)
    busy.add(tabId)
    try {
      await adapter.closeTab(tabId).catch(() => {})
    } finally {
      if (reserved) busy.delete(tabId)
    }
  }

  function scheduleClose(tabId: string, tab: CreatedTab) {
    clearTimeout(tab.timer)
    const delay = tab.keepOpen ? keepOpenCloseMs : idleCloseMs
    if (!delay || shutdown.signal.aborted) return
    tab.timer = setTimeout(() => {
      if (createdTabs.get(tabId) !== tab || locks.isLeased(tabId)) return
      if (busy.has(tabId) || runs.has(tabId)) return scheduleClose(tabId, tab)
      void autoClose(tabId)
    }, delay).unref()
  }

  function keepCreatedTab(tabId: string, agentId: string) {
    const tab = createdTabs.get(tabId)
    if (!tab || tab.agentId !== agentId || tab.keepOpen) return
    tab.keepOpen = true
    // Focus can finish after expiry, and release can hand off an already idle tab.
    if (!locks.isLeased(tabId)) scheduleClose(tabId, tab)
  }

  function discard(tabId: string, reason: 'expired' | 'released') {
    const tab = createdTabs.get(tabId)
    const idle = tab && (reason === 'expired' || tab.keepOpen)
    if (idle) scheduleClose(tabId, tab)
    else {
      checkingClose.delete(tabId)
      forget(tabId)
    }
    dslCreatedBy.delete(tabId)
    detach(tabId, idle)
    retired.delete(tabId)
  }
  locks.on('released', discard)

  function listen(tab: TabPage) {
    const { tabId, page } = tab
    if (diagnostics.has(tabId)) return
    closeListeners.get(tabId)?.()
    checkingClose.delete(tabId)
    const events = trackEvents(tab)
    const log = collectDiagnostics(page)
    const close = async () => {
      if (closeListeners.get(tabId) !== unwatch) return
      if (!adapter.onConnectionChange) {
        forget(tabId)
        return locks.forceRelease(tabId)
      }
      // Playwright can close a detached page before reporting a CDP disconnect.
      // Only a missing target ends the lease. A later claim or reconnect wins.
      detach(tabId)
      const check = Symbol()
      checkingClose.set(tabId, check)
      const tabs = await adapter.listTabs().catch(() => undefined)
      if (checkingClose.get(tabId) !== check) return
      checkingClose.delete(tabId)
      if (tabs && !tabs.some(t => t.tabId === tabId)) {
        forget(tabId)
        locks.forceRelease(tabId)
      }
    }
    function unwatch() {
      page.off('close', close)
      closeListeners.delete(tabId)
    }
    closeListeners.set(tabId, unwatch)
    const entry = {
      ...log,
      dispose() {
        events.dispose()
        log.dispose()
      },
    }
    page.once('close', close)
    diagnostics.set(tabId, entry)
  }

  function failures(tabId: string) {
    return (
      diagnostics
        .get(tabId)
        ?.network({ failedOnly: true, limit: 3, clear: false })
        .map(r => `${r.origin}${r.pathname} ${r.status ?? r.errorText ?? 'failed'}`)
        .join(', ') ?? ''
    )
  }

  function requireOwner(tabId: string, agentId: string) {
    try {
      locks.assertOwner(tabId, agentId)
    } catch (error) {
      if (error instanceof TabLockedError) throw new HttpError(409, 'Tab leased by another agent')
      throw error
    }
  }

  function status(run: StreamRun) {
    return { ...run.state, ...run.operator?.progress() }
  }

  // Reserve overlapping batches in arrival order. A second request by the
  // same owner must not interleave observations with a running plan.
  async function schedule<T>(ids: string[], work: (reserve: (id: string) => void) => Promise<T>) {
    const reserved = new Set(ids)
    const prior = ids.map(id => runs.get(id))
    const gate = Promise.withResolvers<void>()
    for (const id of ids) runs.set(id, gate.promise)
    try {
      await Promise.all(prior)
      return await work(id => {
        if (busy.has(id) || runs.has(id)) throw new HttpError(409, 'Tab operation in progress')
        reserved.add(id)
        runs.set(id, gate.promise)
      })
    } finally {
      for (const id of reserved) if (runs.get(id) === gate.promise) runs.delete(id)
      gate.resolve()
    }
  }

  async function readTab<T>(id: string, read: (tab: TabPage) => Promise<T>) {
    return adapter.readTab ? adapter.readTab(id, read) : read(await adapter.getPageByTargetId(id))
  }

  async function observation(tabId: string, tab: TabPage) {
    const existing = observations.get(tabId)
    if (existing?.tab.session === tab.session) return existing
    if (existing) detach(tabId)
    listen(tab)
    const prior = retired.get(tabId)
    const watcher = new EpochWatcher(tabId, prior?.epoch)
    const registry = prior?.registry ?? new RefRegistry(tabId)
    watcher.start(tab.page)
    retired.delete(tabId)
    const state: Observation = { tab, watcher, registry, cache: new SnapshotCache(tab) }
    observations.set(tabId, state)
    return state
  }

  async function closeCreatedTab(tabId: string, agentId: string) {
    if (createdTabs.get(tabId)?.agentId !== agentId && dslCreatedBy.get(tabId) !== agentId) return false
    await adapter.closeTab(tabId)
    forget(tabId)
    locks.forceRelease(tabId)
    return true
  }

  function tabOperations(
    agentId: string,
    signal: AbortSignal,
    reserve: (id: string) => void,
    initialWait?: (typeof navigationWaits)[number],
    onAttached?: (id: string) => void,
  ): TabOperations {
    const adopted = new Set<string>()
    async function attach(tab: TabPage, url?: string) {
      const { tabId } = tab
      reserve(tabId)
      locks.claim(tabId, agentId, 60_000)
      try {
        signal.throwIfAborted()
        listen(tab)
        const recovered = await ensureCommittedNavigation(
          tab,
          url,
          initialWait ?? 'domcontentloaded',
          () => {
            signal.throwIfAborted()
            requireOwner(tabId, agentId)
          },
          () => failures(tabId),
          initialWait && signal,
        )
        const state = await observation(tabId, tab)
        state.recovered = recovered
        signal.throwIfAborted()
        locks.renew(tabId, agentId, 60_000)
        onAttached?.(tabId)
        dslCreatedBy.set(tabId, agentId)
        adopted.add(tabId)
        return state
      } catch (error) {
        locks.release(tabId, agentId)
        if (url && !tab.page.isClosed()) await adapter.closeTab(tabId).catch(() => {})
        if (error instanceof UncommittedNavigation) throw error
        throw new HttpError(502, 'Tab initialization failed')
      }
    }
    return {
      watch: adapter.watchPopupTargets?.bind(adapter),
      failures,
      async open(profile, url) {
        return attach(await adapter.openTab(profile, 'about:blank'), url)
      },
      async popup(openerId, child) {
        // The scoped CDP discovery event and Playwright popup can both fire.
        // Resolve exact identity, never infer a child from URL or tab order.
        let id: string
        if (typeof child === 'string') id = child
        else {
          if (child.isClosed()) return
          const session = await child.context().newCDPSession(child)
          try {
            id = (await session.send('Target.getTargetInfo')).targetInfo.targetId
          } finally {
            await session.detach().catch(() => {})
          }
        }
        if (adopted.has(id)) return
        const tab = await adapter.getPageByTargetId(id)
        if (tab.page.isClosed() || (typeof child !== 'string' && tab.page !== child)) return
        requireOwner(openerId, agentId)
        signal.throwIfAborted()
        adopted.add(id)
        return attach(tab)
      },
      async close(id) {
        requireOwner(id, agentId)
        return closeCreatedTab(id, agentId)
      },
    }
  }

  async function route(req: IncomingMessage, signal: AbortSignal) {
    if (req.headers.origin || !/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(req.headers.host ?? '')) {
      throw new HttpError(403, 'Local clients only')
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname
    const control = /^\/stream\/([\w-]+)(?:\/(steer|abort))?$/.exec(path)
    if (control?.[1]) {
      const run = streams.get(control[1])
      if (!run) throw new HttpError(404, 'Unknown stream')
      if (req.method === 'GET' && !control[2]) {
        const owner = url.searchParams.get('agentId')
        if ((owner || run.state.status === 'confirmation_required') && owner !== run.agentId) {
          throw new HttpError(403, 'Wrong agent')
        }
        return status(run)
      }
      if (req.method !== 'POST' || !control[2]) throw new HttpError(405, 'Invalid stream operation')
      const body = await readBody(req)
      if (agent.parse(body).agentId !== run.agentId) throw new HttpError(403, 'Wrong agent')
      if (!run.work || run.controller.signal.aborted) throw new HttpError(409, 'Stream inactive')
      if (control[2] === 'abort') {
        run.controller.abort()
        // A queued request may be behind a slow, unrelated generation. Keep
        // its FIFO reservation until that predecessor finishes, but acknowledge
        // the cancellation now. A dispatched browser action still drains.
        run.state.status = 'aborted'
      } else {
        const { instruction } = agent.extend({ instruction: z.string().trim().min(1) }).parse(body)
        if (run.operator) run.operator.steer(instruction)
        else run.pending.push(instruction)
      }
      return status(run)
    }
    if (req.method === 'GET') {
      if (path === '/health') {
        const env = localEnv()
        return {
          ok: true,
          providers: {
            opencode: true,
            openai: !!env.OPENAI_API_KEY,
            anthropic: !!env.ANTHROPIC_API_KEY,
            gemini: !!env.GEMINI_API_KEY,
            openaiCompatible: openAICompatibleConfigured(env),
          },
        }
      }
      if (path === '/profiles') {
        const profiles: BrowserProfile[] = Object.entries(await adapter.profiles()).map(([name, cdpContextId]) => ({
          name,
          cdpContextId,
          connected: true,
        }))
        return { profiles }
      }
      if (path === '/tabs') return adapter.listTabs(profile.parse(url.searchParams.get('profile') ?? undefined))
    }
    if (req.method !== 'POST') throw new HttpError(404, 'Unknown route')
    const body = await readBody(req)
    if (path === '/tabs/tidy') return tidy(tidyInput.parse(body))
    if (path === '/dsl' || path === '/stream') {
      const parsed = path === '/dsl' ? dsl.safeParse(body) : stream.safeParse(body)
      if (!parsed.success) {
        const issue = parsed.error.issues.find(issue => issue.code === 'custom' && !issue.path.length)
        throw new HttpError(400, issue?.message ?? 'Invalid request')
      }
      const input = parsed.data
      const { agentId } = input
      if ('dsl' in input) await adapter.ensureConnected?.()
      // Check before resolving leases: the original batch may have closed them.
      const key = 'dsl' in input && input.requestId ? JSON.stringify([agentId, input.requestId]) : undefined
      const digest = key ? createHash('sha256').update(JSON.stringify(input)).digest('hex') : ''
      if (key) {
        const cached = requests.get(key)
        if (cached) {
          if (cached.digest !== digest) throw new HttpError(409, 'requestId already used for different input')
          return cached.work
        }
        if (requests.size >= 1024) throw new HttpError(429, 'Too many cached DSL requests')
      }
      const url = 'url' in input ? input.url : undefined
      const ids = input.tabIds ?? (url ? [] : locks.listByAgent(agentId).map(l => l.tabId))
      if (new Set(ids).size !== ids.length) throw new HttpError(409, 'Select distinct leased tabs')
      const assertOwner = (id: string) => requireOwner(id, agentId)
      for (const id of ids) {
        assertOwner(id)
        if (busy.has(id)) throw new HttpError(409, 'Tab operation in progress')
      }
      let slots = ids.length
      if ('dsl' in input) {
        for (const cmd of new LineParser().push(`${input.dsl}\n`)) {
          if (cmd.action === 'done') break
          if (cmd.action === 'open') slots++
          else if (!ids.includes(cmd.tab) && !(/^t[1-9]\d*$/.test(cmd.tab) && Number(cmd.tab.slice(1)) <= slots)) {
            throw new HttpError(409, 'Unleased target')
          }
          validate?.(cmd)
        }
      }
      if (!slots && !url) throw new HttpError(409, 'Select distinct leased tabs')
      const runId = randomUUID()
      const record: StreamRun = {
        agentId,
        controller: new AbortController(),
        pending: [],
        state: { runId, status: 'queued' },
      }
      const background = 'async' in input && input.async
      const lifetime = AbortSignal.any([shutdown.signal, record.controller.signal, ...(background ? [] : [signal])])
      const heartbeat = new AbortController()
      const renewal = AbortSignal.any([lifetime, heartbeat.signal])
      const maintain = 'task' in input ? (id: string) => locks.keepAlive(id, agentId, renewal) : undefined
      const execute = async (reserve: (id: string) => void) => {
        lifetime.throwIfAborted()
        ids.forEach(assertOwner)
        const env = 'dsl' in input ? undefined : localEnv()
        const selected = ('provider' in input && input.provider) || configuredProvider(env) || 'auto'
        const provider =
          'dsl' in input
            ? new ScriptedStreamProvider([input.dsl])
            : makeLive(selected, input.model, openCode, env, pool)
        if ('prepare' in provider) provider.prepare?.()
        const states = await Promise.allSettled(
          ids.map(
            async id =>
              [
                id,
                await readTab(id, tab => {
                  assertOwner(id)
                  return observation(id, tab)
                }),
              ] as const,
          ),
        )
        const tabs = new Map<string, Observation>()
        try {
          lifetime.throwIfAborted()
          ids.forEach(assertOwner)
          for (const state of states) {
            if (state.status === 'rejected') throw state.reason
            const [id, observation] = state.value
            if (observations.get(id) !== observation) throw new Error('CDP disconnected')
            tabs.set(id, observation)
          }
        } catch (error) {
          if ('close' in provider) await provider.close()
          throw error
        }
        const current = connection
        const actionSignal = AbortSignal.any([lifetime, current.signal])
        const operator = new StreamOperator(tabs, provider)
        record.operator = operator
        record.state.status = 'running'
        for (const instruction of record.pending.splice(0)) operator.steer(instruction)
        const verbose = 'dsl' in input && input.verbose === true
        const result = await operator
          .run(
            'task' in input ? input.task : '',
            {
              runId,
              maxNodes: input.maxNodes,
              maxLabelChars: input.maxLabelChars,
              ids,
              agentId,
              assertOwner,
              verbose,
              signal: actionSignal,
              validate,
              ...('task' in input && { maxTurns: input.maxTurns, model: input.model }),
              operations: tabOperations(agentId, actionSignal, reserve, undefined, maintain),
            },
            'dsl' in input,
          )
          .catch(error => {
            if (current === connection) adapter.actionFailed?.(error)
            current.signal.throwIfAborted()
            throw error
          })
        actionSignal.throwIfAborted()
        if ('dsl' in input)
          return verbose || !input.compact
            ? result
            : {
                status: result.status,
                summary: result.summary,
                aliases: result.aliases,
                recovered: result.recovered,
                recoveredPopups: result.recoveredPopups,
                results: compactResults(result.results, ids),
              }
        return {
          ...result,
          runId,
          providerUsed: provider instanceof AutoSession ? provider.providerUsed : canonicalProvider(selected),
          fallbackReason: provider instanceof AutoSession ? provider.fallbackReason : undefined,
        }
      }
      const work = schedule(ids, async reserve => {
        lifetime.throwIfAborted()
        if (maintain) {
          ids.forEach(maintain)
          await adapter.ensureConnected?.()
        }
        if (!url || !('task' in input)) return execute(reserve)
        lifetime.throwIfAborted()
        const ops = tabOperations(agentId, lifetime, reserve, input.waitUntil ?? 'domcontentloaded', maintain)
        const { tab } = await ops.open(input.profile, url)
        const { tabId } = tab
        ids.push(tabId)
        let keep = false
        try {
          const result = await execute(reserve)
          keep = input.closeOnDone === false && result.status === 'done'
          return { ...result, tabId }
        } finally {
          // The scheduler still reserves this exact new target even after release-all.
          if (!keep && (dslCreatedBy.has(tabId) || lifetime.aborted)) {
            try {
              if (!tab.page.isClosed()) await adapter.closeTab(tabId)
            } finally {
              locks.release(tabId, agentId)
            }
          }
        }
      })
      if ('dsl' in input) {
        if (key) {
          // Reserve synchronously, including in-flight operations and ambiguous failures.
          requests.set(key, { digest, work })
          const expire = () => {
            setTimeout(() => requests.delete(key), 300_000).unref()
          }
          void work.then(expire, expire)
        }
        return work
      }
      streams.set(runId, record)
      record.work = work
        .then(
          result => {
            Object.assign(record.state, result)
            return record.state
          },
          error => {
            record.state.status = lifetime.aborted ? 'aborted' : 'failed'
            if (!lifetime.aborted) {
              const failure = streamFailure(record, error, !!url)
              if (!background) throw failure
            }
            return record.state
          },
        )
        .finally(() => {
          heartbeat.abort()
          record.operator = undefined
          record.work = undefined
          setTimeout(() => streams.delete(runId), 300_000).unref()
        })
      return background ? { runId } : record.work
    }
    if (path === '/tabs/open') {
      const input = open.parse(body)
      // Attach before the first navigation so the watcher sees the commit.
      const tab = await adapter.openTab(input.profile, 'about:blank')
      const { tabId } = tab
      if (busy.has(tabId) || runs.has(tabId)) throw new HttpError(409, 'Tab operation in progress')
      busy.add(tabId)
      try {
        // Reserve the new tab through navigation; start the requested TTL on success.
        const lease = locks.claim(tabId, input.agentId, input.url === 'about:blank' ? input.ttlMs : 35000)
        createdTabs.set(tabId, { agentId: input.agentId, keepOpen: input.keepOpen })
        listen(tab)
        if (input.url === 'about:blank') return lease
        try {
          const recovered = await ensureCommittedNavigation(
            tab,
            input.url,
            input.waitUntil,
            () => {
              signal.throwIfAborted()
              requireOwner(tabId, input.agentId)
            },
            () => failures(tabId),
          )
          return { ...locks.renew(tabId, input.agentId, input.ttlMs), recovered }
        } catch (error) {
          // Never propagate Playwright's URL-bearing error or leave an orphan.
          const tracked = createdTabs.has(tabId)
          forget(tabId)
          locks.forceRelease(tabId)
          if (tracked) await adapter.closeTab(tabId).catch(() => {})
          if (error instanceof UncommittedNavigation) throw error
          throw new HttpError(502, 'Initial navigation failed')
        }
      } finally {
        busy.delete(tabId)
      }
    }
    const all = /^\/agents\/([^/]+)\/release-all$/.exec(path)
    if (all?.[1]) {
      const owner = id.parse(decodeURIComponent(all[1]))
      for (const run of streams.values()) if (run.agentId === owner && run.work) run.controller.abort()
      const closing = []
      for (const [tabId, tab] of createdTabs) {
        if (tab.agentId === owner && !tab.keepOpen) closing.push(autoClose(tabId))
      }
      await Promise.all(closing)
      return { released: locks.releaseAllForAgent(owner) }
    }
    const action = sessionRoute.exec(path)
    if (action?.[1] && action[2]) {
      const tabId = id.parse(decodeURIComponent(action[1]))
      const input = sessionInput(action[2], body)
      requireOwner(tabId, input.agentId)
      if (busy.has(tabId) || runs.has(tabId)) throw new HttpError(409, 'Tab operation in progress')
      return schedule([tabId], async () => {
        // CDP's execution timeout alone cannot bound a pending promise or a stalled transport.
        const timeout = Promise.withResolvers<never>()
        const timer = setTimeout(() => timeout.reject(new HttpError(504, 'Tab operation timed out')), sessionTimeout)
        try {
          // Only target lookup may reconnect. A dispatched expression must never run twice.
          const tab = await Promise.race([adapter.getPageByTargetId(tabId), timeout.promise])
          if (tab.tabId !== tabId) throw new HttpError(409, 'Tab identity changed')
          signal.throwIfAborted()
          shutdown.signal.throwIfAborted()
          requireOwner(tabId, input.agentId)
          if (input.op !== 'cookies') observations.get(tabId)?.cache?.invalidate()
          const result = await Promise.race([dispatchSessionAction(tab.session, input), timeout.promise])
          if (input.op === 'focus') keepCreatedTab(tabId, input.agentId)
          requireOwner(tabId, input.agentId)
          return result
        } finally {
          clearTimeout(timer)
        }
      })
    }
    const match = /^\/tabs\/([^/]+)\/(claim|release|close|snapshot|check-layout|check-ref|console|network)$/.exec(path)
    if (!match?.[1]) throw new HttpError(404, 'Unknown route')
    const tabId = id.parse(decodeURIComponent(match[1]))
    const op = match[2]
    const { agentId } = agent.parse(body)
    await adapter.ensureConnected?.()
    if (op === 'console' || op === 'network') {
      requireOwner(tabId, agentId)
      if (!diagnostics.has(tabId)) {
        const tab = await adapter.getPageByTargetId(tabId)
        requireOwner(tabId, agentId)
        listen(tab)
      }
      const log = diagnostics.get(tabId)
      if (!log) throw new HttpError(409, 'Tab diagnostics unavailable')
      return op === 'console' ? log.console(readConsole.parse(body)) : log.network(readNetwork.parse(body))
    }
    if (busy.has(tabId) || runs.has(tabId)) throw new HttpError(409, 'Tab operation in progress')
    busy.add(tabId)
    try {
      if (op === 'claim') {
        const { ttlMs } = claim.parse(body)
        if (!(await adapter.listTabs()).some(t => t.tabId === tabId)) throw new HttpError(404, 'Unknown tab')
        locks.assertAvailable(tabId, agentId)
        const tab = diagnostics.has(tabId) ? undefined : await adapter.getPageByTargetId(tabId)
        const lease = locks.claim(tabId, agentId, ttlMs)
        const created = createdTabs.get(tabId)
        if (created?.agentId === agentId) {
          clearTimeout(created.timer)
          created.timer = undefined
        } else forget(tabId)
        if (tab) listen(tab)
        return lease
      }
      if (op === 'release') {
        keepCreatedTab(tabId, agentId)
        return { released: locks.release(tabId, agentId) }
      }
      locks.assertOwner(tabId, agentId)
      if (op === 'close') {
        if (!(await closeCreatedTab(tabId, agentId))) throw new HttpError(409, 'Cannot close a borrowed tab')
        return { closed: true }
      }
      return await readTab(tabId, async tab => {
        locks.assertOwner(tabId, agentId)
        return readPage(tab)
      })
    } finally {
      busy.delete(tabId)
    }

    async function readPage(tab: TabPage) {
      if (op === 'check-layout') {
        const layout = await tab.page.evaluate(measureLayout)
        locks.assertOwner(tabId, agentId)
        return layout
      }
      const state = await observation(tabId, tab)
      locks.assertOwner(tabId, agentId)
      if (op === 'check-ref') {
        const input = check.parse(body)
        const ref = state.registry.get(input.ref)
        if (!ref) throw new HttpError(404, 'Unknown ref')
        if (
          ref.epoch !== state.watcher.epoch ||
          (input.expectedEpoch !== undefined && input.expectedEpoch !== state.watcher.epoch)
        ) {
          return { ok: false, code: 'STALE_EPOCH' }
        }
        return { ok: true, signedRef: ref }
      }
      const { forceRefresh, diff: wantDiff, ...options } = snapshot.parse(body)
      const epoch = state.watcher.epoch
      const previous = state.previous?.agentId === agentId ? state.previous.snapshot : undefined
      state.cache ??= new SnapshotCache(tab)
      const cache = state.cache
      // The validated view options have stable field order. Diff only changes
      // how we render the same view against the last delivered snapshot.
      const { current, cacheHit } = await cache.read(JSON.stringify(options), epoch, previous, forceRefresh, async () =>
        takeSnapshot(state.tab, state.registry, epoch, {
          ...options,
          scope: options.selector ? await scopeIds(tab.session, options.selector, cache.rootId) : undefined,
          previous,
          cache,
        }),
      )
      locks.assertOwner(tabId, agentId)
      if (epoch !== state.watcher.epoch) throw new HttpError(409, 'STALE_EPOCH')
      state.previous = { agentId, snapshot: current }
      const events = tab.events?.report()
      tab.events?.observed()
      const diff = wantDiff && previous ? diffSnapshots(previous, current) : undefined
      if (!options.verbose)
        return {
          ...events,
          epoch,
          cacheHit,
          text: diff?.text ?? current.text.split('\n').slice(1).join('\n'),
          hasCanvasOrEmptyInteractive: current.hasCanvasOrEmptyInteractive || undefined,
          ...(!options.compact && { tabId, url: current.url }),
        }
      return { ...current, ...diff, ...events, cacheHit }
    }
  }

  const server = createServer(async (req, res) => {
    const controller = new AbortController()
    res.once('close', () => {
      if (!res.writableEnded) controller.abort()
    })
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    try {
      res.end(JSON.stringify(await route(req, controller.signal)))
    } catch (error) {
      if (error instanceof StreamFailure) {
        res.writeHead(error.status).end(JSON.stringify(error.details))
        return
      }
      if (isPublicBrokerError(error)) {
        res
          .writeHead(error instanceof TabAttachTimeout ? 504 : 502)
          .end(JSON.stringify({ code: error.code, error: error.message }))
        return
      }
      if (error instanceof TabLockedError) {
        res.writeHead(423).end(
          JSON.stringify({
            error: error.message,
            ownerId: error.ownerId,
            remainingTtlMs: error.remainingTtlMs,
          }),
        )
        return
      }
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof LeaseRequiredError
            ? 409
            : error instanceof z.ZodError || error instanceof URIError || error instanceof SyntaxError
              ? 400
              : 502
      const message =
        error instanceof HttpError || error instanceof LeaseRequiredError
          ? error.message
          : error instanceof InvalidSelector
            ? 'Invalid CSS selector'
            : status === 400
              ? 'Invalid request'
              : 'Broker operation failed'
      const action = sessionRoute.test(URL.parse(req.url ?? '/', 'http://127.0.0.1')?.pathname ?? '')
      res.writeHead(status).end(
        JSON.stringify(
          action
            ? { ok: false, error: safeText(message) }
            : {
                error: message,
                ...(status === 409 && conflictAdvice(message)),
              },
        ),
      )
    }
  })
  server.once('listening', () => {
    if (tidyIntervalMs) {
      tidyTimer = setInterval(() => {
        if (!tidying) void tidy({ apply: true }, true).catch(() => blanks.clear())
      }, tidyIntervalMs).unref()
    }
    const env = localEnv()
    const provider = canonicalProvider(configuredProvider(env) ?? 'auto')
    if (provider === 'auto' || provider === 'openai-responses') pool?.start(env)
  })
  return {
    server,
    async stop() {
      clearInterval(tidyTimer)
      shutdown.abort()
      await tidying?.catch(() => {})
      await pool?.stop()
      await new Promise<void>(resolve => server.close(() => resolve()))
      await Promise.allSettled([...streams.values()].map(run => run.work))
      streams.clear()
      requests.clear()
      unsubscribe?.()
      checkingClose.clear()
      locks.off('released', discard)
      for (const id of createdTabs.keys()) forget(id)
      for (const unwatch of closeListeners.values()) unwatch()
      for (const log of diagnostics.values()) log.dispose()
      diagnostics.clear()
      await openCode.close()
      for (const id of observations.keys()) detach(id)
      await adapter.closeOpener?.()
    },
  }
}

export async function startDaemon() {
  const port = Number(process.env.PORT ?? 9340)
  const adapter = await CdpBroker.connect()
  const daemon = createDaemon(adapter)
  daemon.server.listen(port, '127.0.0.1', () => {
    const address = daemon.server.address()
    if (address && typeof address === 'object') console.log(`Skydive Browser: http://127.0.0.1:${address.port}`)
  })
  const shutdown = async () => {
    await daemon.stop()
    await adapter.disconnect()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (isMain(import.meta)) await startDaemon()
