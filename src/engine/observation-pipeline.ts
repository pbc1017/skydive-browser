import { diffSnapshots } from '../observation/ax-diff.ts'
import { readAx, snapshotFromAx } from '../observation/ax-snapshot.ts'
import type { AxSnapshot } from '../types.ts'
import type { Observation } from './tab-router.ts'
import { captureFrame } from './visual-peek.ts'

export function roundTiming() {
  return {
    observeMs: 0,
    axMs: 0,
    captureMs: 0,
    sendToFirstTokenMs: null as number | null,
    firstTokenToFirstLineMs: null as number | null,
    actionExecMs: 0,
    effectCheckMs: 0,
    drainWaitMs: 0,
    roundMs: 0,
    reusedObservations: 0,
    prepushHit: 0,
    prepushSent: 0,
  }
}

export type RoundTiming = ReturnType<typeof roundTiming>
type RawAx = Awaited<ReturnType<typeof readAx>>
type Frame = Awaited<ReturnType<typeof captureFrame>>

// Run-local, unpublished AX. Signing refs and advancing the delivered diff
// baseline are deliberately left to the consumer, after the per-tab queue joins.
export class ObservationPipeline {
  private entries = new WeakMap<
    Observation,
    {
      ax: RawAx
      epoch: number
      revision: number
      expires: number
      pixels?: { revision: number; frame: Frame }
    }
  >()

  current(state: Observation) {
    const entry = this.entries.get(state)
    if (
      entry &&
      entry.epoch === state.watcher.epoch &&
      entry.revision === state.cache?.streamRevision &&
      performance.now() < entry.expires
    )
      return entry
    this.entries.delete(state)
  }

  async read(state: Observation, timing: RoundTiming) {
    const prior = this.current(state)
    if (prior) {
      timing.reusedObservations++
      return prior.ax
    }
    const start = performance.now()
    try {
      const { cache, tab, watcher } = state
      await cache?.watchEvents(tab.session)
      const revision = cache?.streamRevision
      const epoch = watcher.epoch
      const ax = await readAx(tab, cache && { watch: cache.watchEvents, invalidate: cache.invalidate })
      if (cache && revision !== undefined && revision === cache.streamRevision && epoch === watcher.epoch)
        this.entries.set(state, { ax, epoch, revision, expires: performance.now() + Math.min(125, cache.lifetimeMs) })
      return ax
    } finally {
      timing.axMs += performance.now() - start
    }
  }

  pixels(state: Observation) {
    const entry = this.current(state)
    if (!entry?.pixels) return
    if (entry.pixels.revision === state.cache?.paintRevision) return entry.pixels.frame
    delete entry.pixels
  }

  async preparePixels(state: Observation, timing: RoundTiming, previous?: AxSnapshot) {
    const entry = this.current(state)
    if (!entry || !state.cache) return
    const revision = await state.cache.watchPaint()
    if (revision === undefined || this.current(state) !== entry) return
    const start = performance.now()
    try {
      const canvas = entry.ax.tree.find(n => !n.ignored && n.role?.value === 'Canvas')
      let target: Parameters<typeof captureFrame>[1] = {}
      if (canvas?.backendDOMNodeId) target = { ref: { backendNodeId: canvas.backendDOMNodeId } }
      else if (previous?.epoch === entry.epoch) {
        // Only an isolated main-frame change has an unambiguous viewport box.
        const next = snapshotFromAx(entry.ax, state.registry.preview(), entry.epoch, { previous })
        if (next.documentId === previous.documentId && next.url === previous.url) {
          const diff = diffSnapshots(previous, next)
          const changes = [...diff.added, ...diff.changed]
          const node = changes[0]
          if (node && changes.length === 1 && !diff.removed.length && node.frameId === entry.ax.root?.frameId)
            target = { ref: node, padding: 64 }
        }
      }
      const frame = await captureFrame(state.tab, { ...target, visibleOnly: true })
      if (revision === state.cache.paintRevision && this.current(state) === entry) entry.pixels = { revision, frame }
    } finally {
      timing.captureMs += performance.now() - start
    }
  }
}
