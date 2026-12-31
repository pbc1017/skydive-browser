import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CDPSession } from 'playwright-core'
import { diffSnapshots, ObservationState } from '../../src/observation/ax-diff.ts'
import { type AxNode, formatNode, scopeIds, summarizeTree, takeSnapshot } from '../../src/observation/ax-snapshot.ts'
import { RefRegistry } from '../../src/observation/ref-registry.ts'
import type { AxNodeSummary, AxSnapshot } from '../../src/types.ts'
import { defined } from '../defined.ts'
import { fakeTab, tree } from './tab-fixture.ts'

const node: AxNodeSummary = {
  backendNodeId: 1,
  frameId: 'root',
  landmark: 'main',
  role: 'textbox',
  name: 'Search',
}

test('refs: stable snapshots are immutable; replacements and retired IDs never reuse a number', () => {
  const refs = new RefRegistry('tab')
  const first = refs.sign(node, 1)
  assert.equal(first.ref, 'e1')
  assert.equal(refs.sign({ ...node, value: 'abc' }, 2).ref, 'e1')
  assert.equal(first.value, undefined)
  assert.equal(first.epoch, 1)
  assert.equal(refs.sign({ ...node, name: 'Find' }, 2).ref, 'e1')
  assert.equal(refs.get(first.ref)?.name, 'Find')
  assert.equal(refs.sign({ ...node, backendNodeId: 2 }, 2).ref, 'e2')
  refs.reconcile([], 3)
  assert.equal(refs.get(first.ref), undefined)
  assert.equal(refs.sign(node, 3).ref, 'e3')
  assert.equal(refs.successor().sign(node, 4).ref, 'e4')
  assert.equal(new RefRegistry('other').sign(node, 3).ref, 'e1')
})

test('refs: equal backend IDs in separate frames stay independent through retirement', () => {
  const refs = new RefRegistry('tab')
  const child = { ...node, frameId: 'child' }
  const sibling = { ...node, frameId: 'sibling' }
  assert.deepEqual(
    refs.reconcile([node, child, sibling], 1).map(n => n.ref),
    ['e1', 'e2', 'e3'],
  )
  assert.deepEqual(
    refs.reconcile([sibling, node], 1).map(n => n.ref),
    ['e3', 'e1'],
  )
  assert.equal(refs.get('e2'), undefined)
  const context = defined(refs.context('e2'))
  assert.deepEqual(refs.candidates('e2', context), [])
  assert.equal(refs.sign(child, 1).ref, 'e4')
  assert.deepEqual(refs.candidates('e2', context), ['e4'])
  assert.equal(refs.successor().context('e2'), undefined)
})

test('diff: additions, state changes, removals, navigation and empty delta', () => {
  const refs = new RefRegistry('tab')
  const before: AxSnapshot = {
    tabId: 'tab',
    epoch: 1,
    url: 'https://example.org',
    text: '',
    nodes: [refs.sign(node, 1), refs.sign({ ...node, backendNodeId: 2 }, 1)],
  }
  const after = {
    ...before,
    nodes: [refs.sign({ ...node, value: 'new' }, 1), refs.sign({ ...node, backendNodeId: 3, disabled: true }, 1)],
  }
  const diff = diffSnapshots(before, after)
  assert.deepEqual(diff.removed, ['e2'])
  assert.deepEqual(diff.changed, [after.nodes[0]])
  assert.deepEqual(diff.added, [after.nodes[1]])
  assert.equal(
    diff.text,
    '~ e1 textbox "Search" [landmark=main] [value="new"]\n' + '+ e3 textbox "Search" [landmark=main] [disabled]\n- e2',
  )
  assert.equal(diffSnapshots(after, after).text, '(no change)')
  assert.equal(diffSnapshots(after, { ...after, epoch: 2 }).text, 'TAB tab v2 https://example.org')
  assert.throws(() => diffSnapshots(before, { ...after, tabId: 'bad' }))
})

