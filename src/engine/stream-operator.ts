import { randomUUID } from 'node:crypto'
import type { Page } from 'playwright-core'
import type { EventReport } from '../broker/tab-events.ts'
import { ObservationState } from '../observation/ax-diff.ts'
import { snapshotFromAx } from '../observation/ax-snapshot.ts'
import { safeText } from '../shared/sanitize.ts'
import type { ActionEffect, EpochEvent } from '../types.ts'
import { systemInstruction } from './dsl-instructions.ts'
import {
  type Command,
  type FinishReason,
  type Instruction,
  LineParser,
  ModelLines,
  StreamGuard,
  type TabCommand,
} from './dsl-parser.ts'
import { BeforeSendError, type LiveSession } from './live-session.ts'
import { ObservationPipeline, type RoundTiming, roundTiming } from './observation-pipeline.ts'
import {
  AutoSession,
  connectBeforeSend,
  ProviderInterrupted,
  type StreamingProvider,
  transportOf,
} from './providers.ts'
import { type Observation, observe, type Result, type RouterOptions, TabRouter } from './tab-router.ts'
import { captureFrame, hasVisualPanel, imageHash } from './visual-peek.ts'

export interface RunOptions extends RouterOptions {
  runId?: string
  maxTurns?: number
  model?: string
  validate?: (cmd: Command) => void
}

function commandKey(id: string, cmd: TabCommand) {
  return JSON.stringify({ ...cmd, tab: id, epoch: undefined })
}

type Crop = Awaited<ReturnType<typeof captureFrame>> & { tabId: string; epoch: number; hash?: string }

function cropHeader(alias: string, { viewport, clip, imageScale }: Crop['geometry']) {
  const hint = imageScale
    ? ` Scaled JPEG: use CSS ruler labels directly. Convert raw image pixels to CSS by multiplying both axes by ${(1 / imageScale).toFixed(5)}.`
    : ''
  return `[PEEK ${alias} viewport=${viewport.width}x${viewport.height} clip=${clip.x},${clip.y},${clip.width},${clip.height}]${hint}`
}

function isPeek(action: Command['action']) {
  return action === 'peek' || action === 'peek_xy'
}

// Epoch-only changes alter the AX header without changing visible controls.
function axBody(text: string) {
  const newline = text.indexOf('\n')
  return newline < 0 ? '' : text.slice(newline + 1)
}

function eventFeedback(report: EventReport, tab: string) {
  return [
    ...(report.dialogs ?? []).map(
      ({ type, message, handled }) =>
        `${tab} dialog ${type} ${JSON.stringify(message)} -> ${handled}` +
        (handled === 'dismissed' && type !== 'alert' ? ` (arm with: ${tab} dialog accept)` : ''),
    ),
    ...(report.downloads ?? []).map(
      ({ suggestedFilename, state, path }) =>
        `${tab} download ${JSON.stringify(suggestedFilename)} -> ${state}${path ? ` (${JSON.stringify(path)})` : ''}`,
    ),
  ]
}

function actionFeedback(result: Result, tab: string, includeEffects: boolean) {
  const { action, code, ref, value, effect } = result
  const label = `${tab} ${action}${ref ? ` ${ref}` : ''}`
  if (code) return `${label} -> ${code}${result.hint ? `: ${result.hint}` : ''}`
  if (result.hint && value === undefined) return `${label} -> ${effect}: ${result.hint}`
  if (action === 'dialog') return `${label} -> armed`
  if (action === 'wait_url') return `${label} -> matched`
  // The download event already reports the file, even if it arrived on click.
  if (action === 'wait_download') return ''
  if (value === undefined && action !== 'eval') return includeEffects ? `${label} -> ${effect}` : ''
  // Live images carry their own viewport and clip header.
  if (isPeek(action) && !includeEffects) return effect === 'unchanged' ? `${label} -> unchanged` : ''
  const text =
    action === 'snapshot' && typeof value === 'string'
      ? value.replace(`TAB ${result.tabId} `, `TAB ${tab} `)
      : (JSON.stringify(value) ?? 'undefined')
  return `${label} -> ${text.length > 4000 ? `${text.slice(0, 4000).toWellFormed()}… [truncated]` : text}${result.hint ? `; ${result.hint}` : ''}`
}

class LoopGuard {
  private misses = new Map<string, number>()
  private irreversible = new Set<string>()
  private stalls = new Map<string, number>()
  emptyTurns = 0
  warning = ''

