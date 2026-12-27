import type { CDPSession } from 'playwright-core'
import type { TabPage } from '../broker/cdp.ts'
import type { AxSnapshot } from '../types.ts'

const changes = [
  'DOM.childNodeRemoved',
  'DOM.attributeModified',
  'DOM.attributeRemoved',
  'DOM.characterDataModified',
  'DOM.shadowRootPopped',
  'Page.navigatedWithinDocument',
  'Page.frameAttached',
  'Page.frameDetached',
  'Page.lifecycleEvent',
  'Page.loadEventFired',
  'Page.frameResized',
  'Page.domContentEventFired',
  'Accessibility.nodesUpdated',
  'Accessibility.loadComplete',
] as const

// Chromium only reports mutations for nodes already requested by this session.
// New subtrees and replacement documents need another deep request.
const structural = [
  'DOM.documentUpdated',
  'DOM.childNodeInserted',
  'DOM.childNodeCountUpdated',
  'DOM.shadowRootPushed',
  'Page.frameNavigated',
] as const

// The daemon serializes reads and actions per tab. Events can still arrive
// during a read, so only publish a result from an uninterrupted generation.
export class SnapshotCache {
  private readonly tab: TabPage
  private readonly ttl: number
  private readonly sessions = new Map<CDPSession, () => void>()
  private readonly documents = new Map<CDPSession, number>()
  private stopped = false
  documentRevision = 0
  private painting?: Promise<boolean>
  paintRevision = 0
  private paint = () => {
    this.paintRevision++
  }

  async watchPaint() {
    if (this.stopped) return
    const session = this.tab.session
    if (!this.painting) {
      session.on('LayerTree.layerPainted', this.paint)
      session.on('LayerTree.layerTreeDidChange', this.paint)
      this.painting = session.send('LayerTree.enable').then(
        () => true,
        () => false,
      )
    }
    if (await this.painting) return this.paintRevision
  }
  private generation = 0
  private entry?: { key: string; snapshot: AxSnapshot; expires: number }

  constructor(tab: TabPage, ttl = Number(process.env.SKYDIVE_BROWSER_SNAPSHOT_CACHE_TTL_MS ?? 2500)) {
    this.tab = tab
    this.ttl = ttl
    if (!Number.isFinite(ttl) || ttl <= 0) {
      this.stopped = true
      return
    }
    tab.page.on('frameattached', this.resetDocuments)
    tab.page.on('framedetached', this.resetDocuments)
    tab.page.on('framenavigated', this.resetDocuments)
    tab.page.once('close', this.dispose)
  }

  invalidate = () => {
    this.generation++
    this.entry = undefined
  }

  resetDocuments = () => {
    this.documentRevision++
    this.invalidate()
    // DSL navigation and visual inspection can reset the session's DOM mirror.
    this.documents.clear()
  }

  dispose = () => {
    if (this.stopped) return
    this.stopped = true
    if (this.painting) {
      const session = this.tab.session
      session.off('LayerTree.layerPainted', this.paint)
      session.off('LayerTree.layerTreeDidChange', this.paint)
      void session.send('LayerTree.disable').catch(() => {})
    }
    this.resetDocuments()
    const { page } = this.tab
    page.off('frameattached', this.resetDocuments)
    page.off('framedetached', this.resetDocuments)
    page.off('framenavigated', this.resetDocuments)
    page.off('close', this.dispose)
    for (const remove of this.sessions.values()) remove()
    this.sessions.clear()
  }

  private async subscribe(session: CDPSession) {
    const main = session === this.tab.session
    const reset = () => {
      this.documents.delete(session)
      this.invalidate()
    }
    const close = () => {
      if (main) return this.dispose()
      reset()
      remove()
      this.sessions.delete(session)
    }
    const remove = () => {
      session.off('DOM.documentUpdated', this.replaced)
      session.off('close', close)
      for (const event of changes) session.off(event, this.invalidate)
      for (const event of structural) session.off(event, reset)
      void session.send('Accessibility.disable').catch(() => {})
      void session.send('DOM.disable').catch(() => {})
      // The broker also uses Page events for downloads on restricted endpoints.
      if (!main || this.tab.downloadSource !== 'page') void session.send('Page.disable').catch(() => {})
    }
    this.sessions.set(session, remove)
    session.on('DOM.documentUpdated', this.replaced)
    session.once('close', close)
    for (const event of changes) session.on(event, this.invalidate)
    for (const event of structural) session.on(event, reset)
    await Promise.all([session.send('Page.enable'), session.send('DOM.enable'), session.send('Accessibility.enable')])
  }

  get rootId() {
    return this.documents.get(this.tab.session)
  }

  private replaced = () => {
    this.documentRevision++
  }

  get active() {
    return !this.stopped
  }

  get streamRevision() {
    return this.active ? this.generation : undefined
  }

  watchEvents = async (session: CDPSession) => {
    if (this.stopped || this.sessions.has(session)) return
    try {
      await this.subscribe(session)
    } catch {
      this.dispose()
    }
  }

  // A partial DOM mirror (also during document replacement) cannot certify reuse.
  get revision() {
    return !this.stopped && this.rootId !== undefined ? this.generation : undefined
  }

  get lifetimeMs() {
    return this.ttl
  }

  watch = async (session: CDPSession) => {
    if (this.stopped) return
    try {
      if (!this.sessions.has(session)) await this.subscribe(session)
      if (this.stopped || !this.sessions.has(session) || this.documents.has(session)) return
      const generation = this.generation
      const { root } = await session.send('DOM.getDocument', { depth: -1, pierce: true })
      if (!this.stopped && generation === this.generation) this.documents.set(session, root.nodeId)
    } catch {
      // A partially observed tree (including an inaccessible OOPIF) is unsafe.
      this.dispose()
    }
  }

  async read(
    key: string,
    epoch: number,
    previous: AxSnapshot | undefined,
    forceRefresh: boolean,
    load: () => Promise<AxSnapshot>,
  ) {
    const entry = this.entry
    if (
      !forceRefresh &&
      entry?.key === key &&
      entry.snapshot === previous &&
      entry.snapshot.epoch === epoch &&
      performance.now() < entry.expires
    )
      return { current: entry.snapshot, cacheHit: true }

    this.entry = undefined
    await this.watch(this.tab.session)
    const generation = this.generation
    const expires = performance.now() + this.ttl
    const current = await load()
    if (!this.stopped && generation === this.generation && this.documents.has(this.tab.session))
      this.entry = { key, snapshot: current, expires }
    return { current, cacheHit: false }
  }
}