test('AX: nearest named landmark, ignored roots, CSS scope and query keep live refs stable', async () => {
  const { session } = fakeTab('about:blank')
  const refs = new RefRegistry('tab')
  const full = await takeSnapshot(session, refs, 1)
  assert.equal(full.nodes.length, 2)
  assert.equal(formatNode(defined(full.nodes[1])), 'e1 textbox "Search" [landmark=main]')
  assert.equal(full.text.split('\n').length, 3)
  assert.equal(full.text.split('\n')[0], 'TAB tab v1 about:blank')
  const scope = await scopeIds(session, '#account')
  const scoped = await takeSnapshot(session, refs, 1, { scope, query: 'KEEP' })
  assert.deepEqual(scoped.nodes, [full.nodes[0]])
  assert.equal(scoped.nodes[0]?.landmark, 'dialog:Account settings')
  assert.equal(scoped.nodes[0]?.checked, 'mixed')
  assert.equal((await takeSnapshot(session, refs, 1, { scope, query: 'Search' })).nodes.length, 0)
  assert.equal((await takeSnapshot(session, refs, 1)).text, full.text)
  assert.equal(summarizeTree(tree, 'fallback')[1]?.frameId, 'root')
})

test('AX budget: layer, focus and changed controls win; hidden refs stay valid until actually removed', async () => {
  const { session } = fakeTab()
  const refs = new RefRegistry('tab')
  const send = session.send.bind(session)
  const nodes: AxNode[] = [
    defined(tree[2]),
    ...Array.from({ length: 200 }, (_, i) => ({
      ...defined(tree[1]),
      nodeId: `n${i}`,
      backendDOMNodeId: i + 1,
      name: { type: 'string' as const, value: `Field ${i} ${'가'.repeat(100)}` },
    })),
  ]
  Object.assign(session, {
    send(method: string) {
      if (method === 'Accessibility.getFullAXTree') return { nodes }
      return send(method as 'Page.enable')
    },
  })
  const state = new ObservationState()
  const targeted = await takeSnapshot(session, refs, 1, { maxNodes: 1, goal: `Find Field 197 ${'가'.repeat(100)}` })
  assert.equal(targeted.nodes[0]?.backendNodeId, 198)
  const first = await takeSnapshot(session, refs, 1)
  state.stage(first)
  assert.equal(state.delivered, undefined)
  state.confirm()
  defined(nodes[200]).parentId = 'd'
  defined(nodes[199]).properties = [{ name: 'focused', value: { type: 'boolean', value: true } }]
  defined(nodes[198]).value = { type: 'string', value: 'x'.repeat(130) }
  const current = await takeSnapshot(session, refs, 1, { previous: first })
  assert.equal(current.nodes.length, 150)
  assert.deepEqual(
    current.nodes.slice(0, 3).map(n => n.backendNodeId),
    [200, 199, 198],
  )
  assert.equal(defined(current.nodes[0]).name.length, 80)
  assert.equal(defined(current.nodes[2]).value?.length, 80)
  assert.match(current.text, /\.\.\. \+50 hidden; use query or selector$/)
  assert.ok(refs.get('e150') && refs.get('e198')?.value?.length === 130)
  assert.doesNotMatch(state.stage(current), /^- e/m)
  assert.equal(state.delivered, first)
  state.confirm()
  nodes.splice(150, 1)
  const next = await takeSnapshot(session, refs, 1, { maxNodes: 2, maxLabelChars: 5 })
  assert.equal(next.nodes[0]?.name.length, 5)
  assert.match(state.stage(next), /^- e150$/m)
  assert.equal(refs.get('e150'), undefined)
  state.reset()
  assert.equal(state.stage(next), next.text)
})

