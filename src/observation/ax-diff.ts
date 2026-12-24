import type { AxDiff, AxSnapshot } from '../types.ts'
import { formatNode, header, hiddenLine } from './ax-snapshot.ts'

export function diffSnapshots(previous: AxSnapshot, current: AxSnapshot): AxDiff {
  if (previous === current) return { added: [], changed: [], removed: [], text: '(no change)' }
  if (previous.tabId !== current.tabId) throw new Error('Cannot diff different tabs')
  const before = new Map(previous.nodes.map(n => [n.ref, n]))
  const diff: AxDiff = { added: [], changed: [], removed: [], text: '' }
  const lines: string[] = []
  if (header(previous) !== header(current)) lines.push(header(current))
  for (const node of current.nodes) {
    const old = before.get(node.ref)
    if (!old) {
      diff.added.push(node)
      lines.push(`+ ${formatNode(node)}`)
    } else if (formatNode(old) !== formatNode(node)) {
      diff.changed.push(node)
      lines.push(`~ ${formatNode(node)}`)
    }
    before.delete(node.ref)
  }
  for (const ref of before.keys()) {
    if (current.full?.has(ref)) continue
    diff.removed.push(ref)
    lines.push(`- ${ref}`)
  }
  if (current.hidden) lines.push(hiddenLine(current.hidden))
  diff.text = lines.join('\n') || '(no change)'
  return diff
}

// The model retains previously delivered refs even when they fall out of budget.
export class ObservationState {
  latest?: AxSnapshot
  delivered?: AxSnapshot

  stage(snapshot: AxSnapshot) {
    this.latest = snapshot
    return this.delivered ? diffSnapshots(this.delivered, snapshot).text : snapshot.text
  }

  confirm() {
    const current = this.latest
    if (!current) return
    const visible = new Set(current.nodes.map(n => n.ref))
    const retained = this.delivered?.nodes.filter(n => !visible.has(n.ref) && current.full?.has(n.ref)) ?? []
    this.delivered = retained.length
      ? Object.defineProperty({ ...current, nodes: [...current.nodes, ...retained] }, 'full', { value: current.full })
      : current
  }

  reset() {
    this.delivered = undefined
  }
}
