import type { Dialog, Download } from 'playwright-core'
import { safeText, safeUrl } from '../shared/sanitize.ts'
import type { TabPage } from './cdp.ts'

export interface HandledDialog {
  type: string
  message: string
  handled: 'accepted' | 'dismissed'
}

export interface DownloadResult {
  suggestedFilename: string
  state: 'completed' | 'canceled' | 'failed'
  path?: string
  url?: string
}

export interface EventReport {
  dialogs?: HandledDialog[]
  downloads?: DownloadResult[]
}

export function trackEvents(tab: TabPage) {
  tab.events ??= new TabEvents(tab)
  return tab.events
}

// One set of listeners per lease, shared by successive routers and observations.
export class TabEvents {
  pendingDialog?: { accept: boolean; promptText?: string }
  private readonly tab: TabPage
  private dialogs: HandledDialog[] = []
  private downloads: DownloadResult[] = []
  private active = new Map<string, Pick<DownloadResult, 'suggestedFilename' | 'url'>>()
  private recent?: DownloadResult
  private waiter?: { guid?: string; finish: (value?: DownloadResult) => void }
  private navigation = new AbortController()

  get navigationSignal() {
    return this.navigation.signal
  }
  get hasPendingReport() {
    return !!(this.dialogs.length || this.downloads.length)
  }

  get hasEffect() {
    return this.dialogs.some(d => d.handled === 'accepted') || this.downloads.some(d => d.state === 'completed')
  }

  constructor(tab: TabPage) {
    this.tab = tab
    tab.page.on('dialog', this.dialog)
    tab.page.once('close', this.dispose)
    tab.session.once('close', this.dispose)
    if (tab.downloadSource === 'page') {
      tab.session.on('Page.downloadWillBegin', this.begin)
      tab.session.on('Page.downloadProgress', this.progress)
    } else if (!tab.downloadSource) {
      // Locally launched Playwright pages manage their own download artifacts.
      tab.page.on('download', this.download)
    }
  }

  dispose = () => {
    const { page, session } = this.tab
    page.off('dialog', this.dialog)
    page.off('download', this.download)
    page.off('close', this.dispose)
    session.off('close', this.dispose)
    session.off('Page.downloadWillBegin', this.begin)
    session.off('Page.downloadProgress', this.progress)
    this.pendingDialog = undefined
    this.waiter?.finish()
    this.active.clear()
    if (this.tab.events === this) this.tab.events = undefined
  }

  private dialog = async (dialog: Dialog) => {
    const choice = this.pendingDialog
    this.pendingDialog = undefined
    try {
      if (choice?.accept) await dialog.accept(choice.promptText)
      else await dialog.dismiss()
    } catch {
      return
    } // The target may have closed while handling the dialog.
    this.dialogs.push({
      type: dialog.type(),
      message: safeText(dialog.message()).slice(0, 1000),
      handled: choice?.accept ? 'accepted' : 'dismissed',
    })
    if (this.dialogs.length > 16) this.dialogs.shift()
    // Playwright can keep waiting for a commit after "Stay" cancels navigation.
    if (dialog.type() === 'beforeunload' && !choice?.accept) {
      this.navigation.abort()
      this.navigation = new AbortController()
    }
  }

  private download = async (download: Download) => {
    const guid = crypto.randomUUID()
    this.begin({ guid, suggestedFilename: download.suggestedFilename(), url: download.url() })
    try {
      const failure = await download.failure()
      if (failure) this.progress({ guid, state: failure === 'canceled' ? 'canceled' : 'failed' })
      else this.progress({ guid, state: 'completed', filePath: await download.path() })
    } catch {
      this.progress({ guid, state: 'failed' })
    }
  }

  begin = ({ guid, suggestedFilename, url }: { guid: string; suggestedFilename: string; url: string }) => {
    this.recent = undefined
    this.active.set(guid, { suggestedFilename: safeText(suggestedFilename), url: safeUrl(url) || undefined })
    if (this.waiter) this.waiter.guid ??= guid
  }

  progress = ({
    guid,
    state,
    filePath,
  }: {
    guid: string
    state: DownloadResult['state'] | 'inProgress'
    filePath?: string
  }) => {
    if (state === 'inProgress') return
    const file = this.active.get(guid)
    if (!file) return
    this.active.delete(guid)
    const result = { ...file, state, ...(state === 'completed' && filePath && { path: filePath }) }
    this.downloads.push(result)
    if (this.downloads.length > 16) this.downloads.shift()
    if (this.waiter?.guid === guid) this.waiter.finish(result)
    else if (!this.waiter) this.recent = result
  }

  // Reporting a fast download on click must still allow the following wait.
  observed() {
    this.recent = undefined
  }

  async wait(ms: number, signal: AbortSignal) {
    const guid = [...this.active.keys()].at(-1)
    const recent = this.recent
    this.recent = undefined
    if (!guid && recent) return recent
    return new Promise<DownloadResult | undefined>(resolve => {
      const abort = () => finish()
      const finish = (value?: DownloadResult) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.waiter = undefined
        resolve(value)
      }
      const timer = setTimeout(abort, ms)
      this.waiter = { guid, finish }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }

  report(into?: EventReport) {
    const report: EventReport = {}
    if (this.dialogs.length) {
      report.dialogs = this.dialogs.splice(0)
      if (into) {
        into.dialogs ??= []
        into.dialogs.push(...report.dialogs)
      }
    }
    if (this.downloads.length) {
      report.downloads = this.downloads.splice(0)
      if (into) {
        into.downloads ??= []
        into.downloads.push(...report.downloads)
      }
    }
    return report
  }
}
