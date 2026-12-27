import type { CDPSession } from 'playwright-core'
import type { TabPage } from '../broker/cdp.ts'
import { FrameSessions } from '../broker/frames.ts'
import { safeText, safeUrl } from '../shared/sanitize.ts'
import type { AxNodeSummary, AxSnapshot, SignedRef } from '../types.ts'
import type { RefRegistry } from './ref-registry.ts'
import type { SnapshotCache } from './snapshot-cache.ts'

export interface SnapshotOptions {
  goal?: string
  scope?: ReadonlySet<number>
  query?: string
  maxNodes?: number
  maxLabelChars?: number
  previous?: AxSnapshot
  cache?: SnapshotCache
}

declare const cdp: CDPSession
export type AxNode = Awaited<ReturnType<typeof cdp.send<'Accessibility.getFullAXTree'>>>['nodes'][number]

const interactive = new Set([
  'button',
  'checkbox',
  'combobox',
  'gridcell',
  'link',
  'listbox',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'radio',
  'scrollbar',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
])
const layers = new Set(['dialog', 'alertdialog', 'menu', 'listbox', 'popover'])
const landmarks = new Set([...layers, 'navigation', 'main', 'form', 'region'])
const display = new Set(['heading', 'status', 'alert', 'img', 'progressbar', 'paragraph'])

function password(node: AxNode) {
  return (
    node.role?.value === 'password' ||
    node.properties?.some(p => {
      const value = String(p.value.value)
      if (/^(?:is)?(?:password|protected|protectedText)$/i.test(p.name)) return value === 'true'
      if (/^(?:type|inputType|textInputType)$/i.test(p.name)) return value === 'password'
      return p.name === 'autocomplete' && /(?:^|\s)(?:current|new)-password(?:\s|$)/i.test(value)
    })
  )
}

export function summarizeTree(nodes: AxNode[], defaultFrameId: string, frameHint?: string): AxNodeSummary[] {
  const byId = new Map(nodes.map(n => [n.nodeId, n]))
  const result: AxNodeSummary[] = []
  next: for (const node of nodes) {
    let role = String(node.role?.value ?? '')
    if (node.ignored || !node.backendDOMNodeId || password(node)) continue
    // Contenteditable hosts can retain a generic or structural AX role.
    if (
      !interactive.has(role) &&
      node.properties?.some(p => p.name === 'editable') &&
      node.properties.some(p => p.name === 'focusable' && p.value.value)
    )
      role = 'textbox'
    const focused = node.properties?.some(p => p.name === 'focused' && String(p.value.value) === 'true')
    // Chromium leaves paragraph names empty; a result frame often reports its
    // output as a single StaticText child. Keep it separate from editor text.
    const child = frameHint && role === 'paragraph' && node.childIds?.length === 1 && byId.get(node.childIds[0] ?? '')
    const name =
      node.name?.value ||
      (child && !child.ignored && !password(child) && child.role?.value === 'StaticText' && child.name?.value)
    // Small graphical panels often expose popups only as StaticText in a
    // named region. Deliver that text with the controls and their AX diff.
    const panelText = nodes.length <= 512 && role === 'StaticText' && !!name
    if (!panelText && !interactive.has(role) && !(display.has(role) && name) && !(focused && role !== 'RootWebArea'))
      continue
    let inLayer = layers.has(role)
    let frameId = frameHint ? defaultFrameId : node.frameId
    let landmark = ''
    let parent = node.parentId && byId.get(node.parentId)
    while (parent) {
      if (password(parent)) continue next
      if (
        panelText &&
        (interactive.has(String(parent.role?.value)) || parent.properties?.some(p => p.name === 'editable'))
      )
        continue next
      frameId ??= parent.frameId
      const kind = String(parent.role?.value ?? '')
      if (!parent.ignored && layers.has(kind)) inLayer = true
      if (!parent.ignored && landmarks.has(kind)) {
        const name = parent.name?.value
        if (!landmark) landmark = name ? `${kind}:${safeText(String(name))}` : kind
      }
      parent = parent.parentId && byId.get(parent.parentId)
    }
    if (panelText && !landmark.startsWith('region:')) continue
    const summary: AxNodeSummary = {
      role,
      name: safeText(String(name || '')),
      backendNodeId: node.backendDOMNodeId,
      frameId: frameId ?? defaultFrameId,
      landmark,
    }
    if (frameHint) summary.frameHint = frameHint
    if (inLayer) summary.inLayer = true
    // Chromium also reports password inputs as ordinary textboxes with a masked AX value.
    const value = node.value?.value
    if (value != null && !(role === 'textbox' && /^•+$/.test(String(value)))) summary.value = safeText(String(value))
    if (focused) summary.focused = true
    for (const prop of node.properties ?? []) {
      const v = prop.value.value
      if (prop.name === 'checked') summary.checked = v === 'mixed' ? v : String(v) === 'true'
      if (prop.name === 'pressed') summary.pressed = v === 'mixed' ? v : String(v) === 'true'
      if (prop.name === 'expanded' || prop.name === 'selected') summary[prop.name] = String(v) === 'true'
      if (prop.name === 'disabled') summary.disabled = String(v) === 'true'
    }
    result.push(summary)
  }
  return result
}

