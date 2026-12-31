import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Script } from 'node:vm'
import { type CDPSession, type Locator, type Page, selectors } from 'playwright-core'
import type { TabPage } from '../broker/cdp.ts'
import type { TabEvents } from '../broker/tab-events.ts'
import { safeText } from '../shared/sanitize.ts'
import type { ActionEffect, SignedRef } from '../types.ts'
import { type ClickMode, type TabCommand, urlMatcher } from './dsl-parser.ts'
import type { Point, Rect } from './visual-peek.ts'

export function measureLayout() {
  const root = document.documentElement
  const elements = document.querySelectorAll('body *')
  const overflowing: { tag: string; overflow: number }[] = []
  for (let i = 0; i < Math.min(elements.length, 5000) && overflowing.length < 10; i++) {
    const element = elements.item(i)
    const rect = element.getBoundingClientRect()
    const overflow = Math.ceil(Math.max(-rect.left, rect.right - root.clientWidth))
    if (overflow > 0) overflowing.push({ tag: element.localName, overflow })
  }
  return {
    horizontalOverflow: Math.max(0, root.scrollWidth - root.clientWidth),
    overflowing,
    truncated: elements.length > 5000 || overflowing.length === 10,
  }
}

// Keep the original pane in a page-side handle: a successful wheel can put
// an entirely different element under the pointer.
function prepareWheel({ x, y, dx, dy, report }: Point & { dx: number; dy: number; report: boolean }) {
  const roots: (Document | ShadowRoot)[] = [document]
  function parent(el: Element): Element | null {
    if (el.assignedSlot || el.parentElement) return el.assignedSlot ?? el.parentElement
    const root = el.getRootNode()
    return root instanceof ShadowRoot ? root.host : null
  }
  const viewport = document.scrollingElement ?? document.documentElement
  const limit = (el: Element) => (dx ? el.scrollWidth - el.clientWidth : el.scrollHeight - el.clientHeight)
  function paneAt(x: number, y: number, collectRoots = false) {
    let hit = document.elementFromPoint(x, y)
    while (hit?.shadowRoot) {
      const root = hit.shadowRoot
      const inner = root.elementFromPoint(x, y)
      if (!inner || inner === hit) break
      if (collectRoots) roots.push(root)
      hit = inner
    }
    for (let el = hit; el && el !== viewport; el = parent(el)) {
      const style = getComputedStyle(el)
      if (limit(el) > 0 && /^(auto|scroll|overlay)$/.test(dx ? style.overflowX : style.overflowY)) return el
    }
    return viewport
  }
  const pane = paneAt(x, y, true)
  const left = pane.scrollLeft,
    top = pane.scrollTop
  const pageX = scrollX,
    pageY = scrollY

  function visible(el: HTMLElement) {
    const rect = el.getBoundingClientRect()
    let left = Math.max(0, rect.left),
      right = Math.min(innerWidth, rect.right)
    let top = Math.max(0, rect.top),
      bottom = Math.min(innerHeight, rect.bottom)
    if (left >= right || top >= bottom || !el.checkVisibility({ visibilityProperty: true, opacityProperty: true }))
      return false
    for (let node: Element | null = el; node; node = parent(node)) {
      if (node.getAttribute('aria-hidden') === 'true') return false
      if (node === el || node === viewport) continue
      const { overflowX, overflowY } = getComputedStyle(node)
      if (overflowX === 'visible' && overflowY === 'visible') continue
      const box = node.getBoundingClientRect()
      if (overflowX !== 'visible') {
        left = Math.max(left, box.left + node.clientLeft)
        right = Math.min(right, box.left + node.clientLeft + node.clientWidth)
      }
      if (overflowY !== 'visible') {
        top = Math.max(top, box.top + node.clientTop)
        bottom = Math.min(bottom, box.top + node.clientTop + node.clientHeight)
      }
      if (left >= right || top >= bottom) return false
    }
    return true
  }

  function headingsAfterWheel() {
    const headings: string[] = []
    for (const root of roots) {
      for (const node of root.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=heading]')) {
        if (!(node instanceof HTMLElement) || !visible(node)) continue
        // biome-ignore lint/performance/useDomNodeTextContent: Only report rendered text; descendants may be hidden.
        const text = node.innerText.trim().slice(0, 100)
        if (text) headings.push(text)
        if (headings.length === 10) return headings
      }
    }
    return headings
  }

  // Only inspect alternatives after a stationary wheel. Return viewport
  // coordinates, never page text or selectors.
  function alternatives() {
    const points: { x: number; y: number }[] = []
    const scopes: (Document | ShadowRoot)[] = [document]
    let remaining = 5000
    for (const scope of scopes) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT)
      for (let el = walker.nextNode(); el; el = walker.nextNode()) {
        if (--remaining < 0) return points
        if (!(el instanceof HTMLElement)) continue
        if (el.shadowRoot) scopes.push(el.shadowRoot)
        if (el === pane || el === viewport || limit(el) <= 0) continue
        const style = getComputedStyle(el)
        if (!/^(auto|scroll|overlay)$/.test(dx ? style.overflowX : style.overflowY) || !visible(el)) continue
        const offset = dx ? el.scrollLeft : el.scrollTop
        const min = dx && style.direction === 'rtl' ? -limit(el) : 0
        if ((dx || dy) > 0 ? offset >= min + limit(el) : offset <= min) continue
        const box = el.getBoundingClientRect()
        const x = Math.floor((Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2)
        const y = Math.floor((Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2)
        if (paneAt(x, y) === el) points.push({ x, y })
        if (points.length === 3) return points
      }
    }
    return points
  }

  // CDP can acknowledge a wheel before the compositor applies it. Only a
  // canceled wheel is safe to replace, even if the offsets still look unchanged.
  let wheel: WheelEvent | undefined
  function capture(event: WheelEvent) {
    if (event.isTrusted) wheel = event
  }
  window.addEventListener('wheel', capture, { capture: true, passive: true, once: true })

  function finish(expired: boolean) {
    const pageMoved = scrollX !== pageX || scrollY !== pageY
    const paneMoved = () => pane.scrollLeft !== left || pane.scrollTop !== top
    if ((!pageMoved || pane === viewport) && pane.isConnected) {
      const rtl = dx !== 0 && getComputedStyle(pane).direction === 'rtl'
      const min = rtl ? -limit(pane) : 0
      const max = rtl ? 0 : limit(pane)
      const start = dx ? left : top
      const expected = Math.max(min, Math.min(max, start + (dx || dy)))
      const current = dx ? pane.scrollLeft : pane.scrollTop
      if (!expired && current !== expected && !(wheel?.defaultPrevented && paneMoved())) return null
      if (wheel?.defaultPrevented && !pageMoved && !paneMoved() && expected !== start) {
        pane.scrollBy({ left: dx, top: dy, behavior: 'instant' })
      }
    }
    const target = pageMoved && !paneMoved() ? viewport : pane
    return {
      moved: pageMoved || paneMoved(),
      alternatives: !pageMoved && !paneMoved() ? alternatives() : [],
      scrolled: { x: target.scrollLeft, y: target.scrollTop, maxScroll: limit(target) },
      visibleHeadings: report ? headingsAfterWheel() : [],
    }
  }
  return { finish, dispose: () => window.removeEventListener('wheel', capture, true) }
}

