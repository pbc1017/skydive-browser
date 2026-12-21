import assert from 'node:assert/strict'
import { diffSnapshots } from './observation/ax-diff.ts'
import { formatNode } from './observation/ax-snapshot.ts'
import { RefRegistry } from './observation/ref-registry.ts'

const registry = new RefRegistry('bench')
const nodes = Array.from({ length: 1000 }, (_, i) => ({
  role: 'checkbox',
  name: `Item ${i}`,
  frameId: 'root',
  landmark: 'main',
  backendNodeId: i + 1,
  checked: false,
}))
function snapshot() {
  const refs = registry.reconcile(nodes, 1)
  return { tabId: 'bench', epoch: 1, url: 'about:blank', nodes: refs, text: refs.map(formatNode).join('\n') }
}
const previous = snapshot()
assert.ok(nodes[500])
nodes[500].checked = true
const current = snapshot()
const start = performance.now()
const diff = diffSnapshots(previous, current)
console.log({
  elapsedMs: performance.now() - start,
  fullBytes: Buffer.byteLength(current.text),
  diffBytes: Buffer.byteLength(diff.text),
  change: diff.text,
})
