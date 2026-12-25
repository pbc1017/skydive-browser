import { createHash, randomUUID } from 'node:crypto'
import type { Locator } from 'playwright-core'
import type { TabPage } from '../broker/cdp.ts'
import type { SignedRef } from '../types.ts'

export class InvalidPeekTarget extends Error {}

// A large embedded editor or SVG map can expose only its toolbar to AX.
export async function hasVisualPanel(tab: TabPage) {
  return tab.page.locator('iframe, svg:has(path)').evaluateAll(elements =>
    elements.some(el => {
      const box = el.getBoundingClientRect()
      const width = Math.min(box.right, innerWidth) - Math.max(box.left, 0)
      const height = Math.min(box.bottom, innerHeight) - Math.max(box.top, 0)
      return (
        width > 0 &&
        height > 0 &&
        width * height >= (innerWidth * innerHeight) / 8 &&
        el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
      )
    }),
  )
}

export type Point = { x: number; y: number }
export type Rect = Point & { width: number; height: number }
interface PeekTarget {
  selector?: string
  ref?: Pick<SignedRef, 'backendNodeId'>
  target?: Locator
  rect?: Rect
}

export async function capture(tab: TabPage, selector?: string, ref?: Pick<SignedRef, 'backendNodeId'>) {
  return (await captureFrame(tab, { selector, ref })).image
}

// Runs in the top document. Keep page styles out of the rulers and the rulers
// out of hit testing, layout and the accessibility tree.
function drawRulers({ id, clip, step, scale }: { id: string; clip: Rect; step: number; scale: number }) {
  const host = document.createElement('div')
  host.id = id
  host.setAttribute('aria-hidden', 'true')
  host.style.cssText =
    'all:initial!important;position:fixed!important;inset:0!important;pointer-events:none!important;z-index:2147483647!important'
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('width', '100%')
  svg.setAttribute('height', '100%')
  host.attachShadow({ mode: 'closed' }).append(svg)
  // Element crops can extend beyond the viewport. Label only the area that
  // can receive mouse input, even for very large or offscreen elements.
  const x = Math.max(0, clip.x),
    y = Math.max(0, clip.y)
  const width = Math.min(innerWidth, clip.x + clip.width) - x
  const height = Math.min(innerHeight, clip.y + clip.height) - y
  if (width <= 0 || height <= 0) return window.devicePixelRatio
  const font = Math.min(21, 13 / Math.min(1, scale))
  const labels = document.createElementNS(ns, 'g')
  labels.style.cssText = `font:bold ${font}px monospace;fill:white;stroke:#102030;stroke-width:3;stroke-linejoin:round;paint-order:stroke`
  function label(n: number, left: number, top: number) {
    const text = document.createElementNS(ns, 'text')
    text.setAttribute('x', String(left))
    text.setAttribute('y', String(top))
    text.textContent = String(n)
    labels.append(text)
  }
  let grid = ''
  for (let i = Math.ceil(x / step) * step; i < x + width; i += step) {
    grid += `M${i + 0.5} ${y}v${height}`
    const space = String(i).length * font * 0.62 + 4
    label(i, i + space > x + width ? i - space : i + 3, y + font + 1)
  }
  for (let i = Math.ceil(y / step) * step; i < y + height; i += step) {
    grid += `M${x} ${i + 0.5}h${width}`
    if (i - y >= font * 2) label(i, x + 3, i - 3)
    else if (i !== x || i !== y) label(i, x + 3, Math.max(i, y + font) + font + 3)
  }
  // A pale halo keeps one-pixel lines legible over both dark and light pages.
  for (const stroke of ['stroke:white;stroke-width:3;opacity:.32', 'stroke:#102030;opacity:.52']) {
    const path = document.createElementNS(ns, 'path')
    path.setAttribute('d', grid)
    path.style.cssText = stroke
    svg.append(path)
  }
  svg.append(labels)
  document.documentElement.append(host)
  return window.devicePixelRatio
}

export async function captureFrame(tab: TabPage, { selector, ref, target, rect }: PeekTarget) {
  const { session } = tab
  if (target) await target.scrollIntoViewIfNeeded({ timeout: 3000 })
  const { cssVisualViewport: viewport } = await session.send('Page.getLayoutMetrics')
  let { clientWidth: width, clientHeight: height } = viewport
  let x = 0,
    y = 0
  if (rect) {
    x = rect.x
    y = rect.y
    width = Math.min(rect.width, viewport.clientWidth - x)
    height = Math.min(rect.height, viewport.clientHeight - y)
    if (![x, y, rect.width, rect.height].every(Number.isFinite) || x < 0 || y < 0 || width < 16 || height < 16) {
      throw new InvalidPeekTarget()
    }
  } else if (target) {
    const box = await target.boundingBox({ timeout: 3000 })
    if (!box) throw new InvalidPeekTarget()
    ;({ x, y, width, height } = box)
  } else if (ref || selector) {
    let backendNodeId = ref?.backendNodeId
    if (selector) {
      const { root } = await session.send('DOM.getDocument', { depth: 0 })
      const { nodeIds } = await session.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector }).catch(error => {
        if (error instanceof Error && /DOM Error while querying|invalid selector/i.test(error.message)) {
          throw new InvalidPeekTarget()
        }
        throw error
      })
      if (nodeIds.length !== 1) throw new InvalidPeekTarget()
      backendNodeId = (await session.send('DOM.describeNode', { nodeId: nodeIds[0] })).node.backendNodeId
    }
    const { model } = await session.send('DOM.getBoxModel', { backendNodeId })
    const xs = model.border.filter((_, i) => i % 2 === 0)
    const ys = model.border.filter((_, i) => i % 2 === 1)
    x = Math.min(...xs)
    y = Math.min(...ys)
    width = Math.max(...xs) - Math.min(...xs)
    height = Math.max(...ys) - Math.min(...ys)
  }
  if (width <= 0 || height <= 0) throw new InvalidPeekTarget()
  const clip = { x, y, width, height }
  const overview = !rect && !target && !ref && !selector
  const scale = Math.min(rect ? 2 : 1, (overview ? 960 : 1280) / Math.max(width, height))
  const step = rect && Math.max(width, height) <= 500 ? 50 : 100
  const id = `skydive-grid-${randomUUID()}`
  try {
    const dpr = await tab.page.evaluate(drawRulers, { id, clip, step, scale })
    // CDP screenshots use page offsets; rulers and mouse events use viewport CSS pixels.
    const { data } = await session.send('Page.captureScreenshot', {
      format: 'jpeg',
      quality: overview ? 65 : rect ? 90 : 80,
      captureBeyondViewport: true,
      clip: { x: viewport.pageX + x, y: viewport.pageY + y, width, height, scale: scale / dpr },
    })
    return {
      image: `data:image/jpeg;base64,${data}`,
      geometry: {
        viewport: { width: viewport.clientWidth, height: viewport.clientHeight },
        clip,
        ...(overview && scale < 1 && { imageScale: scale }),
      },
    }
  } finally {
    await tab.page.evaluate(id => document.getElementById(id)?.remove(), id)
  }
}

export function imageHash(image: string) {
  return createHash('sha256')
    .update(image.slice(image.indexOf(',') + 1), 'base64')
    .digest('hex')
}