const guidance = {
  modal_dialog: 'Handle the active dialog or dismiss it if appropriate.',
  loading_mask: 'Wait briefly and check again after loading.',
  sticky_header: 'Adjust scroll to expose the target below the header.',
  banner_overlay: 'Inspect or scroll around the banner. Do not consent without authorization.',
  not_visible: 'Scroll into view or expand the enclosing panel.',
  no_box: 'Expand the enclosing panel or scroll to render the target.',
  unknown: 'Use peek to inspect the obstruction.',
}

// Post-failure diagnostics only. Never gate or retry Playwright input here.
export async function obstructionHint(target?: Locator) {
  const reason = await target
    ?.evaluate(
      el => {
        const box = el.getBoundingClientRect()
        if (!box.width || !box.height) return 'no_box'
        if (!el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return 'not_visible'
        const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2
        const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2
        let hit = document.elementFromPoint(x, y)
        if (!hit) return 'not_visible'
        while (hit.shadowRoot) {
          const inner = hit.shadowRoot.elementFromPoint(x, y)
          if (!inner || inner === hit) break
          hit = inner
        }
        let fallback = 'unknown'
        while (hit && hit !== document.body && hit !== document.documentElement && !hit.contains(el)) {
          if (hit.matches('dialog[open],[role=dialog],[role=alertdialog],[aria-modal=true]')) return 'modal_dialog'
          const markers = `${hit.id} ${hit.getAttribute('class')} ${hit.getAttribute('aria-label')}`
          if (
            hit.matches('progress,[role=progressbar],[aria-busy=true]') ||
            /loading|spinner|skeleton|loader/i.test(markers) ||
            hit.querySelector('progress,[role=progressbar],[aria-busy=true], [class*=spinner i], [class*=skeleton i]')
          )
            return 'loading_mask'
          const rect = hit.getBoundingClientRect()
          if (/cookie|consent/i.test(markers)) return 'banner_overlay'
          if (/^(fixed|sticky)$/.test(getComputedStyle(hit).position)) {
            if (rect.top > 0 && rect.bottom >= innerHeight - 1) fallback = 'banner_overlay'
            else if (hit.matches('header,nav,[role=navigation]') || (rect.top <= 1 && rect.height < innerHeight / 2))
              fallback = 'sticky_header'
          }
          const root = hit.getRootNode()
          hit = hit.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
        }
        return fallback
      },
      undefined,
      { timeout: 300 },
    )
    .catch(() => undefined)
  const key = reason && Object.hasOwn(guidance, reason) ? (reason as keyof typeof guidance) : 'unknown'
  return `${key}: ${guidance[key]}`
}

// Check both the supplied and canonical names. In particular, never send a
// caller-controlled symlink to Chromium, or echo filesystem errors to the model.
function uploadFile(path: string) {
  const denied =
    /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.config\/+(?:skydive-browser|opencode)|\.gemini|\.codex|etc\/+shadow|\.env[^/]*|[^/]+\.env(?:[.-][^/]*)?)(?:\/|$)/i
  if (!isAbsolute(path) || denied.test(path.replaceAll('\\', '/'))) return
  try {
    const resolved = realpathSync(path)
    if (!denied.test(resolved.replaceAll('\\', '/')) && statSync(resolved).isFile()) return resolved
  } catch {
    /* fail closed */
  }
}