  // Results include pre-dispatch failures (which don't reach onEffect), in
  // per-tab FIFO order. Dropped dependents are not new interaction attempts.
  trackInteractions(batch: Result[]) {
    for (const { tabId, action, effect, code } of batch) {
      if (effect === 'changed' || (!code && ['goto', 'back', 'forward', 'reload'].includes(action))) {
        this.clearStalls(tabId)
      } else if (
        ['click', 'type', 'select', 'hover'].includes(action) &&
        (effect === 'unchanged' ||
          code === 'AMBIGUOUS_OR_MISSING' ||
          code === 'OCCLUDED_BY_OVERLAY' ||
          code === 'OUT_OF_BOUNDS' ||
          code === 'ACTION_TIMEOUT')
      ) {
        this.stalls.set(tabId, (this.stalls.get(tabId) ?? 0) + 1)
      }
    }
  }

  stalled(id: string) {
    return (this.stalls.get(id) ?? 0) >= 2
  }
  clearStalls(id: string) {
    this.stalls.delete(id)
  }

  blocked(id: string, cmd: TabCommand, priorActions: ReadonlyMap<string, Result | null>) {
    const key = commandKey(id, cmd)
    return priorActions.has(key) || this.irreversible.has(key) || (this.misses.get(key) ?? 0) >= 2
  }

  record(id: string, cmd: TabCommand, effect: ActionEffect, irreversible: boolean) {
    const key = commandKey(id, cmd)
    if (irreversible && effect !== 'changed') {
      this.irreversible.add(key)
      if (cmd.action === 'eval') this.warning ||= 'Eval ran; do not retry the same expression.'
      else this.warning = 'Submission outcome uncertain. Verify the result; do not retry.'
    } else if (effect === 'unchanged') {
      const misses = (this.misses.get(key) ?? 0) + 1
      this.misses.set(key, misses)
      if (misses === 2)
        this.warning = `Warning: ${cmd.action} unchanged twice. Inspect the target and choose a different action.`
    } else this.misses.delete(key)
  }
}

export class StreamOperator {
  private tabs: Map<string, Observation>
  private provider: StreamingProvider | LiveSession
  private pending: string[] = []
  private interrupt?: () => void
  private lifetime = new AbortController()
  private loops = new LoopGuard()
  private stage = 'connect'
  private commandsExecuted = 0
  private dispatched = false
  private lastObservation?: { tab: string; epoch: number; nodes: number }

  diagnostics() {
    return {
      stage: this.stage,
      transport: transportOf(this.provider),
      commandsExecuted: this.commandsExecuted,
      dispatched: this.dispatched,
      lastObservation: this.lastObservation ?? null,
      fallbackReason: this.provider instanceof AutoSession ? (this.provider.fallbackReason ?? null) : null,
    }
  }
  constructor(tabs: Map<string, Observation>, provider: StreamingProvider | LiveSession) {
    this.tabs = tabs
    this.provider = provider
  }

  steer(instruction: string) {
    this.loops = new LoopGuard()
    this.pending.push(instruction)
    this.interrupt?.()
  }

  abort() {
    this.lifetime.abort()
  }

  progress() {
    return 'stats' in this.provider ? { live: this.provider.stats } : {}
  }

