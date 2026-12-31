import { setTimeout as delay } from 'node:timers/promises'
import type { Locator, Page } from 'playwright-core'
import type { TabPage } from '../broker/cdp.ts'
import { ensureCommittedNavigation, UncommittedNavigation } from '../broker/navigation.ts'
import { type EventReport, type TabEvents, trackEvents } from '../broker/tab-events.ts'
import type { EpochWatcher } from '../guard/epoch-watcher.ts'
import { diffSnapshots } from '../observation/ax-diff.ts'
import { readAx, type SnapshotOptions, snapshotFromAx, takeSnapshot } from '../observation/ax-snapshot.ts'
import type { RefRegistry } from '../observation/ref-registry.ts'
import type { SnapshotCache } from '../observation/snapshot-cache.ts'
import type { ActionEffect, AxSnapshot, EpochEvent, SignedRef } from '../types.ts'
import type { Command, TabCommand } from './dsl-parser.ts'
import type { ObservationPipeline, RoundTiming } from './observation-pipeline.ts'
import { center, obstructionHint, pinLocator, runPageAction } from './page-actions.ts'
import { captureFrame, InvalidPeekTarget, imageHash, type Point } from './visual-peek.ts'

export { measureLayout } from './page-actions.ts'
export { capture, captureFrame, imageHash } from './visual-peek.ts'

export interface Observation {
  recovered?: true
  tab: TabPage
  watcher: EpochWatcher
  registry: RefRegistry
  cache?: SnapshotCache
  previous?: { agentId: string; snapshot: AxSnapshot }
}

export interface TabOperations {
  failures?(id: string): string
  open(profile: string | undefined, url: string): Promise<Observation>
  close(id: string): Promise<boolean>
  popup(openerId: string, page: Page | string): Promise<Observation | undefined>
  watch?(id: string, created: (targetId: string) => void): Promise<() => void>
}

type PipelineOptions = { pipeline: ObservationPipeline; timing: RoundTiming }

function checksAx(action: TabCommand['action']) {
  return ['click', 'hover', 'goto', 'press', 'type', 'select'].includes(action)
}

// Any signal wakes the observer. It is not itself evidence of action success.
async function nextPageChange({ page, session }: TabPage, signal?: AbortSignal) {
  const wake = Promise.withResolvers<void>()
  const changed = () => wake.resolve()
  const timer = setTimeout(changed, 32)
  const events = [
    'Accessibility.nodesUpdated',
    'DOM.childNodeInserted',
    'DOM.attributeModified',
    'DOM.characterDataModified',
  ] as const
  for (const event of events) session.on(event, changed)
  page.on('requestfinished', changed)
  signal?.addEventListener('abort', changed, { once: true })
  try {
    signal?.throwIfAborted()
    await wake.promise
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', changed)
    page.off('requestfinished', changed)
    for (const event of events) session.off(event, changed)
  }
}

export async function observe(state: Observation, options: SnapshotOptions = {}, fast?: PipelineOptions) {
  const { watcher, tab, registry } = state
  if (!fast) state.cache?.resetDocuments()
  trackEvents(tab)
  for (let i = 0; i < 3; i++) {
    const epoch = watcher.epoch
    try {
      const ax = fast
        ? snapshotFromAx(await fast.pipeline.read(state, fast.timing), registry, epoch, options)
        : await takeSnapshot(tab, registry, epoch, options)
      if (epoch === watcher.epoch) return ax
    } catch (error) {
      if (watcher.epoch === epoch) throw error
    }
    await tab.page.waitForLoadState('load', { timeout: 5000 })
  }
  throw new Error('STALE_EPOCH')
}

export interface Result extends EventReport {
  recovered?: true
  tabId: string
  action: Command['action']
  epoch: number
  effect: ActionEffect
  code?: string
  hint?: string
  ref?: string
  diff?: string
  value?: unknown
  nodes?: SignedRef[]
  hasCanvasOrEmptyInteractive?: boolean
  imageCrop?: string
}