// cloneNode copies attributes but cannot copy this property during a locator retry.
await selectors.register('skydiveIdentity', () => ({
  queryAll(root: Element, nonce: string) {
    return Reflect.get(root, nonce)?.() ? [root] : []
  },
}))

function stamp(this: HTMLElement, nonce: string, action: string) {
  if (!this.isConnected) return
  if (action === 'upload' && (!(this instanceof HTMLInputElement) || this.type !== 'file')) return
  let target: HTMLElement = this
  if (action === 'click' && this instanceof HTMLInputElement && /^(checkbox|radio)$/.test(this.type)) {
    const box = this.getBoundingClientRect()
    const visible = { opacityProperty: true, visibilityProperty: true }
    if (box.width <= 1 || box.height <= 1 || !this.checkVisibility(visible)) {
      const label = Array.from(this.labels ?? []).find(l => l.control === this && l.checkVisibility(visible))
      if (label && !this.disabled) target = label
    }
  }
  Object.defineProperty(target, nonce, {
    configurable: true,
    value: () => target === this || (target as HTMLLabelElement).control === this,
  })
  target.setAttribute('data-skydive-pin', nonce)
  return target === this ? true : target
}

export async function pinLocator(
  tab: TabPage,
  { backendNodeId, frameId }: SignedRef,
  action: string,
  cleanups: (() => Promise<void>)[],
) {
  const target = tab.frames?.get(frameId)
  if (tab.frames && frameId !== tab.frames.mainId && (!target || target.frame.isDetached())) return
  const session = target?.session ?? tab.session
  const nonce = randomUUID()
  const { object } = await session.send('DOM.resolveNode', { backendNodeId })
  const objectId = object.objectId
  if (!objectId) return
  const release = async () => {
    await session.send('Runtime.releaseObject', { objectId })
  }
  cleanups.push(release)
  const { result, exceptionDetails } = await session.send('Runtime.callFunctionOn', {
    objectId,
    functionDeclaration: String(stamp),
    arguments: [{ value: nonce }, { value: action }],
  })
  // Ordinary refs already have the exact CDP object. Only label retargeting
  // needs another remote handle; both still use native locator actionability.
  const pinned = result.value === true ? objectId : result.objectId
  if (exceptionDetails || !pinned) return
  if (pinned === objectId) cleanups.pop()
  cleanups.push(async () => {
    try {
      await session.send('Runtime.callFunctionOn', {
        objectId: pinned,
        arguments: [{ value: nonce }],
        functionDeclaration: `function(pin) {
          delete this[pin]
          if (this.getAttribute('data-skydive-pin') === pin) this.removeAttribute('data-skydive-pin')
          if (!this.isConnected) {
            for (const copy of this.ownerDocument.querySelectorAll('[data-skydive-pin="' + pin + '"]'))
              copy.removeAttribute('data-skydive-pin')
          }
        }`,
      })
    } finally {
      await session.send('Runtime.releaseObject', { objectId: pinned })
    }
  })
  return (target?.frame ?? tab.page).locator(`[data-skydive-pin="${nonce}"] >> skydiveIdentity=${nonce}`)
}

