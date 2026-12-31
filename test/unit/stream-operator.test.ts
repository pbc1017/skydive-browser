import assert from 'node:assert/strict'
import type { EventEmitter } from 'node:events'
import { test } from 'node:test'
import sharp from 'sharp'
import { BeforeSendError, ScriptedLiveSession } from '../../src/engine/live-session.ts'
import { StreamOperator } from '../../src/engine/stream-operator.ts'
import { defined } from '../defined.ts'
import { dynamicFixture } from './daemon-fixture.ts'
import { engineTabs, options } from './tab-fixture.ts'

test('wait_url follows main-frame redirects without a replan or URL disclosure', async t => {
  const { post, parent, live } = await dynamicFixture(t, ['t1@v1 wait_url */complete* 200', 'done verified'])
  await post('/tabs/parent/claim')
  const { page } = parent
  const frame = page.mainFrame()
  Object.assign(page, {
    url: () => frame.url(),
    async waitForURL(match: (url: URL) => boolean, opts: { waitUntil: string; timeout: number }) {
      assert.equal(opts.waitUntil, 'commit')
      assert.equal(opts.timeout, 200)
      for (const path of ['redirect', 'complete?private#secret']) {
        Object.assign(frame, { url: () => `https://example.org/${path}` })
        ;(page as unknown as EventEmitter).emit('framenavigated', frame)
        assert.equal(match(new URL(frame.url())), path.startsWith('complete'))
      }
    },
  })
  const run = await post('/stream', { task: 'wait for redirect' })
  assert.equal(run.status, 'done')
  assert.equal(run.metrics.replanAborts, 0)
  assert.deepEqual(run.results, [{ tabId: 'parent', action: 'wait_url', epoch: 3, effect: 'changed' }])
  assert.match(defined(live.observations[1]).text, /wait_url -> matched/)
  assert.doesNotMatch(JSON.stringify(live.observations), /private|secret/)
})

