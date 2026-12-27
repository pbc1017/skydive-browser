import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { ScriptedLiveSession } from '../../src/engine/live-session.ts'
import { ObservationPipeline, roundTiming } from '../../src/engine/observation-pipeline.ts'
import { StreamOperator } from '../../src/engine/stream-operator.ts'
import { SnapshotCache } from '../../src/observation/snapshot-cache.ts'
import { defined } from '../defined.ts'
import { engineTabs, options } from './tab-fixture.ts'

function fixture() {
  const tabs = engineTabs('A')
  const state = defined(tabs.get('A'))
  const { session } = state.tab
  const send = session.send.bind(session)
  const events = session as unknown as EventEmitter
  let reads = 0
  let invalidateDuringRead = false
  Object.assign(session, {
    async send(method: string) {
      if (method.endsWith('.enable') || method.endsWith('.disable')) return {}
      assert.notEqual(method, 'DOM.getDocument', 'stream AX must not build a full DOM mirror')
      if (method === 'Accessibility.getFullAXTree') {
        reads++
        if (invalidateDuringRead) events.emit('DOM.documentUpdated')
      }
      return send(method as 'Page.enable')
    },
  })
  const cache = new SnapshotCache(state.tab)
  Object.assign(state, { cache })
  return {
    tabs,
    state,
    cache,
    events,
    reads: () => reads,
    race: () => {
      invalidateDuringRead = true
    },
  }
}

test('only an uninterrupted AX read in the same document generation can be reused', async t => {
  const f = fixture()
  t.after(f.cache.dispose)
  const pipeline = new ObservationPipeline()
  const timing = roundTiming()
  const read = () => pipeline.read(f.state, timing)
  assert.equal(await read(), await read())
  assert.equal(f.reads(), 1)
  f.events.emit('Page.frameNavigated')
  await read()
  assert.equal(f.reads(), 2)
  f.state.watcher.checkpoint()
  f.race()
  await read()
  assert.equal(pipeline.current(f.state), undefined)
  assert.equal(timing.reusedObservations, 1)
})

test('a compositor change drops the prepared pixels even when AX is unchanged', async t => {
  const f = fixture()
  t.after(f.cache.dispose)
  const pipeline = new ObservationPipeline()
  await pipeline.read(f.state, roundTiming())
  const entry = defined(pipeline.current(f.state))
  const revision = defined(await f.cache.watchPaint())
  const viewport = { width: 100, height: 100 }
  const frame = { image: 'prepared', geometry: { viewport, clip: { x: 0, y: 0, ...viewport } } }
  entry.pixels = { revision, frame }
  assert.equal(pipeline.pixels(f.state), frame)
  f.events.emit('LayerTree.layerPainted')
  assert.equal(pipeline.pixels(f.state), undefined)
  assert.equal(pipeline.current(f.state), entry)
})

for (const invalidate of [false, true]) {
  test(`post-action prepush ${invalidate ? 'discarded on mutation' : 'confirmed without repeating AX'}`, async t => {
    const f = fixture()
    t.after(f.cache.dispose)
    const staged: string[] = []
    const discarded: string[] = []
    const prepared = Promise.withResolvers<void>()
    let dispatches = 0
    Object.assign(f.state.tab.page, {
      keyboard: {
        async press() {
          dispatches++
        },
      },
    })
    class Session extends ScriptedLiveSession {
      protected override async generate() {
        if (staged.length) return super.generate()
        this.delta('t1 press Escape\n')
        // The action, AX read and item send must finish before response.done.
        await prepared.promise
        this.finish()
      }
      stageObservation(id: string) {
        staged.push(id)
        if (invalidate) f.events.emit('DOM.attributeModified')
        prepared.resolve()
      }
      discardObservation(id: string) {
        discarded.push(id)
      }
    }
    const live = new Session([['done verified']])
    const run = await new StreamOperator(f.tabs, live).run('inspect', options)
    assert.equal(run.status, 'done')
    assert.equal(dispatches, 1)
    assert.equal(run.results[0]?.effect, 'unchanged')
    assert.equal(staged.length, 1)
    assert.deepEqual(discarded, invalidate ? staged : [])
    assert.equal(run.metrics.timings[1]?.prepushHit, invalidate ? 0 : 1)
    assert.equal(f.reads(), invalidate ? 3 : 2)
  })
}