export function compactResults(results: Result[], ids: string[]) {
  return results.map(
    ({
      tabId,
      action,
      epoch,
      effect,
      value,
      diff,
      code,
      hint,
      recovered,
      hasCanvasOrEmptyInteractive,
      imageCrop,
      dialogs,
      downloads,
    }) => ({
      tab: ids.length > 1 || action === 'open' ? `t${ids.indexOf(tabId) + 1}` : undefined,
      action,
      epoch,
      effect,
      code,
      hint,
      value,
      diff,
      recovered,
      hasCanvasOrEmptyInteractive,
      imageCrop,
      dialogs,
      downloads,
    }),
  )
}

export interface RouterOptions extends Pick<SnapshotOptions, 'maxNodes' | 'maxLabelChars'> {
  fast?: PipelineOptions
  onPrepared?: (state: Observation) => void
  validBinding?: (state: Observation, cmd: TabCommand) => boolean
  agentId: string
  assertOwner: (tabId: string) => void
  operations?: TabOperations
  ids?: string[]
  onTab?: (state: Observation) => Promise<void>
  onClose?: (id: string) => void
  onStart?: () => void
  blockedCommand?: (tabId: string, cmd: TabCommand) => boolean
  onEffect?: (tabId: string, cmd: TabCommand, effect: ActionEffect, irreversible: boolean) => void
  peekHashes?: Map<string, string>
  delivered?: (tabId: string) => AxSnapshot | undefined
  signal?: AbortSignal
  verbose?: boolean
}

let osTail = Promise.resolve()
function serialized<T>(run: () => Promise<T>) {
  const job = osTail.then(run)
  osTail = job.then(
    () => {},
    () => {},
  )
  return job
}

export class TabRouter {
  readonly tabs: Map<string, Observation>
  readonly options: RouterOptions
  private navigating = new Set<string>()
  readonly blocked = new Set<string>()
  readonly metrics = { commandsExecuted: 0, staleDrops: 0 }
  private tails = new Map<string, Promise<void>>()
  private jobs: Promise<Result>[] = []
  private latest = new Map<string, TabCommand>()
  readonly ids: string[]
  private stopped = new AbortController()
  private peekHashes: Map<string, string>

  constructor(tabs: Map<string, Observation>, options: RouterOptions) {
    this.tabs = tabs
    this.options = options
    this.ids = options.ids ?? [...tabs.keys()]
    this.peekHashes = options.peekHashes ?? new Map()
  }

  drop(tabId: string) {
    this.blocked.add(tabId)
  }
  dropAll() {
    for (const id of this.tabs.keys()) this.drop(id)
    this.stopped.abort()
  }

  expectedEpoch({ tabId, reason }: EpochEvent) {
    return reason === 'framenavigated' && this.navigating.has(tabId)
  }