test('wait_url: abort cancels the pending native wait and releases the epoch listener', async () => {
  const tabs = engineTabs('A')
  const { tab, watcher } = defined(tabs.get('A'))
  const started = Promise.withResolvers<AbortSignal>()
  Object.assign(tab.page, {
    async waitForURL(_: unknown, { signal }: { signal: AbortSignal }) {
      started.resolve(signal)
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  const operator = new StreamOperator(tabs, new ScriptedLiveSession([['t1 wait_url complete']]))
  const run = operator.run('wait', options)
  const signal = await started.promise
  operator.abort()
  await assert.rejects(run, { name: 'AbortError' })
  assert.equal(signal.aborted, true)
  assert.equal(watcher.listenerCount('epoch'), 0)
})

test('loop guard: same URL stays at v1, warns after two then blocks the third action', async t => {
  const turns = Array(3).fill('t1@v1 goto https://example.org')
  const { post, parent, live } = await dynamicFixture(t, [...turns, 'done checked'])
  let attempts = 0
  Object.assign(parent.page, { goto: async () => attempts++ })
  await post('/tabs/parent/claim')
  const result = await post('/stream', { task: 'navigate' })
  assert.equal(result.status, 'done')
  assert.deepEqual(
    result.results.map((r: { code?: string; effect: string }) => r.code ?? r.effect),
    ['unchanged', 'unchanged', 'LOOP_BLOCKED'],
  )
  assert.equal(attempts, 2)
  assert.match(defined(live.observations[2]).text, /unchanged twice/)
  assert.match(defined(live.observations[3]).text, /LOOP_BLOCKED/)
})

test('loop guard: an uncertain destructive result is never retried automatically', async t => {
  const { post, parent, live } = await dynamicFixture(t, ['t1 eval fixture', 't1 eval fixture', 'done verified'])
  await post('/tabs/parent/claim')
  let attempts = 0
  Object.assign(parent.page, { evaluate: async () => ++attempts })
  const result = await post('/stream', { task: 'execute', allowDestructive: true })
  assert.equal(attempts, 1)
  assert.equal(result.results[0].effect, 'unknown')
  assert.equal(result.results[1].code, 'LOOP_BLOCKED')
  assert.match(defined(live.observations[1]).text, /do not retry/)
})

test('loop guard: rechecks each queued mutation when it reaches the front of the FIFO', async t => {
  const { post, actions } = await dynamicFixture(t, ['t1 click e2\nt1 click e2\nt1 click e2', 'done verified'])
  await post('/tabs/parent/claim')
  const result = await post('/stream', { task: 'cancel' })
  assert.deepEqual(actions, ['parent:2', 'parent:2'])
  assert.equal(result.results[2].code, 'LOOP_BLOCKED')
})

test('autonomous completion requests missing findings; direct batches allow bare done', async t => {
  const { post, dsl, live } = await dynamicFixture(t, ['done', 'Done: all three verified'])
  await post('/tabs/parent/claim')
  const run = await post('/stream', { task: 'check all three' })
  assert.equal(run.status, 'done')
  assert.equal(run.summary, 'all three verified')
  assert.equal(run.metrics.turns, 2)
  assert.equal(run.metrics.invalidDslTurns, 0)
  assert.ok(
    defined(live.observations[1]).text.includes(
      'done requires a non-empty summary with the requested findings (e.g. done <answer>).',
    ),
  )
  const direct = await dsl('done')
  assert.equal(direct.status, 'done')
  assert.equal(direct.summary, '')
})

test('autonomous completion needs a separate verification turn; direct batches keep their summary', async t => {
  const { post, dsl, live, actions } = await dynamicFixture(t, ['t1 click e1\ndone early', 'done verified'])
  await post('/tabs/parent/claim')
  const run = await post('/stream', { task: 'click OK' })
  assert.equal(run.status, 'done')
  assert.equal(run.summary, 'verified')
  assert.equal(run.metrics.turns, 2)
  assert.match(
    defined(live.observations[1]).text,
    /Actions executed; inspect updated observations across all tabs before outputting done\.\n\(no change\)/,
  )
  const direct = await dsl('t1 click e2\ndone cancelled')
  assert.equal(direct.status, 'done')
  assert.equal(direct.summary, 'cancelled')
  assert.deepEqual(actions, ['parent:1', 'parent:2'])
  const last = new ScriptedLiveSession([['t1 check_layout\ndone early']])
  const limited = await new StreamOperator(engineTabs('A'), last).run('layout', { ...options, maxTurns: 1 })
  assert.equal(limited.status, 'max_turns')
  assert.equal(limited.summary, undefined)
})

test('verification bounds and sanitizes the whole summary; interrupted summaries are discarded', async () => {
  const live = new ScriptedLiveSession([
    [{ text: 'done incomplete\nsecond\n', finishReason: 'length' }],
    ['done\nFirst\nhttps://example.org/path?query\n', 'x'.repeat(5000)],
  ])
  const run = await new StreamOperator(engineTabs('A'), live).run('verify', options)
  assert.equal(run.metrics.turns, 2)
  assert.equal(run.metrics.invalidDslTurns, 0)
  assert.match(defined(run.summary), /^First\nhttps:\/\/example.org\/path\nx+$/)
  assert.ok(defined(run.summary).length <= 4000)
})

test('deferred completion resets the empty-turn count even between pairs of bad responses', async () => {
  const live = new ScriptedLiveSession([
    [],
    ['No.'],
    ['t1 check_layout\ndone first\nsecond'],
    [],
    ['No.'],
    ['done verified'],
  ])
  const run = await new StreamOperator(engineTabs('A'), live).run('verify', options)
  assert.equal(run.summary, 'verified')
  assert.equal(run.metrics.invalidDslTurns, 2)
  assert.equal(run.metrics.commandsExecuted, 1)
})

test('live feedback preserves JSON values, layout and a standalone filtered snapshot within a prompt budget', async () => {
  const tabs = engineTabs('A')
  const values = ['line\n"two"', { a: true }, ['x', 0], 0, false, null, '', 'x'.repeat(5000)]
  Object.assign(defined(tabs.get('A')).tab.page, {
    evaluate: async (js: unknown) => (typeof js === 'string' ? values[Number(js)] : { horizontalOverflow: 0 }),
  })
  const live = new ScriptedLiveSession([
    [`${values.map((_, i) => `t1 eval ${i}`).join('\n')}\nt1 check_layout`],
    ['t1 snapshot Search'],
    ['done verified'],
  ])
  const result = await new StreamOperator(tabs, live).run('inspect', options)
  assert.equal(result.summary, 'verified')
  const lines = defined(live.observations[1]).text.split('\n')
  for (const [i, value] of values.slice(0, -1).entries()) assert.equal(lines[i], `t1 eval -> ${JSON.stringify(value)}`)
  assert.match(defined(lines[7]), /^t1 eval -> "x{3999}… \[truncated\]$/)
  assert.equal(defined(result.results[7]).value, values[7])
  assert.equal(lines[8], 't1 check_layout -> {"horizontalOverflow":0}')
  assert.match(defined(live.observations[2]).text, /^t1 snapshot -> TAB t1 v1 .*\ne1 textbox "Search"/)
  assert.doesNotMatch(defined(live.observations[2]).text, /checkbox/)
})

test('a failed ref identifies the action and dropped dependents without echoing input or blocking siblings', async () => {
  const live = new ScriptedLiveSession([['t1 type e99 "omitted"\nt1 click e2\nt2 check_layout'], ['done checked']])
  const result = await new StreamOperator(engineTabs('A', 'B'), live).run('inspect', options)
  assert.equal(result.summary, 'checked')
  const next = defined(live.observations[1]).text
  assert.match(
    next,
    /t1 type e99 -> AMBIGUOUS_OR_MISSING\nt1 click e2 -> DROPPED\nt2 check_layout -> {"horizontalOverflow":12}/,
  )
  assert.doesNotMatch(next, /omitted/)
})

test('a missing or invalid peek selector returns fresh AX and lets the model finish without a screenshot', async () => {
  const tabs = engineTabs('A')
  const { session } = defined(tabs.get('A')).tab
  const send = session.send.bind(session)
  Object.assign(session, {
    async send(method: string, params: { selector: string }) {
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { clientWidth: 200, clientHeight: 200 } }
      if (method === 'DOM.querySelectorAll') {
        if (params.selector === '[') throw new Error('DOM Error while querying')
        return { nodeIds: [] }
      }
      return send(method as 'Page.enable')
    },
  })
  const live = new ScriptedLiveSession([['t1 peek missing\ndone early'], ['t1 peek ['], ['done verified']])
  const run = await new StreamOperator(tabs, live).run('verify', options)
  assert.equal(run.summary, 'verified')
  assert.deepEqual(
    run.results.map(r => r.code),
    ['INVALID_PEEK_TARGET', 'INVALID_PEEK_TARGET'],
  )
  for (const observation of live.observations.slice(1)) {
    assert.match(observation.text, /INVALID_PEEK_TARGET[\s\S]+TAB t1/)
    assert.equal(observation.image, undefined)
  }
})

test('a non-DSL response triggers a full observation with syntax feedback', async () => {
  const live = new ScriptedLiveSession([['```'], ['done verified']])
  const run = await new StreamOperator(engineTabs('A'), live).run('verify', options)
  assert.equal(run.metrics.invalidDslTurns, 1)
  assert.equal(run.summary, 'verified')
  assert.ok(
    defined(live.observations[1]).text.includes(
      'Invalid DSL. Output executable lines starting with t1/t2..., or finish with one line starting with: done <your complete answer>.',
    ),
  )
  assert.match(defined(live.observations[1]).text, /TAB t1/)
})

test('loop guard: three refused or empty turns stop early; steer clears both counters', async () => {
  const missing = 't1 click e999'
  const stuck = await new StreamOperator(
    engineTabs('A'),
    new ScriptedLiveSession([[missing], [], [missing], ['done late']]),
  ).run('test', { ...options, maxTurns: 20 })
  assert.equal(stuck.status, 'stuck')
  assert.equal(stuck.metrics.turns, 3)
  const tabs = engineTabs('A')
  Object.assign(defined(tabs.get('A')).tab.page, { goto: async () => {}, waitForLoadState: async () => {} })
  const same = 't1 goto https://example.org'
  const live = new ScriptedLiveSession([
    [same],
    [same],
    [missing],
    [missing],
    ['t1 wait steer\n'],
    [missing],
    [same],
    ['done new'],
  ])
  const op = new StreamOperator(tabs, live)
  Object.assign(defined(tabs.get('A')).tab.page, { waitForSelector: async () => op.steer('new') })
  const result = await op.run('old', { ...options, maxTurns: 12 })
  assert.equal(result.summary, 'new')
  assert.equal(result.results.filter(r => r.action === 'goto' && !r.code).length, 3)
  assert.equal(result.metrics.steers, 1)
})

test('delivery: a failed push never promotes the delta; recovery starts from full AX', async () => {
  const attempts: string[] = []
  class Flaky extends ScriptedLiveSession {
    override async pushObservation(text: string) {
      attempts.push(text)
      if (attempts.length === 2) throw new BeforeSendError()
      await super.pushObservation(text)
    }
  }
  const live = new Flaky([['t1 check_layout'], ['done recovered']])
  const run = await new StreamOperator(engineTabs('A'), live).run('observe', { ...options, maxTurns: 2 })
  assert.equal(run.summary, 'recovered')
  assert.equal(run.metrics.commandsExecuted, 1)
  assert.match(defined(attempts[1]), /\(no change\)/)
  assert.match(defined(attempts[2]), /TAB t1 v1 .*\ne2 checkbox/)
})

test('delivery: failure after queueing reconnects once before sending a fresh full view', async () => {
  class Disconnect extends ScriptedLiveSession {
    reconnects = 0
    override async generate() {
      if (this.stats.prompts === 2) throw new BeforeSendError()
      await super.generate()
    }
    async reconnect() {
      this.reconnects++
      this.pending = []
      this.failure = undefined
    }
  }
  const live = new Disconnect([['t1 check_layout'], ['done ok']])
  const run = await new StreamOperator(engineTabs('A'), live).run('observe', options)
  assert.equal(run.summary, 'ok')
  assert.equal(live.reconnects, 1)
  assert.equal(run.metrics.commandsExecuted, 1)
  assert.match(defined(live.observations[1]).text, /TAB t1 v1 .*\ne2 checkbox/)
})

async function jpeg(background: string) {
  return (
    await sharp({ create: { width: 200, height: 100, channels: 3, background } })
      .jpeg()
      .toBuffer()
  ).toString('base64')
}

test('stale epoch recovery supplies current AX and a viewport image', async () => {
  const tabs = engineTabs('A')
  const { tab } = defined(tabs.get('A'))
  const data = await jpeg('white')
  const send = tab.session.send.bind(tab.session)
  Object.assign(tab.page, { evaluate: async () => 1 })
  Object.assign(tab.session, {
    send(method: string) {
      if (method === 'Page.getLayoutMetrics')
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 500, clientHeight: 300 } }
      if (method === 'Page.captureScreenshot') return { data }
      return send(method as 'Page.enable')
    },
  })
  const live = new ScriptedLiveSession([['t1@v99 click e1'], ['done verified']])
  const result = await new StreamOperator(tabs, live).run('check', options)
  assert.equal(result.metrics.commandsExecuted, 0)
  assert.match(defined(live.observations[1]).text, /STALE_EPOCH[\s\S]*TAB t1 v1/)
  assert.ok(live.observations[1]?.image)
})

test('oversized eval feedback tells the model how to limit read-only results', async t => {
  const { post, parent, live } = await dynamicFixture(t, ['t1 eval fixture', 'done checked'])
  await post('/tabs/parent/claim')
  Object.assign(parent.page, { evaluate: async () => 'x'.repeat(20000) })
  await post('/stream', { task: 'check' })
  assert.match(defined(live.observations[1]).text, /EVAL_RESULT_TOO_LARGE: .*slice.*16 KiB/)
})

test('canvas: automatic crop on the first turn, identical peeks suppressed and changed JPEG delivered', async () => {
  const tabs = engineTabs('A')
  const { tab } = defined(tabs.get('A'))
  const send = tab.session.send.bind(tab.session)
  const [white, black] = await Promise.all([jpeg('white'), jpeg('black')])
  let captures = 0
  Object.assign(tab.page, { evaluate: async () => 1 })
  Object.assign(tab.session, {
    send(method: string, params: { backendNodeId: number; clip: { width: number } }) {
      if (method === 'Accessibility.getFullAXTree')
        return { nodes: [{ nodeId: 'c', ignored: false, role: { value: 'Canvas' }, backendDOMNodeId: 42 }] }
      if (method === 'Page.getLayoutMetrics')
        return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 500, clientHeight: 300 } }
      if (method === 'DOM.getBoxModel') {
        assert.equal(params.backendNodeId, 42)
        return { model: { border: [0, 0, 200, 0, 200, 100, 0, 100] } }
      }
      if (method === 'Page.captureScreenshot') {
        if (!captures) assert.equal(params.clip.width, 200)
        return { data: ++captures === 3 ? black : white }
      }
      return send(method as 'Page.enable')
    },
  })
  const live = new ScriptedLiveSession([['t1 peek'], ['t1 peek'], ['t1 peek'], ['done ok']])
  const result = await new StreamOperator(tabs, live).run('canvas', options)
  assert.equal(captures, 4)
  // A viewport and a canvas crop have different rulers even on a blank page.
  assert.ok(live.observations.every(o => o.image))
  assert.deepEqual(
    result.results.map(r => r.effect),
    ['changed', 'changed', 'changed'],
  )
})

