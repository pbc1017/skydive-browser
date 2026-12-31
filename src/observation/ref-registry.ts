import type { ActionEffect, AxNodeSummary, SignedRef } from '../types.ts'

const effectFields = ['role', 'name', 'value', 'checked', 'pressed', 'expanded', 'selected', 'disabled'] as const
const identity = (node: AxNodeSummary) => `${node.frameId}:${node.backendNodeId}`
type Context = Pick<SignedRef, 'frameId' | 'role' | 'name' | 'landmark'>

export class RefRegistry {
  readonly tabId: string
  private next = 1
  private readonly byId = new Map<string, SignedRef>()
  private readonly byRef = new Map<string, SignedRef>()
  private readonly retired = new Map<string, Context>()
  private observed?: readonly AxNodeSummary[]

  constructor(tabId: string) {
    this.tabId = tabId
  }

  get(ref: string) {
    return this.byRef.get(ref)
  }

  // Capture before reconciliation: the failing ref can disappear during the read.
  context(ref: string) {
    return this.get(ref) ?? this.retired.get(ref)
  }

  candidates(ref: string, context: Context) {
    const matches: string[] = []
    for (const node of this.byRef.values()) {
      if (
        node.ref !== ref &&
        node.frameId === context.frameId &&
        node.role === context.role &&
        node.name === context.name &&
        node.landmark === context.landmark
      )
        matches.push(node.ref)
      if (matches.length === 6) break
    }
    return matches
  }

  // Never reissue an old eN after a transport reset, even for the same target.
  successor() {
    const registry = new RefRegistry(this.tabId)
    registry.next = this.next
    return registry
  }

  preview() {
    const copy = this.successor()
    for (const [key, node] of this.byId) copy.byId.set(key, node)
    for (const [key, node] of this.byRef) copy.byRef.set(key, node)
    return copy
  }

  retire(ref: string) {
    const signed = this.byRef.get(ref)
    if (!signed) return
    const { frameId, role, name, landmark } = signed
    this.retired.set(ref, { frameId, role, name, landmark })
    const oldest = this.retired.keys().next().value
    if (this.retired.size > 512 && oldest) this.retired.delete(oldest)
    this.byId.delete(identity(signed))
    this.byRef.delete(ref)
  }

  sign(node: AxNodeSummary, epoch: number): SignedRef {
    const id = identity(node)
    const old = this.byId.get(id)
    const ref = old?.ref ?? `e${this.next++}`
    const summary = { ...node, tabId: this.tabId, epoch, ref }
    if (node.role === 'password') delete summary.value
    const signed = Object.freeze(summary)
    this.byId.set(id, signed)
    this.byRef.set(ref, signed)
    return signed
  }

  // Reconcile the complete tree before applying view filters. A query change
  // should never retire a live ref. Retired numbers stay retired.
  reconcile(nodes: AxNodeSummary[], epoch: number) {
    const live = new Set(nodes.map(identity))
    for (const [id, node] of this.byId) {
      if (!live.has(id)) this.retire(node.ref)
    }
    const signed = nodes.map(node => this.sign(node, epoch))
    this.observed = signed
    return signed
  }

  // Reuse the latest observation instead of fetching AX before dispatch.
  // A transient post-action view must never retire or reassign a queued ref.
  recordEffect(nodes: AxNodeSummary[]): ActionEffect {
    const prior = this.observed
    this.observed = nodes
    if (!prior) return 'unknown'
    return prior.length === nodes.length &&
      nodes.every((node, i) => effectFields.every(key => node[key] === prior[i]?.[key]))
      ? 'unchanged'
      : 'changed'
  }
}