export function center(box: Rect) {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

async function gesture(session: CDPSession, from: Point, to: Point | undefined, mode: ClickMode, valid: () => boolean) {
  const button = mode === 'right' ? 'right' : 'left'
  const start = { x: from.x, y: from.y }
  const mouse = (type: 'mouseMoved' | 'mousePressed' | 'mouseReleased', point: Point, clickCount = 0) =>
    session.send('Input.dispatchMouseEvent', {
      type,
      x: point.x,
      y: point.y,
      button,
      clickCount,
      buttons: type === 'mouseReleased' ? 0 : button === 'right' ? 2 : 1,
    })
  await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start })
  const clicks = mode === 'triple' ? 3 : mode === 'double' ? 2 : 1
  for (let count = 1; count <= clicks; count++) {
    if (!valid()) return 'STALE_EPOCH'
    await mouse('mousePressed', start, count)
    // On an interrupted drag, clear the button outside the page. Releasing on
    // the original control could turn a cancelled drag into an unintended click.
    let release = to ? { x: -1, y: -1 } : start
    try {
      if (to) {
        for (let i = 1; i <= 8; i++) {
          if (!valid()) return 'STALE_EPOCH'
          await mouse('mouseMoved', { x: from.x + ((to.x - from.x) * i) / 8, y: from.y + ((to.y - from.y) * i) / 8 })
        }
        if (!valid()) return 'STALE_EPOCH'
        release = to
      }
    } finally {
      await mouse('mouseReleased', release, count)
    }
  }
}

async function evaluate(page: Page, session: CDPSession, js: string) {
  if (!/\bawait\b/.test(js)) return page.evaluate(js)
  // Playwright awaits the returned promise and preserves its normal serialization.
  // Syntax-check only: never execute user code locally or retry a runtime error.
  const expression = `(async () => (\n${js.replace(/;\s*$/, '')}\n))()`
  try {
    new Script(expression)
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
    // The REPL returns a statement list's last value, which can itself be a promise.
    let response = await session.send('Runtime.evaluate', {
      expression: js,
      replMode: true,
      awaitPromise: true,
    })
    const { objectId } = response.result
    try {
      if (objectId && !response.exceptionDetails) {
        response = await session.send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function() { return this }',
          awaitPromise: true,
          returnByValue: true,
        })
      }
      const error = response.exceptionDetails
      if (error) throw new Error(error.exception?.description ?? error.text)
      return response.result.value
    } finally {
      if (objectId) await session.send('Runtime.releaseObject', { objectId }).catch(() => {})
    }
  }
  return page.evaluate(expression)
}