  enqueue(command: Command) {
    if (command.action === 'open') {
      const job = this.open(command)
      this.jobs.push(job)
      return job
    }
    const alias = /^t([1-9]\d*)$/.exec(command.tab)
    const id = alias ? (this.ids[Number(alias[1]) - 1] ?? command.tab) : command.tab
    const state = this.tabs.get(id)
    if (!state) throw new Error('Tab outside selected leases')
    this.latest.set(id, command)
    const run = async (): Promise<Result> => {
      this.options.signal?.throwIfAborted()
      if (this.blocked.has(id)) {
        this.metrics.staleDrops++
        return { tabId: id, action: command.action, epoch: state.watcher.epoch, effect: 'unknown', code: 'DROPPED' }
      }
      this.options.assertOwner(id)
      if (this.options.blockedCommand?.(id, command)) {
        this.drop(id)
        return {
          tabId: id,
          action: command.action,
          epoch: state.watcher.epoch,
          effect: 'unknown',
          code: 'LOOP_BLOCKED',
        }
      }
      const events = trackEvents(state.tab)
      // Invalidate before dispatch, including failures with uncertain effects.
      if (['goto', 'reload', 'back', 'forward', 'peek'].includes(command.action)) state.cache?.resetDocuments()
      else state.cache?.invalidate()
      const documentRevision = state.cache?.documentRevision
      const result = await this.execute(state, command, events)
      const fast = this.options.fast
      if (
        fast &&
        this.options.onPrepared &&
        this.latest.get(id) === command &&
        state.cache?.active &&
        !result.code &&
        !['close', 'peek', 'peek_xy', 'snapshot', 'wait', 'dialog', 'wait_download', 'check_layout'].includes(
          command.action,
        )
      ) {
        this.options.assertOwner(id)
        if (!checksAx(command.action) || documentRevision !== state.cache.documentRevision)
          await fast.pipeline.read(state, fast.timing).catch(() => undefined)
        if (['click_xy', 'hover_xy', 'drag_xy'].includes(command.action))
          await fast.pipeline.preparePixels(state, fast.timing, this.options.delivered?.(id)).catch(() => {})
        this.options.assertOwner(id)
        if (this.latest.get(id) === command) this.options.onPrepared?.(state)
      }
      events.report(result)
      return result
    }
    const job = (this.tails.get(id) ?? Promise.resolve())
      .then(() => (command.shared ? serialized(run) : run()))
      .then(result => {
        if (result.code && 'ref' in command && command.ref) result.ref = command.ref
        return result
      })
    this.jobs.push(job)
    this.tails.set(
      id,
      job.then(
        () => {},
        () => this.drop(id),
      ),
    )
    return job
  }

  private async open(cmd: Extract<Command, { action: 'open' }>): Promise<Result> {
    this.options.signal?.throwIfAborted()
    this.stopped.signal.throwIfAborted()
    if (!this.options.operations) throw new Error('Tab creation unavailable')
    this.options.onStart?.()
    const state = await this.options.operations.open(cmd.profile, cmd.url)
    const id = state.tab.tabId
    this.options.assertOwner(id)
    this.tabs.set(id, state)
    this.ids.push(id)
    await this.options.onTab?.(state)
    this.metrics.commandsExecuted++
    const result: Result = {
      action: 'open',
      tabId: id,
      epoch: state.watcher.epoch,
      effect: 'changed',
      recovered: state.recovered,
      value: { tabId: id, tab: `t${this.ids.length}` },
    }
    trackEvents(state.tab).report(result)
    return result
  }

  async drain() {
    await Promise.all(this.tails.values())
    const batch = await Promise.all(this.jobs)
    // A download can complete after its click while other tabs are still busy.
    for (const [id, { tab }] of this.tabs) {
      const last = batch.findLast(r => r.tabId === id)
      if (last) tab.events?.report(last)
    }
    return batch
  }

