import type { CDPSession, Frame } from 'playwright-core'
import type { TabPage } from './cdp.ts'

interface Target {
  frame: Frame
  session: CDPSession
  id: string
  key: string
  owned: boolean
}

// Window indices include remote siblings, unlike Page.getFrameTree. They also
// distinguish identical URLs, unnamed frames and multiple srcdoc documents.
function ownerIndex(this: Node, owner: Node = this): number {
  const el = owner as HTMLIFrameElement
  const box = el.getBoundingClientRect()
  if (
    box.width <= 1 ||
    box.height <= 1 ||
    el.clientWidth <= 1 ||
    el.clientHeight <= 1 ||
    !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  )
    return -1
  return Array.prototype.indexOf.call(window, el.contentWindow)
}

async function localIndex(session: CDPSession, frameId: string) {
  const { backendNodeId } = await session.send('DOM.getFrameOwner', { frameId })
  const { object } = await session.send('DOM.resolveNode', { backendNodeId })
  const objectId = object.objectId
  if (!objectId) return -1
  try {
    const { result } = await session.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: String(ownerIndex),
    })
    return Number.isInteger(result.value) ? (result.value as number) : -1
  } finally {
    await session.send('Runtime.releaseObject', { objectId })
  }
}

async function visibleIndex(frame: Frame) {
  const owner = await frame.frameElement()
  try {
    return await owner.evaluate(ownerIndex)
  } finally {
    await owner.dispose()
  }
}

const maxFrames = 32
const tree = async (session: CDPSession) => (await session.send('Page.getFrameTree')).frameTree

// Share cold discovery work among siblings, never across observations.
class Discovery {
  private trees = new Map<CDPSession, ReturnType<typeof tree>>()
  private indices = new Map<string, ReturnType<typeof localIndex>>()

  root(session: CDPSession) {
    const result = this.trees.get(session) ?? tree(session)
    this.trees.set(session, result)
    return result
  }

  async local(parent: Target, frame: Frame, index: number) {
    const stack = [await this.root(parent.session)]
    for (let entry = stack.pop(); entry; entry = stack.pop()) {
      const children = entry.childFrames ?? []
      if (entry.frame.id !== parent.id) {
        stack.push(...children)
        continue
      }
      const matches = children.filter(c => c.frame.url + (c.frame.urlFragment ?? '') === frame.url())
      if (matches.length === 1) return matches[0]?.frame.id
      const candidates = matches.length ? matches : children
      for (let i = 0; i < candidates.length; i += maxFrames) {
        const batch = candidates.slice(i, i + maxFrames)
        const indices = await Promise.all(
          batch.map(({ frame: { id } }) => {
            const result = this.indices.get(id) ?? localIndex(parent.session, id).catch(() => -1)
            this.indices.set(id, result)
            return result
          }),
        )
        const match = batch[indices.indexOf(index)]
        if (match) return match.frame.id
      }
      return
    }
  }
}

export class FrameSessions {
  readonly mainId: string
  private readonly pending = new Map<Frame, Promise<Target | undefined>>()
  private readonly targets = new Map<string, Target>()
  private generation = 0
  private closed = false
  private readonly tab: TabPage

  constructor(tab: TabPage, mainId: string) {
    this.tab = tab
    this.mainId = mainId
    tab.page.on('framedetached', this.remove)
    tab.page.on('framenavigated', this.remove)
    tab.page.once('close', this.dispose)
    tab.session.once('close', this.dispose)
  }

  get(key: string) {
    return this.targets.get(key)
  }
  owns(id: string) {
    return this.mainId === id || [...this.targets.values()].some(target => target.id === id)
  }

  private remove = (frame: Frame) => {
    this.pending.delete(frame)
    for (const [key, target] of this.targets) {
      if (target.frame !== frame) continue
      this.targets.delete(key)
      if (target.owned) {
        // A local descendant can outlive a parent's same-document navigation.
        for (const child of this.targets.values()) {
          if (child.session === target.session) this.remove(child.frame)
        }
        void target.session.detach().catch(() => {})
      }
    }
  }

  dispose = () => {
    this.closed = true
    const { page, session } = this.tab
    page.off('framedetached', this.remove)
    page.off('framenavigated', this.remove)
    page.off('close', this.dispose)
    session.off('close', this.dispose)
    for (const frame of this.pending.keys()) this.remove(frame)
  }

  private resolve(frame: Frame, parent: Target, index: number, discovery: Discovery) {
    const cached = this.pending.get(frame)
    if (cached) return cached
    const active = () => !this.closed && !frame.isDetached() && this.pending.get(frame) === job
    const job: Promise<Target | undefined> = (async () => {
      // Playwright only creates a session for a renderer root (OOPIF).
      const own = await this.tab.page
        .context()
        .newCDPSession(frame)
        .catch(error => {
          if (!/does not have a separate CDP session/.test(error.message)) throw error
        })
      const session = own ?? parent.session
      let adopted = false
      try {
        const id = own ? (await discovery.root(own)).frame.id : await discovery.local(parent, frame, index)
        if (!id || !active() || (parent.key !== this.mainId && !this.targets.has(parent.key))) return
        // A frame can retain its CDP id across a renderer swap that reuses node ids.
        const key = `${id}.${++this.generation}`
        const target = { frame, session, id, key, owned: !!own }
        this.targets.set(key, target)
        adopted = true
        own?.once('close', () => {
          if (active()) this.remove(frame)
        })
        return target
      } finally {
        if (own && !adopted) await own.detach().catch(() => {})
      }
    })()
      .catch(() => undefined)
      .then(target => {
        if (!target && this.pending.get(frame) === job) this.pending.delete(frame)
        return target
      })
    this.pending.set(frame, job)
    return job
  }

  async visible(frames: Frame[]) {
    const { page, session } = this.tab
    const mainId = this.mainId
    const main = page.mainFrame()
    const discovery = new Discovery()
    const seen = new Map<Frame, Promise<Target | undefined>>()
    seen.set(main, Promise.resolve({ frame: main, session, id: mainId, key: mainId, owned: false }))
    const visit = (frame: Frame): Promise<Target | undefined> => {
      const known = seen.get(frame)
      if (known) return known
      const parent = frame.parentFrame()
      if (!parent || frame.isDetached()) return Promise.resolve(undefined)
      const job = visit(parent)
        .then(async target => {
          if (!target || this.closed) return
          const index = await visibleIndex(frame)
          if (index < 0 || frame.isDetached() || this.closed) return
          if (frame.url() === 'about:blank' && !(await frame.evaluate(() => document.body?.hasChildNodes()))) return
          return this.resolve(frame, target, index, discovery)
        })
        .catch(() => undefined)
      seen.set(frame, job)
      return job
    }
    // Hidden owners and empty documents don't consume the visible AX budget.
    const children = frames.filter(f => f !== main && !f.isDetached())
    const targets: Target[] = []
    for (let i = 0; i < children.length && targets.length < maxFrames; ) {
      const batch = children.slice(i, i + maxFrames - targets.length)
      for (const target of await Promise.all(batch.map(visit))) if (target) targets.push(target)
      i += batch.length
    }
    return targets
  }
}