type PageAction = Exclude<
  TabCommand,
  {
    action: 'close' | 'back' | 'forward' | 'reload' | 'goto' | 'wait' | 'peek' | 'peek_xy' | 'snapshot'
  }
>

interface ActionContext {
  tab: TabPage
  events: TabEvents
  pins: Locator[]
  points: Point[]
  timeout: { timeout: number; signal: AbortSignal }
  valid: () => boolean
  cleanups: (() => Promise<void>)[]
  report: boolean
}

type ActionOutcome =
  | { failure: 'OCCLUDED_BY_OVERLAY' | 'STALE_EPOCH' | 'INVALID_UPLOAD_PATH' | 'OUT_OF_BOUNDS' }
  | { value: unknown; effect: ActionEffect; code?: string; hint?: string }

async function clickPinned(target: Locator, { tab: { page, session }, timeout, valid }: ActionContext) {
  const [initial, { cssVisualViewport: view }] = await Promise.all([
    target.boundingBox(timeout),
    session.send('Page.getLayoutMetrics'),
  ])
  const beyond = (box: Rect) => box.x >= view.clientWidth || box.y >= view.clientHeight
  const click = async () => {
    if (!valid()) return 'STALE_EPOCH' as const
    await target.click(timeout)
  }
  if (!initial || !beyond(initial)) return click()
  await target.scrollIntoViewIfNeeded(timeout)
  const box = await target.boundingBox(timeout)
  if (!box || !beyond(box) || !(await target.isEnabled(timeout))) return click()

  // Fixed content can remain beyond the scroll range. Expose it for one
  // native click, including Playwright's stability and pointer interception checks.
  const width = Math.ceil(Math.max(view.clientWidth, box.x + box.width))
  const height = Math.ceil(Math.max(view.clientHeight, box.y + box.height))
  // Bound emulation for far-offscreen parking positions.
  if (width > 8192 || height > 8192) return 'OUT_OF_BOUNDS'
  if (!valid()) return 'STALE_EPOCH'
  const original = page.viewportSize()
  try {
    if (original) await page.setViewportSize({ width, height })
    else
      await session.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: false })
    return await click()
  } finally {
    // CDP-attached desktop tabs have no Playwright viewport to restore.
    if (original) await page.setViewportSize(original)
    else await session.send('Emulation.clearDeviceMetricsOverride')
  }
}

