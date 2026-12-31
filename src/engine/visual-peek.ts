import { createHash } from 'node:crypto'
import type { Locator } from 'playwright-core'
import sharp from 'sharp'
import type { TabPage } from '../broker/cdp.ts'
import type { SignedRef } from '../types.ts'

export class InvalidPeekTarget extends Error {
  readonly hint: string

  constructor({ clientWidth, clientHeight }: { clientWidth: number; clientHeight: number }) {
    super('Invalid peek target')
    this.hint =
      'Use peek for the full viewport.' +
      (clientWidth >= 16 && clientHeight >= 16
        ? ` Or use peek_xy 0 0 ${Math.min(320, Math.floor(clientWidth))} ${Math.min(240, Math.floor(clientHeight))} for the top left.`
        : '')
  }
}

// A large embedded editor or SVG map can expose only its toolbar to AX.
export async function hasVisualPanel(tab: TabPage) {
  const panel = await tab.page.evaluateHandle(() =>
    Array.from(document.querySelectorAll('iframe, canvas, svg:has(path)')).find(el => {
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
  try {
    if (!panel.asElement()) return false
    await panel.evaluate(waitForCanvasPaint)
    return true
  } finally {
    await panel.dispose()
  }
}

export type Point = { x: number; y: number }
export type Rect = Point & { width: number; height: number }
interface PeekTarget {
  waitForCanvas?: boolean
  padding?: number
  visibleOnly?: boolean
  selector?: string
  ref?: Pick<SignedRef, 'backendNodeId'>
  target?: Locator
  rect?: Rect
}

// Sample a separate surface: requesting a context on an uninitialized source
// canvas could prevent the page from subsequently choosing WebGL.
async function waitForCanvasPaint(this: Element, panel: Element | undefined = this) {
  if (!panel || !['canvas', 'iframe'].includes(panel.localName)) return
  const child = panel.localName === 'iframe' ? (panel as HTMLIFrameElement).contentDocument : null
  if (panel.localName === 'iframe' && !child) return
  const sample = new OffscreenCanvas(32, 32).getContext('2d', { willReadFrequently: true })
  if (!sample) return
  await new Promise<void>(resolve => {
    let frame = 0
    const timeout = setTimeout(finish, 350)
    function finish() {
      cancelAnimationFrame(frame)
      clearTimeout(timeout)
      resolve()
    }
    const check = () => {
      try {
        if (!panel.isConnected) return finish()
        const canvas = child ? child.querySelector('canvas') : (panel as HTMLCanvasElement)
        // Script text in a loading frame is not visible content.
        // biome-ignore lint/performance/useDomNodeTextContent: only wait on a visually empty panel
        if (!canvas && (child?.readyState === 'complete' || child?.body?.innerText.trim())) return finish()
        if (canvas?.width && canvas.height) {
          sample.clearRect(0, 0, 32, 32)
          sample.drawImage(canvas, 0, 0, 32, 32)
          const pixels = new Uint32Array(sample.getImageData(0, 0, 32, 32).data.buffer)
          if (pixels.some(pixel => pixel !== pixels[0])) return finish()
        }
        frame = requestAnimationFrame(check)
      } catch {
        // Cross-origin pixels cannot be inspected. Capture normally.
        finish()
      }
    }
    check()
  })
}

export async function capture(tab: TabPage, selector?: string, ref?: Pick<SignedRef, 'backendNodeId'>) {
  return (await captureFrame(tab, { selector, ref })).image
}

// Keep only the last ruler, never page pixels. Viewport captures typically
// have identical geometry across turns, even when the page changes entirely.
let lastRuler: { svg: string; pixels: Promise<Buffer> } | undefined

// Numeric rulers need no font discovery or text shaping. Draw seven-segment
// digits in CSS coordinates so the first capture costs the same as later ones.
const segments = ['M1 0h4', 'M5 0v4', 'M5 4v4', 'M1 8h4', 'M1 4v4', 'M1 0v4', 'M1 4h4']
const digits = ['012345', '12', '01643', '01623', '5612', '05623', '056423', '012', '0123456', '501623']

function rulerLabel(value: number, x: number, baseline: number, font: number) {
  const strokes = Array.from(String(value), (digit, i) => {
    const path = Array.from(digits[Number(digit)] ?? '', s => segments[Number(s)]).join('')
    return `<path transform="translate(${7 * i} 0)" d="${path}"/>`
  }).join('')
  return `<g transform="translate(${x} ${baseline - font * 0.8}) scale(${font / 10})">${strokes}</g>`
}

// Rasterize the ruler in screenshot space, preserving viewport CSS labels.
async function ruledImage(
  data: string,
  clip: Rect,
  viewport: { width: number; height: number },
  step: number,
  quality: number,
) {
  const input = sharp(Buffer.from(data, 'base64'))
  const { width, height } = await input.metadata()
  const font = Math.min(21, 13 * Math.max(1, clip.width / width))
  let grid = ''
  const labels: string[] = []
  // An explicit ref crop may include a huge offscreen element. Label only
  // viewport points that can actually receive input, regardless of crop size.
  const left = Math.max(0, clip.x),
    top = Math.max(0, clip.y)
  const right = Math.min(viewport.width, clip.x + clip.width),
    bottom = Math.min(viewport.height, clip.y + clip.height)
  if (right <= left || bottom <= top) return data
  for (let x = Math.ceil(left / step) * step; x < right; x += step) {
    grid += `M${x + 0.5} ${top}v${bottom - top}`
    const space = String(x).length * font * 0.62 + 4
    labels.push(rulerLabel(x, x + space > right ? x - space : x + 3, top + font + 1, font))
  }
  for (let y = Math.ceil(top / step) * step; y < bottom; y += step) {
    grid += `M${left} ${y + 0.5}h${right - left}`
    if (y - top >= font * 2) labels.push(rulerLabel(y, left + 3, y - 3, font))
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${clip.x} ${clip.y} ${clip.width} ${clip.height}" preserveAspectRatio="none">
    <path d="${grid}" stroke="white" stroke-width="3" opacity=".32"/><path d="${grid}" stroke="#102030" opacity=".65"/>
    <defs><g id="labels" fill="none" stroke-linecap="round">${labels.join('')}</g></defs>
    <use href="#labels" stroke="white" stroke-width="2.5"/><use href="#labels" stroke="#102030" stroke-width="1.4"/></svg>`
  if (lastRuler?.svg !== svg) lastRuler = { svg, pixels: sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer() }
  const [rgb, rgba] = await Promise.all([input.removeAlpha().toColourspace('srgb').raw().toBuffer(), lastRuler.pixels])
  // Most of the ruler is transparent. Blend only its ink, avoiding a
  // full-frame conversion to and from a four-channel composite surface.
  for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
    const alpha = rgba[i + 3] ?? 0
    if (!alpha) continue
    for (let c = 0; c < 3; c++) rgb[j + c] = ((rgb[j + c] ?? 0) * (255 - alpha) + (rgba[i + c] ?? 0) * alpha) / 255
  }
  return (
    await sharp(rgb, { raw: { width, height, channels: 3 } })
      .jpeg({ quality })
      .toBuffer()
  ).toString('base64')
}

export async function captureFrame(
  tab: TabPage,
  { selector, ref, target, rect, visibleOnly, waitForCanvas, padding = 0 }: PeekTarget,
) {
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
      throw new InvalidPeekTarget(viewport)
    }
  } else if (target) {
    const box = await target.boundingBox({ timeout: 3000 })
    if (!box) throw new InvalidPeekTarget(viewport)
    ;({ x, y, width, height } = box)
  } else if (ref || selector) {
    let backendNodeId = ref?.backendNodeId
    if (selector) {
      const { root } = await session.send('DOM.getDocument', { depth: 0 })
      const { nodeIds } = await session.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector }).catch(error => {
        if (error instanceof Error && /DOM Error while querying|invalid selector/i.test(error.message)) {
          throw new InvalidPeekTarget(viewport)
        }
        throw error
      })
      if (nodeIds.length !== 1) throw new InvalidPeekTarget(viewport)
      backendNodeId = (await session.send('DOM.describeNode', { nodeId: nodeIds[0] })).node.backendNodeId
    }
    if (waitForCanvas) {
      const { object } = await session.send('DOM.resolveNode', { backendNodeId })
      if (object.objectId) {
        try {
          await session.send('Runtime.callFunctionOn', {
            objectId: object.objectId,
            functionDeclaration: waitForCanvasPaint.toString(),
            awaitPromise: true,
          })
        } finally {
          await session.send('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {})
        }
      }
    }
    let model: { border: number[] }
    try {
      ;({ model } = await session.send('DOM.getBoxModel', { backendNodeId }))
    } catch (error) {
      if (error instanceof Error && /could not compute box model/i.test(error.message))
        throw new InvalidPeekTarget(viewport)
      throw error
    }
    const xs = model.border.filter((_, i) => i % 2 === 0)
    const ys = model.border.filter((_, i) => i % 2 === 1)
    x = Math.min(...xs) - padding
    y = Math.min(...ys) - padding
    width = Math.max(...xs) + padding - x
    height = Math.max(...ys) + padding - y
  }
  if (visibleOnly) {
    const right = Math.min(x + width, viewport.clientWidth)
    const bottom = Math.min(y + height, viewport.clientHeight)
    x = Math.max(0, x)
    y = Math.max(0, y)
    width = right - x
    height = bottom - y
  }
  if (width <= 0 || height <= 0) throw new InvalidPeekTarget(viewport)
  const clip = { x, y, width, height }
  const overview = !rect && !target && !ref && !selector
  const longEdge = overview ? (visibleOnly ? 768 : 960) : visibleOnly ? 960 : 1280
  const scale = Math.min(rect ? 2 : 1, longEdge / Math.max(width, height))
  const step = rect && Math.max(width, height) <= 500 ? 50 : 100
  const quality = overview ? 65 : rect ? 90 : visibleOnly ? 72 : 80
  const dpr = await tab.page.evaluate(() => window.devicePixelRatio)
  // CDP screenshots use page offsets; rulers and mouse events use viewport CSS pixels.
  const { data } = await session.send('Page.captureScreenshot', {
    format: 'jpeg',
    optimizeForSpeed: true,
    quality,
    captureBeyondViewport: true,
    clip: { x: viewport.pageX + x, y: viewport.pageY + y, width, height, scale: scale / dpr },
  })
  const size = { width: viewport.clientWidth, height: viewport.clientHeight }
  return {
    image: `data:image/jpeg;base64,${await ruledImage(data, clip, size, step, quality)}`,
    geometry: {
      viewport: size,
      clip,
      ...(overview && scale < 1 && { imageScale: scale }),
    },
  }
}

export function imageHash(image: string) {
  return createHash('sha256')
    .update(image.slice(image.indexOf(',') + 1), 'base64')
    .digest('hex')
}
