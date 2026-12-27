import { createHash } from 'node:crypto'
import type { Locator } from 'playwright-core'
import sharp from 'sharp'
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
  padding?: number
  visibleOnly?: boolean
  selector?: string
  ref?: Pick<SignedRef, 'backendNodeId'>
  target?: Locator
  rect?: Rect
}

export async function capture(tab: TabPage, selector?: string, ref?: Pick<SignedRef, 'backendNodeId'>) {
  return (await captureFrame(tab, { selector, ref })).image
}

// Keep only the last ruler, never page pixels. Viewport captures typically
// have identical geometry across turns, even when the page changes entirely.
let lastRuler: { svg: string; pixels: Promise<Buffer> } | undefined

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
    labels.push(`<text x="${x + space > right ? x - space : x + 3}" y="${top + font + 1}">${x}</text>`)
  }
  for (let y = Math.ceil(top / step) * step; y < bottom; y += step) {
    grid += `M${left} ${y + 0.5}h${right - left}`
    if (y - top >= font * 2) labels.push(`<text x="${left + 3}" y="${y - 3}">${y}</text>`)
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${clip.x} ${clip.y} ${clip.width} ${clip.height}" preserveAspectRatio="none">
    <path d="${grid}" stroke="white" stroke-width="3" opacity=".32"/><path d="${grid}" stroke="#102030" opacity=".65"/>
    <g font-family="monospace" font-size="${font}" font-weight="bold" fill="#102030" stroke="white" stroke-width=".5">${labels.join('')}</g></svg>`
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
  { selector, ref, target, rect, visibleOnly, padding = 0 }: PeekTarget,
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
  if (width <= 0 || height <= 0) throw new InvalidPeekTarget()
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