export async function runPageAction(cmd: PageAction, context: ActionContext): Promise<ActionOutcome> {
  const {
    tab: { page, session },
    events,
    pins,
    points,
    timeout,
    valid,
    cleanups,
    report,
  } = context
  const target = pins[0]
  function pin(index: number) {
    const locator = pins[index]
    if (!locator) throw new Error('Missing action target')
    return locator
  }
  let value: unknown
  let code: string | undefined
  let hint: string | undefined
  let effect: ActionEffect = 'unknown'
  switch (cmd.action) {
    case 'dialog':
      events.pendingDialog = { accept: cmd.accept, promptText: cmd.promptText }
      break
    case 'wait_download':
      value = await events.wait(cmd.ms, timeout.signal)
      break
    case 'wait_url':
      try {
        await page.waitForURL(urlMatcher(cmd.pattern), { timeout: cmd.ms, waitUntil: 'commit', signal: timeout.signal })
      } catch (error) {
        if (timeout.signal.aborted) code = 'DROPPED'
        else if (error instanceof Error && error.name === 'TimeoutError') code = 'URL_TIMEOUT'
        else throw error
      }
      break
    case 'click': {
      const failure = await clickPinned(pin(0), context)
      if (failure) return { failure }
      break
    }
    case 'type':
      await pin(0).fill(cmd.text, timeout)
      break
    case 'type_text':
      await page.keyboard.type(cmd.text, { delay: 0 })
      break
    case 'hover':
      await pin(0).hover(timeout)
      break
    case 'hover_xy':
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cmd.x, y: cmd.y })
      break
    case 'select':
      await pin(0).selectOption(cmd.value, timeout)
      break
    case 'scroll':
    case 'scroll_xy': {
      let point: Point
      if (cmd.action === 'scroll_xy') point = cmd
      else if (target) {
        await target.scrollIntoViewIfNeeded(timeout)
        const box = await target.boundingBox(timeout)
        if (!box) return { failure: 'OCCLUDED_BY_OVERLAY' }
        point = center(box)
      } else {
        const { cssVisualViewport } = await session.send('Page.getLayoutMetrics')
        point = { x: cssVisualViewport.clientWidth / 2, y: cssVisualViewport.clientHeight / 2 }
      }
      const { direction, px } = cmd
      const dx = direction === 'left' ? -px : direction === 'right' ? px : 0
      const dy = direction === 'up' ? -px : direction === 'down' ? px : 0
      const { x, y } = point
      const wheel = await page.evaluateHandle(prepareWheel, { x, y, dx, dy, report })
      cleanups.push(async () => {
        try {
          await wheel.evaluate(handle => handle.dispose())
        } finally {
          await wheel.dispose()
        }
      })
      if (!valid()) return { failure: 'STALE_EPOCH' }
      await session.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy })
      // Background tabs can suspend animation frames and page timers.
      const deadline = performance.now() + 350
      for (;;) {
        if (!valid()) return { failure: 'STALE_EPOCH' }
        const result = await wheel.evaluate((handle, expired) => handle.finish(expired), performance.now() >= deadline)
        if (!result) {
          await delay(25)
          continue
        }
        effect = result.moved ? 'changed' : 'unchanged'
        if (!result.moved && result.alternatives.length)
          hint = `Moved 0px. Inspect inner panes: ${result.alternatives.map(p => `scroll_xy ${p.x} ${p.y} ${direction} ${px}`).join(' or ')}`
        if (report) value = { scrolled: result.scrolled, visibleHeadings: result.visibleHeadings.map(safeText) }
        break
      }
      break
    }
    case 'click_xy':
    case 'drag_xy':
    case 'drag': {
      if (!points[0]) {
        await pin(0).dragTo(pin(1), timeout)
        break
      }
      const failure = await gesture(
        session,
        points[0],
        points[1],
        cmd.action === 'click_xy' ? cmd.button : 'left',
        valid,
      )
      if (failure) return { failure }
      break
    }
    case 'upload': {
      const file = uploadFile(cmd.path)
      if (!file) return { failure: 'INVALID_UPLOAD_PATH' }
      if (!valid()) return { failure: 'STALE_EPOCH' }
      await pin(0).setInputFiles(file, timeout)
      break
    }
    case 'eval': {
      const result = await evaluate(page, session, cmd.js)
      let json: string | undefined
      try {
        json = JSON.stringify(result)
      } catch {
        code = 'INVALID_EVAL_RESULT'
      }
      if (json !== undefined) {
        if (Buffer.byteLength(json) > 16 * 1024)
          return {
            value: undefined,
            effect,
            code: 'EVAL_RESULT_TOO_LARGE',
            hint: 'Return fewer fields or slice read-only results to 16 KiB. Do not repeat side effects.',
          }
        value = JSON.parse(json)
      }
      break
    }
    case 'check_layout':
      value = await page.evaluate(measureLayout)
      break
    case 'press':
      if (!valid()) return { failure: 'STALE_EPOCH' }
      if (target) await target.press(cmd.key, timeout)
      else await page.keyboard.press(cmd.key)
      break
  }
  return { value, code, effect, hint }
}
