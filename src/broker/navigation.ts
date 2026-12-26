import { setTimeout as delay } from 'node:timers/promises'
import type { CDPSession, Page } from 'playwright-core'
import { safeUrl } from '../shared/sanitize.ts'
import type { TabPage } from './cdp.ts'

export class UncommittedNavigation extends Error {
  readonly code = 'UNCOMMITTED_NAVIGATION'
  constructor(url: string, failures: string) {
    super(`UNCOMMITTED_NAVIGATION: ${safeUrl(url)}; recent failures: ${failures || 'none'}`)
  }
}

async function navigationState(page: Page, cdp: CDPSession) {
  if (page.isClosed()) throw new Error('Page closed')
  const {
    frameTree: { frame },
  } = await cdp.send('Page.getFrameTree')
  if (frame.unreachableUrl) return 'unreachable'
  const blank = (url: string | undefined) => url === '' || url === 'about:blank'
  if (blank(frame.url)) return 'blank'
  const { root } = await cdp.send('DOM.getDocument', { depth: 0 })
  return blank(root.documentURL) ? 'blank' : 'committed'
}

// A popup may be a form target. Only replay an observed, direct main-frame GET.
async function popupGet(page: Page) {
  const requests = await page.requests()
  const navigations = requests.filter(r => r.isNavigationRequest() && r.frame() === page.mainFrame())
  const [request] = navigations
  if (navigations.length === 1 && request?.method() === 'GET' && !request.redirectedFrom()) return request.url()
}

// CDP sends have no timeout of their own. Never retry on inconclusive evidence.
async function bounded<T>(work: Promise<T>) {
  const timeout = Promise.withResolvers<never>()
  const timer = setTimeout(() => timeout.reject(new Error('Navigation probe timed out')), 2000)
  try {
    return await Promise.race([work, timeout.promise])
  } finally {
    clearTimeout(timer)
  }
}

export async function ensureCommittedNavigation(
  { page, session }: TabPage,
  url: string | undefined,
  waitUntil: 'commit' | 'domcontentloaded' | 'load',
  beforeRetry: () => void,
  failures?: () => string,
  signal?: AbortSignal,
): Promise<true | undefined> {
  const probe = () => bounded(navigationState(page, session))
  let failed = false
  let timedOutOnBlank = false
  if (url) {
    const fresh = page.url() === 'about:blank'
    try {
      await page.goto(url, { waitUntil, timeout: 15000, ...(signal && { signal }) })
    } catch (error) {
      signal?.throwIfAborted()
      failed = true
      timedOutOnBlank = fresh && error instanceof Error && error.name === 'TimeoutError'
    }
  }
  if (url && !/^https?:\/\//i.test(url)) {
    if (failed) throw new Error('Initial navigation failed')
    return
  }
  let state = await probe()
  const late = state === 'blank'
  if (late) {
    await delay(400)
    state = await probe()
  }
  if (state !== 'blank') {
    // A slow load can time out after commit. Never accept a prior document
    // on a borrowed tab or a browser error page as a successful navigation.
    const committed = state === 'committed' && (late || (timedOutOnBlank && /^https?:\/\//i.test(page.url())))
    if (failed && !committed) throw new Error('Initial navigation failed')
    if (failed && waitUntil !== 'commit') {
      try {
        await page.waitForLoadState(waitUntil, { timeout: 8000, ...(signal && { signal }) })
      } catch {
        signal?.throwIfAborted()
        throw new Error('Initial navigation failed')
      }
    }
    return
  }
  const expected = url ?? (await bounded(popupGet(page)).catch(() => undefined))
  if (!expected || !/^https?:\/\//i.test(expected)) return
  signal?.throwIfAborted()
  beforeRetry()
  try {
    await page.goto(expected, { waitUntil, timeout: 8000, ...(signal && { signal }) })
    if ((await probe()) !== 'blank') return true
  } catch {
    /* Playwright exceptions can contain the complete URL. */
  }
  throw new UncommittedNavigation(expected, failures?.() ?? '')
}