export function formatNode(node: SignedRef) {
  const parts = [node.ref, node.role, JSON.stringify(node.name)]
  if (node.frameHint) parts.push(`[frame=${node.frameHint}]`)
  if (node.landmark) {
    const label = /^[\w:-]+$/.test(node.landmark) ? node.landmark : JSON.stringify(node.landmark)
    parts.push(`[landmark=${label}]`)
  }
  if (node.value !== undefined) parts.push(`[value=${JSON.stringify(node.value)}]`)
  if (node.checked !== undefined) parts.push(`[checked=${node.checked}]`)
  for (const key of ['pressed', 'expanded', 'selected'] as const) {
    if (node[key] !== undefined) parts.push(`[${key}=${node[key]}]`)
  }
  if (node.focused) parts.push('[focused]')
  if (node.disabled) parts.push('[disabled]')
  return parts.join(' ')
}

export function hiddenLine(count: number) {
  return `... +${count} hidden; use query or selector`
}

function budget(nodes: SignedRef[], options: SnapshotOptions) {
  const prior = options.previous?.full
  const limitNodes = options.maxNodes ?? 150
  const goal = nodes.length > limitNodes ? options.goal?.toLowerCase() : undefined
  function priority(node: SignedRef) {
    const control = interactive.has(node.role)
    // An outer popover can mark the entire dashboard inLayer. Prefer the
    // explicit foreground landmark even when region controls also have that flag.
    if (control && layers.has(node.landmark.split(':', 1)[0] ?? '')) return -1
    if (control && node.name.length >= 3 && goal?.includes(node.name.toLowerCase())) return 0
    if (control && node.inLayer) return 0
    if (node.focused) return 1
    const old = prior?.get(node.ref)
    if (prior && (!old || formatNode(old) !== formatNode(node))) return 2
    return control ? (node.disabled ? 4 : 3) : 5
  }
  const limit = options.maxLabelChars ?? 80
  const clip = (s: string) => (s.length <= limit ? s : Array.from(s).slice(0, limit).join(''))
  const counts = nodes.length > limitNodes && nodes.some(n => n.frameHint) ? new Map<string, number>() : undefined
  return nodes
    .map(node => {
      const rank = priority(node)
      // Share equal-priority slots across documents on crowded pages.
      let order = 0
      if (counts) {
        const key = `${rank}:${node.frameId}`
        order = counts.get(key) ?? 0
        counts.set(key, order + 1)
      }
      return { node, rank, order }
    })
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, limitNodes)
    .map(({ node }) => {
      const view = { ...node, name: clip(node.name), landmark: clip(node.landmark) }
      if (node.value !== undefined) view.value = clip(node.value)
      return view
    })
}

export function header(snapshot: Pick<AxSnapshot, 'tabId' | 'epoch' | 'url'>) {
  return `TAB ${snapshot.tabId} v${snapshot.epoch} ${snapshot.url}`
}

export class InvalidSelector extends SyntaxError {}

export async function scopeIds(session: CDPSession, selector: string, rootId?: number) {
  const nodeId = rootId ?? (await session.send('DOM.getDocument', { depth: 0 })).root.nodeId
  const { nodeIds } = await session.send('DOM.querySelectorAll', { nodeId, selector }).catch(error => {
    if (error instanceof Error && /DOM Error while querying|invalid selector/i.test(error.message)) {
      throw new InvalidSelector()
    }
    throw error
  })
  const ids = new Set<number>()
  // A selector root can be absent from AX (e.g. an ignored <div>).
  for (const nodeId of nodeIds) {
    const { node } = await session.send('DOM.describeNode', { nodeId, depth: -1, pierce: true })
    const stack = [node]
    for (let item = stack.pop(); item; item = stack.pop()) {
      ids.add(item.backendNodeId)
      for (const child of item.children ?? []) stack.push(child)
      for (const shadow of item.shadowRoots ?? []) stack.push(shadow)
    }
  }
  return ids
}

