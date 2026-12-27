import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { ScriptedLiveSession } from '../../src/engine/live-session.ts'
import { ScriptedStreamProvider, type StreamingProvider } from '../../src/engine/providers.ts'
import { StreamOperator } from '../../src/engine/stream-operator.ts'
import { defined } from '../defined.ts'
import { engineTabs, options } from './tab-fixture.ts'

test('finishReason: only completed flushes a final line; complete earlier lines still execute', async () => {
  for (const finishReason of ['length', 'cancelled', 'interrupted', 'failed', 'completed'] as const) {
    const live = new ScriptedLiveSession([[{ text: 't1 check_layout\nt1 check_layout', finishReason }]])
    const run = await new StreamOperator(engineTabs('A'), live).run('check', { ...options, maxTurns: 1 })
    assert.equal(run.finishReason, finishReason)
    assert.equal(run.metrics.commandsExecuted, finishReason === 'completed' ? 2 : 1)
  }
  const eof = await new StreamOperator(engineTabs('A'), {
    async *stream() {
      yield { seq: 0, text: 't1 check_layout' }
    },
  }).run('check', { ...options, maxTurns: 1 })
  assert.equal(eof.metrics.commandsExecuted, 0)
})

test('operator: a gap or conflicting replay rejects the turn without flushing its last command', async () => {
  const tabs = engineTabs('A')
  let count = 0
  Object.assign(defined(tabs.get('A')).tab.page, { evaluate: async () => count++ })
  for (const seq of [0, 2]) {
    const op = new StreamOperator(tabs, {
      async *stream() {
        yield { seq: 0, text: 't1 check_layout' }
        yield { seq, text: '\n', finishReason: 'completed' }
      },
    })
    await assert.rejects(op.run('test', options), /Invalid stream sequence/)
  }
  assert.equal(count, 0)
})

test('operator deduplicates command IDs within a turn and accepts deliberate repeats and new turns', async () => {
  let turn = 0
  const run = await new StreamOperator(engineTabs('A'), {
    async *stream() {
      if (++turn === 3) {
        yield { seq: 0, text: 'done ok', finishReason: 'completed' }
        return
      }
      const text = 't1 check_layout\n'
      yield { seq: 0, text, commandId: 'one' }
      yield { seq: 1, text, commandId: 'one' }
      yield { seq: 2, text, commandId: 'two' }
      yield { seq: 3, text: '', finishReason: 'completed' }
    },
  }).run('check', options)
  assert.equal(run.metrics.commandsExecuted, 4)
  assert.equal(run.metrics.turns, 3)
})

test('steer while queued overrides the initial goal before the first response', async () => {
  const session = new ScriptedLiveSession([['done new']])
  const op = new StreamOperator(engineTabs('A'), session)
  op.steer('new')
  const result = await op.run('old', { ...options, maxTurns: 1 })
  assert.equal(result.summary, 'new')
  assert.equal(session.stats.prompts, 1)
  assert.match(defined(session.observations[0]).text, /Task: old$/)
  assert.equal(defined(session.observations[1]).text, '[STEER] new')
  assert.match(defined(session.observations[2]).text, /e1 textbox/)
})

test('steer after generation drops the old FIFO and sends only the latest AX change', async () => {
  const tabs = engineTabs('A')
  const tab = defined(tabs.get('A')).tab
  const live = new ScriptedLiveSession([['t1 wait old\nt1 check_layout\ndone old'], ['done revised']])
  const op = new StreamOperator(tabs, live)
  const send = tab.session.send.bind(tab.session)
  let changed = false
  Object.assign(tab.session, {
    async send(method: string, params: unknown) {
      if (method === 'Accessibility.getFullAXTree' && changed) {
        const { nodes } = await send(method)
        return { nodes: nodes.map(n => (n.nodeId === 's' ? { ...n, value: { type: 'string', value: 'updated' } } : n)) }
      }
      return send(method as 'Page.enable', params as undefined)
    },
  })
  Object.assign(tab.page, {
    async waitForSelector(_selector: string, { signal }: { signal: AbortSignal }) {
      setImmediate(() => {
        changed = true
        op.steer('new goal')
      })
      await delay(1000, undefined, { signal })
    },
  })
  const run = await op.run('old goal', options)
  assert.equal(run.summary, 'revised')
  assert.equal(run.results[1]?.code, 'DROPPED')
  assert.equal(live.observations[1]?.text, '[STEER] new goal')
  assert.equal(live.observations[2]?.text, '~ e1 textbox "Search" [landmark=main] [value="updated"]\nSHORT')
})

test('StreamOperator: first complete command runs while the provider is still generating', async () => {
  const tabs = engineTabs('A')
  let called = false
  Object.assign(defined(tabs.get('A')).tab.page, {
    evaluate: async () => {
      called = true
    },
  })
  const start = performance.now()
  let finish = 0
  const provider: StreamingProvider = {
    async *stream(prompt, opts) {
      assert.match(prompt, /e1 textbox/)
      if (finish) {
        assert.match(prompt, /Actions executed;/)
        yield { seq: 0, text: 'done ok', finishReason: 'completed' }
        return
      }
      yield* new ScriptedStreamProvider(['t1 check_lay', 'out\n', { text: 'done early', delayMs: 35 }]).stream(
        prompt,
        opts,
      )
      assert.ok(called)
      finish = performance.now() - start
    },
  }
  const run = await new StreamOperator(tabs, provider).run('layout', options)
  assert.equal(run.summary, 'ok')
  assert.equal(run.metrics.commandsExecuted, 1)
  assert.ok(run.metrics.ttfmMs !== null && run.metrics.ttfmMs < finish)
  assert.equal(run.metrics.estimatedTokens, Math.ceil((run.metrics.inputBytes + run.metrics.outputBytes) / 4))
})

test('StreamOperator: unexpected epoch aborts generation, drops old FIFO, preserves siblings and resends full AX', async () => {
  const tabs = engineTabs('A', 'B')
  const { tab, watcher } = defined(tabs.get('A'))
  watcher.start(tab.page)
  Object.assign(tab.page, {
    async waitForSelector() {
      Object.assign(tab.page.mainFrame(), { url: () => 'https://example.org/next' })
      ;(tab.page as unknown as EventEmitter).emit('framenavigated', tab.page.mainFrame())
      await delay(5)
    },
  })
  let turns = 0
  let aborted = false
  const provider: StreamingProvider = {
    async *stream(prompt, { signal } = {}) {
      if (++turns === 1) {
        defined(signal).addEventListener('abort', () => {
          aborted = true
        })
        yield { seq: 0, text: 't1 wait main\nt1 check_layout\nt2 check_layout\n' }
        await delay(500, undefined, { signal })
        throw new Error('Generation should have been interrupted')
      }
      assert.match(prompt, /Replan/)
      assert.match(prompt, /TAB t1 v2/)
      assert.match(prompt, /e1 textbox/)
      yield { seq: 0, text: 'done safe', finishReason: 'completed' }
    },
  }
  try {
    const run = await new StreamOperator(tabs, provider).run('handle navigation', options)
    assert.ok(aborted)
    assert.equal(run.metrics.turns, 2)
    assert.equal(run.metrics.replanAborts, 1)
    assert.equal(run.metrics.staleDrops, 1)
    assert.equal(run.results[2]?.code, undefined)
    assert.equal(run.results[2]?.tabId, 'B')
    assert.equal(watcher.listenerCount('epoch'), 0)
  } finally {
    await watcher.stop()
  }
})