  private async execute(state: Observation, cmd: TabCommand, events: TabEvents): Promise<Result> {
    const {
      tab: { tabId, page, session },
      watcher,
      registry,
    } = state
    const { agentId, assertOwner, signal } = this.options
    const before = watcher.epoch
    const started = performance.now()
    let effectCheckMs = 0
    const action = cmd.action
    const pins: Locator[] = []
    const fail = async (code: string, hint?: string): Promise<Result> => {
      this.drop(tabId)
      if (code === 'STALE_EPOCH') this.metrics.staleDrops++
      const recover = code === 'STALE_EPOCH' || code === 'AMBIGUOUS_OR_MISSING'
      const refs = recover && 'ref' in cmd && cmd.ref ? [cmd.ref, ...(cmd.action === 'drag' ? [cmd.to] : [])] : []
      const contexts = refs.map(id => registry.context(id))
      if (code === 'OCCLUDED_BY_OVERLAY') hint = await obstructionHint(pins[0])
      if (refs.length) state.cache?.invalidate()
      const current = await observe(state, this.options, this.options.fast)
      assertOwner(tabId)
      if (refs.length) {
        const suggestions = refs.map((id, i) => {
          const context = contexts[i]
          if (!context || registry.get(id)) return ''
          const matches = registry.candidates(id, context)
          if (!matches.length) return ''
          return `${id} ${matches.length === 1 ? 'candidate' : 'multiple candidates'}: ${matches.slice(0, 5).join(', ')}${matches.length > 5 ? ', …' : ''}.`
        })
        if (suggestions.some(Boolean))
          hint = [
            ...suggestions,
            'Check the latest AX and prior effects before acting; do not repeat a possible mutation.',
          ]
            .filter(Boolean)
            .join(' ')
      }
      const prev = this.options.delivered
        ? this.options.delivered(tabId)
        : state.previous?.agentId === agentId
          ? state.previous.snapshot
          : undefined
      const diff = prev ? diffSnapshots(prev, current).text : current.text
      return { tabId, action, epoch: current.epoch, effect: 'unknown', code, diff, ...(hint && { hint }) }
    }
    if (cmd.epoch !== undefined && cmd.epoch !== before) return fail('STALE_EPOCH')
    if (cmd.action === 'close') {
      if (!(await this.options.operations?.close(tabId))) return fail('NOT_OWNED')
      this.drop(tabId)
      this.tabs.delete(tabId)
      this.options.onClose?.(tabId)
      this.metrics.commandsExecuted++
      return { action, tabId, epoch: before, effect: 'changed' }
    }
    const ref = 'ref' in cmd && cmd.ref ? registry.get(cmd.ref) : undefined
    const inChild = ref && state.tab.frames && ref.frameId !== state.tab.frames.mainId
    const destination = cmd.action === 'drag' ? registry.get(cmd.to) : undefined
    if (('ref' in cmd && cmd.ref && !ref) || (cmd.action === 'drag' && !destination))
      return fail('AMBIGUOUS_OR_MISSING')
    if ((ref && ref.epoch !== before) || (destination && destination.epoch !== before)) return fail('STALE_EPOCH')
    const history = action === 'back' || action === 'forward' || action === 'reload'
    const navigation = events.navigationSignal
    const irreversible = action === 'eval' || action === 'upload' || (cmd.action === 'press' && /Enter$/i.test(cmd.key))
    let effect: ActionEffect = 'unknown'
    // Canvas gestures can change pixels without changing AX.
    const verify = checksAx(action)
    const initialUrl = page.url()
    const valid = () => {
      signal?.throwIfAborted()
      assertOwner(tabId)
      return before === watcher.epoch && !this.blocked.has(tabId) && this.options.validBinding?.(state, cmd) !== false
    }
    let value: unknown
    const extra: Partial<Result> = {}
    const cleanups: (() => Promise<void>)[] = []
    const timeout = {
      timeout: 3000,
      signal: signal ? AbortSignal.any([signal, this.stopped.signal]) : this.stopped.signal,
    }
    let dispatched = false
    let points: Point[] = []
    try {
      if (ref && (action !== 'peek' || inChild)) {
        for (const signed of destination ? [ref, destination] : [ref]) {
          const pin = await pinLocator(state.tab, signed, action, cleanups)
          // Await failure observation before async pin cleanup in finally.
          // Otherwise a lease rejection can go unhandled while cleanup stalls.
          if (!pin) return await fail('AMBIGUOUS_OR_MISSING')
          pins.push(pin)
        }
      }
      if (cmd.action === 'click_xy' || cmd.action === 'hover_xy' || cmd.action === 'scroll_xy') {
        points = [{ x: cmd.x, y: cmd.y }]
      } else if (cmd.action === 'drag_xy') {
        points = [
          { x: cmd.x1, y: cmd.y1 },
          { x: cmd.x2, y: cmd.y2 },
        ]
      } else if (destination && destination.frameId !== ref?.frameId) {
        // Playwright reports both boxes in the main frame's viewport, even for OOPIFs.
        const [src, dst] = await Promise.all(pins.map(pin => pin.boundingBox(timeout)))
        if (!src || !dst) return await fail('OCCLUDED_BY_OVERLAY')
        points = [center(src), center(dst)]
      }
      if (points.length) {
        const { cssVisualViewport: view } = await session.send('Page.getLayoutMetrics')
        if (
          !points.every(
            ({ x, y }) =>
              Number.isFinite(x) &&
              Number.isFinite(y) &&
              x >= 0 &&
              y >= 0 &&
              x <= view.clientWidth &&
              y <= view.clientHeight,
          )
        )
          return await fail('OUT_OF_BOUNDS')
      }
      if (!valid()) return await fail('STALE_EPOCH')
      const target = pins[0]
      this.options.onStart?.()
      if (
        verify ||
        history ||
        points.length ||
        action === 'drag' ||
        action === 'eval' ||
        action === 'type_text' ||
        action === 'wait_url'
      ) {
        this.navigating.add(tabId)
      }
      dispatched = true
      switch (cmd.action) {
        case 'back':
        case 'forward':
        case 'reload': {
          const method = cmd.action === 'back' ? 'goBack' : cmd.action === 'forward' ? 'goForward' : 'reload'
          await page[method]({ waitUntil: 'domcontentloaded', timeout: 8000, signal: navigation })
          // A history traversal must never replay an unrelated popup GET.
          const [
            {
              frameTree: { frame },
            },
            { root },
          ] = await Promise.all([session.send('Page.getFrameTree'), session.send('DOM.getDocument', { depth: 0 })])
          if (!frame.unreachableUrl && [frame.url, root.documentURL].some(url => url === '' || url === 'about:blank')) {
            throw new UncommittedNavigation(initialUrl, this.options.operations?.failures?.(tabId) ?? '')
          }
          break
        }
        case 'goto':
          extra.recovered = await ensureCommittedNavigation(
            state.tab,
            cmd.url,
            'domcontentloaded',
            () => {
              signal?.throwIfAborted()
              this.stopped.signal.throwIfAborted()
              assertOwner(tabId)
            },
            () => this.options.operations?.failures?.(tabId) ?? '',
            navigation,
          )
          if (this.options.fast && state.cache?.active) {
            await nextPageChange(state.tab, signal)
            break
          }
          // Wake on the first post-commit mutation; retain a bounded quiet-page fallback.
          await page.evaluate(
            () =>
              new Promise<void>(resolve => {
                const observer = new MutationObserver(finish)
                const quiet = setTimeout(finish, 32)
                function finish() {
                  observer.disconnect()
                  clearTimeout(quiet)
                  resolve()
                }
                observer.observe(document, { childList: true, subtree: true, characterData: true })
              }),
          )
          break
        case 'wait':
          try {
            const stop = timeout.signal
            if ('ms' in cmd) await delay(cmd.ms, undefined, { signal: stop })
            else await page.waitForSelector(cmd.selector, { timeout: 10000, signal: stop })
          } catch (error) {
            if (!this.stopped.signal.aborted) throw error
            return { tabId, action, epoch: before, effect: 'unknown', code: 'DROPPED' }
          }
          break
        case 'peek':
        case 'peek_xy': {
          const captureStart = performance.now()
          const frame = await captureFrame(
            state.tab,
            cmd.action === 'peek_xy' ? { rect: cmd } : { selector: cmd.selector, ref, target },
          )
          if (this.options.fast) this.options.fast.timing.captureMs += performance.now() - captureStart
          extra.imageCrop = frame.image
          value = frame.geometry
          if (!valid()) return await fail('STALE_EPOCH')
          const hash = imageHash(extra.imageCrop)
          const prior = this.peekHashes.get(tabId)
          effect = prior === undefined ? 'unknown' : prior === hash ? 'unchanged' : 'changed'
          this.peekHashes.set(tabId, hash)
          if (prior === hash && !this.options.peekHashes) delete extra.imageCrop
          break
        }
        case 'snapshot': {
          const snapshot = await observe(state, { ...this.options, query: cmd.query }, this.options.fast)
          events.observed()
          if (!this.options.delivered) state.previous = { agentId, snapshot }
          value = snapshot.text
          extra.hasCanvasOrEmptyInteractive = snapshot.hasCanvasOrEmptyInteractive
          if (this.options.verbose) extra.nodes = snapshot.nodes
          break
        }
        default: {
          const outcome = await runPageAction(cmd, {
            tab: state.tab,
            events,
            pins,
            points,
            timeout,
            valid,
            cleanups,
            report: !!this.options.delivered,
          })
          if ('failure' in outcome) return await fail(outcome.failure)
          value = outcome.value
          effect = outcome.effect
          if (outcome.code) extra.code = outcome.code
          if (outcome.hint) extra.hint = outcome.hint
          if (cmd.action === 'wait_url' && outcome.code) {
            signal?.throwIfAborted()
            this.drop(tabId)
          }
          if (cmd.action === 'wait_download' && !value) {
            signal?.throwIfAborted()
            extra.code = this.stopped.signal.aborted ? 'DROPPED' : 'DOWNLOAD_TIMEOUT'
            this.drop(tabId)
          }
        }
      }
      if (verify && before === watcher.epoch && page.url() === initialUrl) {
        await Promise.allSettled(cleanups.splice(0).map(cleanup => cleanup()))
        const fast = this.options.fast
        const started = performance.now()
        const ax = await (fast ? fast.pipeline.read(state, fast.timing) : readAx(state.tab)).catch(() => undefined)
        if (ax) effect = registry.recordEffect(ax.summaries)
        effectCheckMs = performance.now() - started
        if (fast) fast.timing.effectCheckMs += effectCheckMs
      }
      // AX can stay identical after accepting a confirmation or saving a file.
      if (page.url() !== initialUrl || (effect === 'unchanged' && events.hasEffect)) effect = 'changed'
      assertOwner(tabId)
      this.options.onEffect?.(tabId, cmd, effect, irreversible)
      this.metrics.commandsExecuted++
      return { tabId, action, epoch: watcher.epoch, effect, value, ...extra }
    } catch (error) {
      if (navigation.aborted && (history || action === 'goto')) return await fail('NAVIGATION_CANCELED')
      if (error instanceof InvalidPeekTarget) return await fail('INVALID_PEEK_TARGET', error.hint)
      if (error instanceof UncommittedNavigation) throw error
      if (pins.length && this.stopped.signal.aborted && !signal?.aborted) {
        // A handoff can interrupt Playwright after input has reached the browser.
        // Count that command as attempted so the next provider cannot repeat it.
        if (dispatched) this.options.onEffect?.(tabId, cmd, 'unknown', irreversible)
        return { tabId, action, epoch: watcher.epoch, effect: 'unknown', code: 'DROPPED' }
      }
      if (this.blocked.has(tabId) && before !== watcher.epoch) return await fail('STALE_EPOCH')
      if (ref && error instanceof Error) {
        if (action === 'select' && /not a <select>/i.test(error.message))
          return await fail(
            'CUSTOM_DROPDOWN',
            'select requires a native <select>. For a custom dropdown, click the control, inspect AX, then click the intended option.',
          )
        if (inChild && !state.tab.frames?.get(ref.frameId)) return await fail('AMBIGUOUS_OR_MISSING')
        if (/intercepts pointer events|not visible/i.test(error.message)) {
          return await fail('OCCLUDED_BY_OVERLAY')
        }
        if (/outside (?:of )?(?:the )?viewport|not in (?:the )?viewport/i.test(error.message))
          return await fail('OUT_OF_BOUNDS')
        if (action === 'click' && error.name === 'TimeoutError' && (await pins[0]?.count()) === 1)
          return await fail('ACTION_TIMEOUT')
        if (
          error.name === 'TimeoutError' ||
          /strict mode violation|No node (?:found for given backend|with given) id|could not find node|not attached|detached/i.test(
            error.message,
          )
        ) {
          return await fail('AMBIGUOUS_OR_MISSING')
        }
      }
      throw error
    } finally {
      await Promise.allSettled(cleanups.map(cleanup => cleanup()))
      if (this.options.fast) this.options.fast.timing.actionExecMs += performance.now() - started - effectCheckMs
      this.navigating.delete(tabId)
      if (before !== watcher.epoch) this.drop(tabId)
    }
  }
}