test('AX budget and diff: foreground controls precede 220 dashboard buttons', async () => {
  const { session } = fakeTab()
  const refs = new RefRegistry('tab')
  const nodes: AxNode[] = []
  function add(role: string, name: string, parentId?: string) {
    const n: AxNode = {
      nodeId: String(nodes.length + 1),
      backendDOMNodeId: nodes.length + 1,
      ignored: false,
      role: { type: 'role', value: role },
      name: { type: 'string', value: name },
      parentId,
    }
    nodes.push(n)
    return n
  }
  const chart = add('region', 'Cost rate USD/min by user')
  for (let i = 0; i < 220; i++) add('button', `Legend ${i}`, chart.nodeId)
  const send = session.send.bind(session)
  Object.assign(session, {
    send: (method: string) => (method === 'Accessibility.getFullAXTree' ? { nodes } : send(method as 'Page.enable')),
  })
  const before = await takeSnapshot(session, refs, 1)
  defined(nodes[1]).properties = [{ name: 'focused', value: { type: 'boolean', value: true } }]
  const dialog = add('dialog', 'Time range')
  const range = add('region', 'Quick ranges', dialog.nodeId)
  for (let i = 1; i <= 16; i++) add('checkbox', `Last ${i} hours`, range.nodeId)
  for (const role of ['radio', 'option', 'textbox', 'button', 'link']) add(role, role, dialog.nodeId)
  add('checkbox', 'Disabled range', dialog.nodeId).properties = [
    { name: 'disabled', value: { type: 'boolean', value: true } },
  ]
  add('option', 'Choice', add('listbox', 'Results').nodeId)
  add('menuitem', 'Settings', add('menu', 'Actions').nodeId)
  add('button', 'Dismiss', add('alertdialog', 'Alert').nodeId)
  add('button', 'Pick', add('popover', 'Palette').nodeId)
  const current = await takeSnapshot(session, refs, 2, { previous: before })
  const diff = diffSnapshots(before, current)
  assert.equal(current.nodes.length, 150)
  assert.equal(diff.added.length, 27)
  assert.deepEqual(current.nodes.slice(0, 27), diff.added)
  assert.equal(current.nodes[27]?.name, 'Legend 0')
  assert.equal(diff.added.filter(n => n.role === 'checkbox').length, 17)
  assert.match(diff.text, /option "Choice" \[landmark=listbox:Results\]/)
  assert.match(diff.text, /menuitem "Settings" \[landmark=menu:Actions\]/)
  assert.match(diff.text, /button "Pick" \[landmark=popover:Palette\]/)
  assert.match(diff.text, /\+97 hidden/)
  // An incidental outer layer must not let the region's earlier DOM order
  // crowd out direct dialog controls even if both have inLayer=true.
  const outer = add('menu', 'Outer')
  chart.parentId = outer.nodeId
  add('checkbox', 'Last 1 hour', dialog.nodeId)
  const layered = await takeSnapshot(session, refs, 2)
  assert.match(layered.text, /checkbox "Last 1 hour" \[landmark="dialog:Time range"\]/)
})

test('one AX call masks password roles, protected text and their descendants in every snapshot view', async () => {
  const calls: string[] = []
  const secret = { value: 'never-expose' }
  const nodes = [
    {
      nodeId: 'root',
      role: { value: 'RootWebArea' },
      properties: [{ name: 'url', value: { value: 'https://example.org/path?never-expose' } }],
    },
    ...['password', 'protected', 'inputType', 'role'].flatMap((property, i) => [
      {
        nodeId: `p${i}`,
        backendDOMNodeId: 10 + i,
        role: { value: property === 'role' ? 'password' : 'textbox' },
        value: secret,
        properties: [{ name: property, value: { value: property === 'inputType' ? 'password' : true } }],
      },
      { ...tree[3], nodeId: `c${i}`, parentId: `p${i}`, backendDOMNodeId: 20 + i, name: secret },
    ]),
    { ...tree[1], value: { value: 'ordinary' } },
  ]
  const session = {
    async send(method: string) {
      calls.push(method)
      return { nodes }
    },
  } as unknown as CDPSession
  const snapshot = await takeSnapshot(session, new RefRegistry('tab'), 1)
  assert.deepEqual(calls, ['Accessibility.getFullAXTree'])
  assert.equal(snapshot.url, 'https://example.org/path')
  assert.equal(snapshot.nodes[0]?.value, 'ordinary')
  assert.doesNotMatch(JSON.stringify([snapshot, ...defined(snapshot.full).values()]), /never-expose/)
})