export async function readAx(
  source: TabPage | CDPSession,
  observer?: Pick<SnapshotCache, 'watch' | 'invalidate'>,
): Promise<{
  tree: AxNode[]
  root: AxNode | undefined
  summaries: AxNodeSummary[]
  canvas?: AxNode
}> {
  const session = 'session' in source ? source.session : source
  const { nodes: tree } = await session.send('Accessibility.getFullAXTree')
  const root = tree.find(n => n.role?.value === 'RootWebArea')
  const summaries = summarizeTree(tree, root?.frameId ?? '')
  const isCanvas = (n: AxNode) => !n.ignored && n.role?.value === 'Canvas'
  const result = { tree, root, summaries, canvas: tree.find(isCanvas) }
  if (!('session' in source) || !root?.frameId) return result
  const frames = source.page.frames?.()
  if (!frames || frames.length <= 1) return result
  source.frames ??= new FrameSessions(source, root.frameId)
  const cache = source.frames
  const children = await cache.visible(frames)
  if (observer) {
    const sessions = new Set(children.map(child => child.session))
    sessions.delete(session)
    await Promise.all([...sessions].map(observer.watch))
  }
  const groups = await Promise.all(
    children.map(async ({ frame, session, id, key }) => {
      const ax = await session.send('Accessibility.getFullAXTree', { frameId: id }).catch(() => undefined)
      if (!ax || !cache.get(key)) {
        observer?.invalidate()
        return
      }
      const url = URL.parse(frame.url())
      const frameHint = url && /^https?:$/.test(url.protocol) ? url.hostname : 'embedded'
      return {
        summaries: summarizeTree(ax.nodes, key, frameHint),
        // Only local frames share the main session's backend IDs and viewport.
        canvas: session === source.session ? ax.nodes.find(isCanvas) : undefined,
      }
    }),
  )
  for (const group of groups) {
    if (!group) continue
    result.canvas ??= group.canvas
    for (const node of group.summaries) summaries.push(node)
  }
  return result
}

// A definition list's text is normally omitted from compact AX. Include the
// matching entry only on a targeted query, without allocating extra refs.
function definition(tree: AxNode[], query: string) {
  const term = tree.find(
    n => !n.ignored && n.role?.value === 'term' && String(n.name?.value).toLowerCase().includes(query),
  )
  if (!term) return
  const byId = new Map(tree.map(n => [n.nodeId, n]))
  const siblings = byId.get(term.parentId ?? '')?.childIds
  if (!siblings) return
  const entry = byId.get(siblings[siblings.indexOf(term.nodeId) + 1] ?? '')
  if (entry?.role?.value !== 'definition' || entry.ignored) return
  for (let n: AxNode | undefined = term; n; n = byId.get(n.parentId ?? '')) if (password(n)) return
  const text = (n: AxNode | undefined): string => {
    if (!n || password(n)) return ''
    if (!n.ignored && n.role?.value === 'StaticText') return String(n.name?.value ?? '')
    return n.childIds?.map(id => text(byId.get(id))).join('') ?? ''
  }
  return safeText(`${term.name?.value}: ${text(entry)}`)
    .slice(0, 600)
    .toWellFormed()
}

export async function takeSnapshot(
  source: TabPage | CDPSession,
  registry: RefRegistry,
  epoch: number,
  options: SnapshotOptions = {},
): Promise<AxSnapshot> {
  return snapshotFromAx(await readAx(source, options.cache), registry, epoch, options)
}

export function snapshotFromAx(
  { tree, root, summaries, canvas }: Awaited<ReturnType<typeof readAx>>,
  registry: RefRegistry,
  epoch: number,
  options: SnapshotOptions,
): AxSnapshot {
  const url = root?.properties?.find(p => p.name === 'url')?.value.value
  const { scope } = options
  const query = options.query?.trim().toLowerCase()
  const all = registry.reconcile(summaries, epoch)
  const matched = all.filter(
    n =>
      (!scope || (n.frameId === root?.frameId && scope.has(n.backendNodeId))) &&
      (!query || [n.role, n.name, n.landmark, n.value].join(' ').toLowerCase().includes(query)),
  )
  const nodes = budget(matched, options)
  const hidden = matched.length - nodes.length
  const meta = { tabId: registry.tabId, epoch, url: safeUrl(String(url ?? '')) }
  const controls = all.filter(n => interactive.has(n.role))
  // Unlabelled decorative links alone don't make a rich DOM page visual-only.
  const hasCanvasOrEmptyInteractive =
    !controls.some(n => n.name) || controls.some(n => !n.name && n.role !== 'link') || !!canvas
  const lines = [header(meta), ...nodes.map(formatNode)]
  const context = query && !scope && definition(tree, query)
  if (context) lines.splice(1, 0, JSON.stringify(context))
  if (hidden) lines.push(hiddenLine(hidden))
  const snapshot: AxSnapshot = {
    ...meta,
    hasCanvasOrEmptyInteractive,
    nodes,
    text: lines.join('\n'),
    hidden,
    interactive: controls.length,
    hasCanvas: !!canvas,
  }
  return Object.defineProperties(snapshot, {
    full: { value: new Map(all.map(n => [n.ref, n])) },
    documentId: { value: String(root?.backendDOMNodeId ?? meta.url) },
    canvasId: { value: canvas?.backendDOMNodeId },
  })
}