test('ref failures accumulate per tab, ignore dropped commands and deduplicate only the last sent frame', async () => {
  const tabs = engineTabs('A', 'B')
  const data = await jpeg('white')
  const captures: string[] = []
  for (const [id, { tab }] of tabs) {
    const send = tab.session.send.bind(tab.session)
    Object.assign(tab.page, { evaluate: async () => 1 })
    Object.assign(tab.session, {
      send(method: string) {
        if (method === 'Page.getLayoutMetrics')
          return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 500, clientHeight: 300 } }
        if (method === 'Page.captureScreenshot') {
          captures.push(id)
          return { data }
        }
        return send(method as 'Page.enable')
      },
    })
  }
  const failed = 't1 click e99\nt1 type e99 "dropped"'
  const live = new ScriptedLiveSession([
    [`${failed}\nt2 click e99`],
    [`${failed}\nt2 check_layout`],
    [`${failed}\nt2 check_layout`],
    [`${failed}\nt2 check_layout`],
    ['done checked'],
  ])
  const run = await new StreamOperator(tabs, live).run('test', options)
  assert.equal(run.summary, 'checked')
  assert.deepEqual(captures, ['A', 'A'])
  assert.deepEqual(
    live.observations.map(o => !!o.image),
    [false, false, true, false, false],
  )
  assert.match(
    defined(live.observations[2]).text,
    /\[VISUAL FALLBACK t1\] AX interaction stalled;[\s\S]+\[PEEK t1 viewport=500x300 clip=0,0,500,300\]/,
  )
  assert.match(defined(live.observations[4]).text, /\[VISUAL FALLBACK t1\]/)
})
