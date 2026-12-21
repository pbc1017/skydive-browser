import { EventEmitter } from 'node:events'
import type { Frame, Page } from 'playwright-core'
import type { EpochEvent } from '../types.ts'

function navigationKey(url: string) {
  const parsed = URL.parse(url)
  return parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:') ? parsed.origin + parsed.pathname : url
}

export class EpochWatcher extends EventEmitter<{ epoch: [EpochEvent] }> {
  readonly tabId: string
  private version: number
  private cleanup?: () => void

  constructor(tabId: string, version = 1) {
    super()
    this.tabId = tabId
    this.version = version
  }

  get epoch() {
    return this.version
  }

  checkpoint(before = this.version) {
    if (before === this.version) this.bump('checkpoint')
    return this.version
  }

  private bump(reason: EpochEvent['reason']) {
    this.emit('epoch', { tabId: this.tabId, epoch: ++this.version, reason })
  }

  start(page: Page) {
    if (this.cleanup) throw new Error('Watcher already started')
    let key = navigationKey(page.url())
    const navigated = (frame: Frame) => {
      if (frame !== page.mainFrame()) return
      const next = navigationKey(frame.url())
      if (next === key) return
      key = next
      this.bump('framenavigated')
    }
    page.on('framenavigated', navigated)
    this.cleanup = () => page.off('framenavigated', navigated)
  }

  stop() {
    this.cleanup?.()
    this.cleanup = undefined
  }
}