  async run(task: string, opts: RunOptions, direct = false) {
    this.stage = 'connect'
    this.commandsExecuted = 0
    this.dispatched = false
    this.lastObservation = undefined
    this.loops = new LoopGuard()
    const start = performance.now()
    const live = 'connect' in this.provider ? this.provider : undefined
    const signal = opts.signal ? AbortSignal.any([opts.signal, this.lifetime.signal]) : this.lifetime.signal
    // Slots are never recycled inside a run, even after a lower alias closes.
    const ids = opts.ids ?? [...this.tabs.keys()]
    const initial = ids.length
    const listeners = new Map<string, () => void>()
    const arrivals: Observation[] = []
    const recoveredPopups: string[] = []
    let pending = Promise.resolve()
    let popupError: unknown
    const detach = (id: string) => {
      listeners.get(id)?.()
      listeners.delete(id)
    }
    const listen = async ({ tab: { tabId, page } }: Observation) => {
      const ops = opts.operations
      if (!ops || signal.aborted || listeners.has(tabId)) return
      const popup = (child: Page | string) => {
        pending = pending
          .then(async () => {
            if (signal.aborted || !listeners.has(tabId)) return
            opts.assertOwner(tabId)
            const state = await ops.popup(tabId, child)
            if (!state || signal.aborted || listeners.has(state.tab.tabId)) return
            opts.assertOwner(state.tab.tabId)
            arrivals.push(state)
            await listen(state)
          })
          .catch(error => {
            popupError = error
          })
      }
      page.on('popup', popup)
      let unwatch: (() => void) | undefined
      listeners.set(tabId, () => {
        page.off('popup', popup)
        unwatch?.()
      })
      unwatch = await ops.watch?.(tabId, popup)
      if (!listeners.has(tabId)) unwatch?.()
    }
    const flush = async () => {
      let last: typeof pending
      do {
        last = pending
        await last
      } while (last !== pending)
      if (popupError) throw popupError
      // A racing popup must never take an alias referenced by a same-batch open.
      for (const state of arrivals.splice(0)) {
        if (state.recovered) recoveredPopups.push(state.tab.tabId)
        this.tabs.set(state.tab.tabId, state)
        ids.push(state.tab.tabId)
      }
    }
    const stop = () => {
      for (const id of listeners.keys()) detach(id)
      this.interrupt?.()
      if (live && (!this.interrupt || live.supportsSteer || live.prepare)) void live.close().catch(() => {})
    }
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      if (live?.prepare) live.prepare()
      else if (live) await connectBeforeSend(live, signal)
      signal.throwIfAborted()
      await Promise.all([...this.tabs.values()].map(listen))
      const result = await this.execute(
        task,
        { ...opts, signal, ids, onTab: listen, onClose: detach },
        direct,
        start,
        flush,
        live,
      )
      await flush()
      const aliases =
        ids.length === initial && this.tabs.size === initial
          ? undefined
          : Object.fromEntries(ids.flatMap((id, i) => (this.tabs.has(id) ? [[`t${i + 1}`, id]] : [])))
      return { ...result, aliases, ...(recoveredPopups.length && { recovered: true, recoveredPopups }) }
    } finally {
      this.interrupt = undefined
      await pending
      for (const id of listeners.keys()) detach(id)
      signal.removeEventListener('abort', stop)
      await live?.close()
    }
  }

  private async execute(
    task: string,
    opts: RunOptions & { ids: string[] },
    direct: boolean,
    start: number,
    flush: () => Promise<void>,
    live?: LiveSession,
  ) {
    const alias = (id: string) => `t${opts.ids.indexOf(id) + 1}`
    const pipeline = new ObservationPipeline()
    let pushed:
      | {
          id: string
          state: Observation
          entry: ReturnType<ObservationPipeline['current']>
          text: string
          imageHash?: string
        }
      | undefined
    const discardPush = () => {
      if (pushed) live?.discardObservation?.(pushed.id)
      pushed = undefined
    }
    const metrics = {
      timings: [] as RoundTiming[],
      ttftMs: null as number | null,
      ttfmMs: null as number | null,
      totalMs: 0,
      turns: 0,
      commandsExecuted: 0,
      staleDrops: 0,
      replanAborts: 0,
      invalidDslTurns: 0,
      inputBytes: 0,
      outputBytes: 0,
      estimatedTokens: 0,
      streamEndMs: 0,
      chunks: 0,
      steers: 0,
      cliTokens: 'tokens' in this.provider ? this.provider.tokens : undefined,
      turnGapsMs: [] as number[],
      responseStartMs: [] as number[],
      chunksPerTurn: [] as number[],
    }
    const runId = opts.runId ?? randomUUID()
    const executed = new Set<string>()
    const views = new Map<string, ObservationState>()
    const peekHashes = new Map<string, string>()
    // A page can return to a previous state. Only the last image on this
    // tab is redundant; an identical image on another tab still needs a label.
    const sentImages = new Map<string, string>()
    const visualPages = new Map<string, string>()
    const verifyPixels = new Set<string>()
    const resetViews = () => {
      for (const view of views.values()) view.reset()
    }
    const resetDelivery = () => {
      resetViews()
      sentImages.clear()
      visualPages.clear()
    }
    let turnId = 0
    let finishReason: FinishReason = 'interrupted'
    const results: Result[] = []
    let feedback = ''
    let status = 'max_turns'
    let summary: string | undefined
    let crop: Crop | undefined
    let initialized = false
    let goal = task
    let deliveryRetries = 0
    // Snapshot the whole history at each handoff. An empty or read-only
    // turn must not erase replay protection for earlier mutations.
    // Only open needs its original result to identify the new tab.
    const completed = new Map<string, Result | null>()
    let priorActions = new Map<string, Result | null>()
    let resuming = false
    const resume = () => {
      priorActions = new Map(completed)
      initialized = false
      resuming = true
    }
    const budget = direct ? 1 : Math.min(20, opts.maxTurns ?? 10)
    let limit = budget
    const failedCommands = new Set<string>()
    for (let turn = 0; turn < limit && metrics.turns < 20; turn++) {
      const verifying = turn >= budget
      const priorFinish: FinishReason = finishReason
      this.stage = 'observe'
      let progressed = false
      opts.signal?.throwIfAborted()
      metrics.turns++
      const roundStart = performance.now()
      const timing = roundTiming()
      metrics.timings.push(timing)
      const fast = direct ? undefined : { pipeline, timing }
      turnId++
      const loops = this.loops
      loops.warning = ''
      finishReason = 'interrupted'
      const controller = new AbortController()
      const signal = opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal
      const parser = direct ? new LineParser() : new ModelLines()
      let boundDocument: number | undefined
      const router = new TabRouter(this.tabs, {
        ...opts,
        fast,
        validBinding: (state, cmd) =>
          !(parser instanceof ModelLines && parser.implicit.has(cmd)) ||
          (this.tabs.size === 1 && state.cache?.documentRevision === boundDocument),
        onPrepared: !live?.stageObservation
          ? undefined
          : state => {
              if (!live?.stageObservation || this.tabs.size !== 1 || signal.aborted) return
              const entry = pipeline.current(state)
              if (!entry) return
              discardPush()
              const id = randomUUID().replaceAll('-', '')
              const snapshot = snapshotFromAx(entry.ax, state.registry.preview(), entry.epoch, { ...opts, goal })
              const text = snapshot.text.replaceAll(`TAB ${state.tab.tabId} `, `TAB ${alias(state.tab.tabId)} `)
              const frame = pipeline.pixels(state)
              const header = frame ? `\n${cropHeader(alias(state.tab.tabId), frame.geometry)}` : ''
              const candidate = `[Candidate ${id}, use only if confirmed]\n${text}${header}`
              live.stageObservation(id, candidate, frame?.image)
              metrics.inputBytes += Buffer.byteLength(candidate)
              timing.prepushSent++
              pushed = { id, state, entry, text, imageHash: frame && imageHash(frame.image) }
            },
        peekHashes: direct ? undefined : peekHashes,
        delivered: direct ? undefined : id => views.get(id)?.delivered,
        blockedCommand: direct ? undefined : (id, cmd) => loops.blocked(id, cmd, priorActions),
        onEffect: direct
          ? undefined
          : (id, cmd, effect, irreversible) => {
              if (
                isPeek(cmd.action) ||
                ['snapshot', 'check_layout', 'wait', 'wait_url', 'wait_download', 'dialog'].includes(cmd.action)
              )
                return
              completed.set(commandKey(id, cmd), null)
              loops.record(id, cmd, effect, irreversible)
            },
        onStart: () => {
          metrics.ttfmMs ??= performance.now() - start
        },
      })
      let cancellation: Promise<void> | undefined
      this.interrupt = () => {
        if (live && !cancellation) {
          cancellation = live.cancel()
          // The consumer may still be inside a browser operation. Observe the
          // rejection here and propagate it before starting the next turn.
          void cancellation.catch(() => {})
        }
        router.dropAll()
        controller.abort()
      }
      const guard = new StreamGuard()
      let blockedOpen: Result | undefined
      let done: string | undefined
      let invalidDsl = false
      const replan = (id: string) => {
        if (live?.supportsSteer) router.dropAll()
        else router.drop(id)
        if (!controller.signal.aborted) {
          metrics.replanAborts++
          controller.abort()
        }
      }
      const watch = (event: EpochEvent) => {
        if (!router.expectedEpoch(event)) replan(event.tabId)
      }
      const watched = [...this.tabs]
      let batch: Result[] = []
      const images: Crop[] = []
      const stagedHashes = new Map<string, string>()
      const stagedPages = new Map<string, string>()
      const stagedFallbacks = new Set<string>()
      const steering: string[] = []
      let sending = false
      let confirmed = false
      let interrupted: ProviderInterrupted | undefined
      const confirmDelivery = () => {
        if (confirmed || direct) return
        confirmed = true
        deliveryRetries = 0
        initialized = true
        goal = steering.at(-1) ?? goal
        metrics.steers += steering.length
        for (const [id] of watched) views.get(id)?.confirm()
        for (const [id, page] of stagedPages) visualPages.set(id, page)
        for (const id of stagedFallbacks) loops.clearStalls(id)
        for (const [id, hash] of stagedHashes) sentImages.set(id, hash)
        verifyPixels.clear()
        crop = undefined
      }
      try {
        let prompt = ''
        if (!direct) {
          const observations = await Promise.all(
            watched.map(async ([id, state]) => {
              opts.assertOwner(id)
              const viewState = views.get(id) ?? new ObservationState()
              views.set(id, viewState)
              const before = live ? viewState.delivered : undefined
              if (!live) viewState.reset()
              const observing = performance.now()
              const documentRevision = state.cache?.documentRevision
              const current = await observe(
                state,
                {
                  goal,
                  maxNodes: opts.maxNodes,
                  maxLabelChars: opts.maxLabelChars,
                  previous: before,
                },
                fast,
              )
              opts.assertOwner(id)
              const previous = viewState.latest
              const first = !previous || previous.documentId !== current.documentId || previous.url !== current.url
              if (previous && (first || axBody(previous.text) !== axBody(current.text))) progressed = true
              if (previous && (first || previous.epoch !== current.epoch)) loops.clearStalls(id)
              const text = viewState.stage(current)
              this.lastObservation = { tab: alias(id), epoch: current.epoch, nodes: current.nodes.length }
              const page = JSON.stringify([current.documentId, current.url])
              const stalled = loops.stalled(id)
              const namedFrameTarget = current.nodes.some(
                n => n.frameHint && n.role === 'button' && n.name && goal.includes(n.name),
              )
              const visual =
                live &&
                visualPages.get(id) !== page &&
                (!namedFrameTarget || current.hasCanvas) &&
                (current.hasCanvas ||
                  (first && (await hasVisualPanel(state.tab).catch(() => false))) ||
                  current.hasCanvasOrEmptyInteractive)
              const hasPeek = crop?.tabId === id && crop.epoch === current.epoch
              if (live && (visual || stalled || verifyPixels.has(id)) && !hasPeek) {
                const target =
                  !stalled && current.hasCanvas
                    ? current.canvasId
                      ? { ref: { backendNodeId: current.canvasId } }
                      : { selector: 'canvas' }
                    : {}
                const cached = stalled ? undefined : pipeline.pixels(state)
                const captureStart = performance.now()
                const frame =
                  cached ??
                  (await captureFrame(state.tab, {
                    ...target,
                    visibleOnly: true,
                    waitForCanvas: visual && current.hasCanvas && !stalled,
                  }).catch(() => undefined))
                if (!cached) timing.captureMs += performance.now() - captureStart
                opts.assertOwner(id)
                if (frame) {
                  if (visual) stagedPages.set(id, page)
                  if (stalled) stagedFallbacks.add(id)
                  const hash = imageHash(frame.image)
                  if (sentImages.has(id) && sentImages.get(id) !== hash) progressed = true
                  peekHashes.set(id, hash)
                  images.push({ tabId: id, epoch: current.epoch, ...frame, hash })
                }
              }
              const hint = current.hasCanvasOrEmptyInteractive ? ' V' : ''
              // A download can finish between the last command and this observation.
              const events = state.tab.events?.report(results.findLast(r => r.tabId === id)) ?? {}
              state.tab.events?.observed()
              const view = text.replaceAll(`TAB ${id} `, `TAB ${alias(id)} `)
              const observation =
                before && before.epoch === current.epoch && this.tabs.size === 1 && !hint
                  ? view
                  : `${alias(id)}@v${current.epoch}${hint}\n${view}`
              // Unrelated ad/preview frames may navigate while the model is
              // generating. Frame-scoped refs use their exact renderer identity;
              // don't bind them to the whole tab's shorthand document revision.
              const short =
                watched.length === 1 && parser instanceof ModelLines && (state.tab.page.frames?.().length ?? 1) === 1
              if (short) {
                parser.binding = `${alias(id)}@v${current.epoch}`
                boundDocument = documentRevision
              }
              const confirmedPush =
                pushed &&
                short &&
                pushed.state === state &&
                pushed.entry === pipeline.current(state) &&
                (!pushed.imageHash || images.some(frame => frame.tabId === id && frame.hash === pushed?.imageHash)) &&
                pushed.text === current.text.replaceAll(`TAB ${id} `, `TAB ${alias(id)} `)
              const body =
                confirmedPush && pushed ? `Use candidate ${pushed.id} (${alias(id)}@v${current.epoch}).` : observation
              if (confirmedPush) {
                timing.prepushHit++
                if (pushed?.imageHash) stagedHashes.set(id, pushed.imageHash)
                pushed = undefined
              } else discardPush()
              timing.observeMs += performance.now() - observing
              return [
                ...eventFeedback(events, alias(id)),
                body,
                short ? 'SHORT' : '',
                stagedFallbacks.has(id)
                  ? `[VISUAL FALLBACK ${alias(id)}] AX interaction stalled; inspect the ruled screenshot and use click_xy/type_text/drag_xy/scroll_xy/peek_xy.`
                  : '',
              ]
                .filter(Boolean)
                .join('\n')
            }),
          )
          if (live?.prepare) {
            this.stage = 'connect'
            if (turn === 0 && !deliveryRetries) await connectBeforeSend(live, signal)
            else await live.connect()
          }
          for (const [id, { watcher }] of watched) {
            watcher.on('epoch', watch)
            if (watcher.epoch !== views.get(id)?.latest?.epoch) replan(id)
          }
          steering.push(...this.pending.splice(0))
          // A steer can arrive while the run is queued or connecting. In
          // that case initialize the conversation before pushing the override.
          const prefix = live?.usesMessageHistory || live?.supportsSteer ? '' : `${systemInstruction}\n`
          const initial = !live || !initialized ? `${prefix}Task: ${goal}` : ''
          const separateInitial = live && !initialized && steering.length > 0
          prompt = [
            separateInitial ? '' : initial,
            ...(!live ? steering.map(s => `[STEER] ${s}`) : []),
            resuming ? 'Continue from the current state. Do not repeat completed actions.' : '',
            steering.length ? '' : feedback,
            verifying
              ? 'Verification only: inspect the observations and reply done <summary> if verified. No actions.'
              : '',
            ...observations,
          ]
            .filter(Boolean)
            .join('\n')
          if (!signal.aborted && live) {
            this.stage = 'send'
            sending = true
            if (separateInitial) {
              await live.pushObservation(initial)
              metrics.inputBytes += Buffer.byteLength(initial)
            }
            for (const instruction of steering) {
              if (signal.aborted) break
              await live.pushSteer(instruction)
              metrics.inputBytes += Buffer.byteLength(`[STEER] ${instruction}`)
            }
            if (crop && this.tabs.has(crop.tabId) && views.get(crop.tabId)?.latest?.epoch === crop.epoch)
              images.unshift(crop)
            const attachments = images.filter(({ tabId, image, hash = imageHash(image) }) => {
              if ((stagedHashes.get(tabId) ?? sentImages.get(tabId)) === hash) return false
              stagedHashes.set(tabId, hash)
              return true
            })
            if (!attachments.length && !signal.aborted) await live.pushObservation(prompt)
            for (const [index, attachment] of attachments.entries()) {
              if (signal.aborted) break
              const header = cropHeader(alias(attachment.tabId), attachment.geometry)
              await live.pushObservation(`${index ? '' : `${prompt}\n`}${header}`, attachment.image)
              metrics.inputBytes += Buffer.byteLength(header) + (index ? 0 : 1)
            }
          }
          if (signal.aborted) {
            if (!live?.supportsSteer) resetDelivery()
            this.pending.unshift(...steering)
            if (!cancellation) await live?.cancel()
            // No response was requested; preserve the turn budget for a steer.
            if (cancellation && this.pending.length) {
              turn--
              metrics.turns--
            }
            continue
          }
          metrics.inputBytes += Buffer.byteLength(prompt)
        }
        let peeking = false
        let lineIndex = 0
        let firstTokenAt = 0
        const consume = async (lines: Iterable<Instruction>, commandId: string) => {
          if (peeking || blockedOpen) return
          for (const line of lines) {
            if (signal.aborted) break
            timing.firstTokenToFirstLineMs ??= performance.now() - firstTokenAt
            const key = JSON.stringify([runId, turnId, commandId, lineIndex++])
            if (executed.has(key)) continue
            executed.add(key)
            if (line.action === 'done') done = safeText(line.summary)
            else if (verifying) {
              loops.warning = 'Verification only'
              break
            } else {
              opts.validate?.(line)
              this.dispatched = true
              if (line.action === 'open') {
                if (parser instanceof ModelLines) parser.binding = undefined
                // Opens bypass TabRouter.blockedCommand. Stop the batch too:
                // later aliases may depend on the tab that wasn't created.
                const key = JSON.stringify(line)
                const opened = priorActions.get(key)
                if (opened) {
                  blockedOpen = {
                    tabId: opened.tabId,
                    action: 'open',
                    code: 'LOOP_BLOCKED',
                    effect: 'unknown',
                    epoch: this.tabs.get(opened.tabId)?.watcher.epoch ?? opened.epoch,
                  }
                  break
                }
                completed.set(key, await router.enqueue(line))
              } else router.enqueue(line)
              if (live && isPeek(line.action)) {
                peeking = true
                break
              }
            }
          }
        }
        let received = 0
        try {
          this.stage = 'response'
          const requested = performance.now()
          let lastId = ''
          const stream =
            'streamResponse' in this.provider
              ? this.provider.streamResponse(signal)
              : this.provider.stream(prompt, { model: opts.model, signal })
          for await (const chunk of stream) {
            if (signal.aborted) break
            if (!guard.accept(chunk)) continue
            if (chunk.text || chunk.finishReason !== 'failed') sending = false
            if (chunk.finishReason) finishReason = chunk.finishReason
            if (!chunk.text) continue
            if (!received++) {
              const now = performance.now()
              firstTokenAt = now
              timing.sendToFirstTokenMs = now - (live?.lastSendAt ?? requested)
              metrics.ttftMs ??= now - start
              metrics.responseStartMs.push(now - requested)
              if (metrics.streamEndMs) metrics.turnGapsMs.push(now - start - metrics.streamEndMs)
            }
            metrics.chunksPerTurn[turn] = received
            metrics.chunks++
            metrics.outputBytes += Buffer.byteLength(chunk.text)
            lineIndex = 0
            lastId = chunk.commandId !== undefined ? `cmd:${chunk.commandId}` : `seq:${chunk.seq}`
            const lines = parser.push(chunk.text)
            if (lines) await consume(lines, lastId)
          }
          if (!signal.aborted && finishReason === 'completed' && !guard.hasGap) {
            confirmDelivery()
            await consume(parser.finish(), lastId)
          } else {
            parser.discardPending()
            done = undefined
            if (!live?.supportsSteer || !signal.aborted) resetDelivery()
          }
        } catch (error) {
          if (!controller.signal.aborted) {
            resetViews()
            router.dropAll()
            if (error instanceof ProviderInterrupted && received) interrupted = error
            else if (direct || !(error instanceof SyntaxError) || sending) throw error
            else {
              metrics.invalidDslTurns++
              invalidDsl = true
            }
            finishReason = 'failed'
            done = undefined
          }
        } finally {
          // If the session discarded this pair, resend the goal and full observation.
          if (live?.usesMessageHistory && (!received || signal.aborted || finishReason !== 'completed')) {
            initialized = false
            resetDelivery()
          }
          parser.discardPending()
          metrics.streamEndMs = performance.now() - start
          const drainStart = performance.now()
          const phase = this.stage
          this.stage = 'action'
          batch = await router.drain()
          timing.drainWaitMs = performance.now() - drainStart
          if (blockedOpen) batch.push(blockedOpen)
          await flush()
          this.stage = phase
        }
      } catch (error) {
        resetDelivery()
        // Only retry observation delivery, never replay dispatched commands.
        if (!live || !sending || confirmed || signal.aborted || guard.hasGap) throw error
        const handoff = live instanceof AutoSession && live.canFallback
        if (handoff ? deliveryRetries >= 2 : deliveryRetries || !(error instanceof BeforeSendError)) throw error
        deliveryRetries++
        this.stage = 'connect'
        resume()
        this.pending.unshift(...steering)
        if (live.reconnect) await live.reconnect(error instanceof ProviderInterrupted ? error.cause : error)
        else {
          await live.cancel()
          await live.connect()
        }
        turn--
        metrics.turns--
        continue
      } finally {
        this.commandsExecuted += router.metrics.commandsExecuted
        timing.roundMs = performance.now() - roundStart
        this.interrupt = undefined
        for (const [, state] of watched) state.watcher.off('epoch', watch)
        await cancellation
      }
      opts.signal?.throwIfAborted()
      for (const id of this.tabs.keys()) opts.assertOwner(id)
      if (live && !direct)
        for (const r of batch) {
          // dblclick_xy is normalized to click_xy. Verify once per tab after the batch.
          if (!r.code && ['click_xy', 'hover_xy', 'drag_xy'].includes(r.action)) verifyPixels.add(r.tabId)
          if (r.imageCrop && !controller.signal.aborted) {
            crop = { tabId: r.tabId, epoch: r.epoch, image: r.imageCrop, geometry: r.value as Crop['geometry'] }
          }
          delete r.imageCrop
        }
      results.push(...batch)
      if (!confirmed) this.pending.unshift(...steering)
      metrics.commandsExecuted += router.metrics.commandsExecuted
      metrics.staleDrops += router.metrics.staleDrops
      resuming = false
      // Preserve completed actions and replan from a full snapshot, never replay a partial turn.
      if (interrupted && live?.reconnect) {
        resetDelivery()
        this.stage = 'connect'
        await live.reconnect(interrupted.cause)
        loops.emptyTurns = 0
        resume()
        if (!batch.length && !verifying) turn--
      }
      const failed = batch.some(r => r.code)
      let repeatedFailure = false
      for (const r of batch) {
        if (r.code && r.code !== 'DROPPED') {
          const key = JSON.stringify([r.tabId, r.action, r.ref, r.code])
          if (failedCommands.has(key)) repeatedFailure = true
          failedCommands.add(key)
        }
        if (r.code === 'INVALID_PEEK_TARGET' || r.code === 'STALE_EPOCH') {
          views.get(r.tabId)?.reset()
          verifyPixels.add(r.tabId)
        }
      }
      if (!direct && turn === budget - 1 && router.metrics.commandsExecuted && budget < 20) limit = budget + 1
      if (invalidDsl)
        loops.warning ||= batch.length
          ? 'Invalid DSL. Return only executable command lines using the latest refs, or done summary if verified.'
          : 'Invalid DSL. Output executable lines starting with t1/t2..., or finish with one line starting with: done <your complete answer>.'
      if (
        direct ||
        (!controller.signal.aborted &&
          done?.trim() &&
          !batch.length &&
          !loops.warning &&
          ![...this.tabs.values()].some(({ tab }) => tab.events?.hasPendingReport))
      ) {
        status = failed || finishReason !== 'completed' ? 'blocked' : 'done'
        if (!failed) summary = done
        break
      }
      if (loops !== this.loops) {
        feedback = ''
        continue
      }
      if (live) loops.trackInteractions(batch)
      if (verifying) finishReason = priorFinish
      loops.emptyTurns =
        interrupted || router.metrics.commandsExecuted || (progressed && !repeatedFailure) ? 0 : loops.emptyTurns + 1
      if (loops.emptyTurns >= 3) {
        status = 'stuck'
        break
      }
      const includeEffects = !live || !!interrupted || controller.signal.aborted || failed
      feedback = [
        controller.signal.aborted ? 'Unexpected epoch change. Replan.' : '',
        ...batch.flatMap(r => [actionFeedback(r, alias(r.tabId), includeEffects), ...eventFeedback(r, alias(r.tabId))]),
        done !== undefined && router.metrics.commandsExecuted
          ? 'Actions executed; inspect updated observations across all tabs before outputting done.'
          : '',
        done !== undefined && !done.trim()
          ? 'done requires a non-empty summary with the requested findings (e.g. done <answer>).'
          : '',
        loops.warning,
        finishReason === 'completed' ? '' : `Response ended: ${finishReason}. Replan.`,
      ]
        .filter(Boolean)
        .join('\n')
    }
    metrics.totalMs = performance.now() - start
    metrics.estimatedTokens = Math.ceil((metrics.inputBytes + metrics.outputBytes) / 4)
    return {
      status,
      ...(!direct &&
        (status === 'max_turns' || status === 'stuck') && {
          retryable: true,
          nextAction:
            'Inspect current state, then resume stream_task with remaining steps only. Verify prior effects first.',
        }),
      summary,
      results,
      metrics: { ...metrics, rounds: metrics.timings.length, live: live?.stats },
      finishReason,
    }
  }
}
