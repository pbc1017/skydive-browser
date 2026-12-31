import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { setTimeout as delay, setImmediate } from 'node:timers/promises'
import { systemInstruction } from '../../src/engine/dsl-instructions.ts'
import { AutoSession, liveProvider, OpenAIResponsesLiveSession, ResponsesWsPool } from '../../src/engine/providers.ts'
import { ResponsesWsSession } from '../../src/engine/responses-ws-session.ts'
import { StreamOperator } from '../../src/engine/stream-operator.ts'
import { defined } from '../defined.ts'
import { serve } from '../frame-fixture.ts'
import { responsesFixture } from '../responses-fixture.ts'
import { dynamicFixture } from './daemon-fixture.ts'
import { engineTabs, options } from './tab-fixture.ts'

const fallback = (ws: ResponsesWsSession) =>
  new AutoSession({
    ws,
    primary: { name: 'openai-responses', session: new OpenAIResponsesLiveSession({ apiKey: 'fixture' }) },
  })

test('Responses WS: a rejected response preserves the safe code without resending the request', async t => {
  const mock = await responsesFixture(t, (_, send, id) => {
    send({
      type: 'response.failed',
      response: { id, error: { code: 'insufficient_quota', message: 'private-fixture' } },
    })
    return undefined
  })
  const { post, request } = await dynamicFixture(t, [], undefined, () => mock.ws)
  await post('/tabs/parent/claim')
  const response = await request('/stream', { task: 'check' })
  assert.equal(response.status, 502)
  const failure = await response.json()
  assert.equal(failure.code, 'WS_RESPONSE_QUOTA')
  assert.equal(failure.retryable, false)
  assert.equal(mock.requests.length, 1)
  assert.doesNotMatch(JSON.stringify(failure), /private-fixture/)
})

test('Responses WS: default sends rules with AX and chains only completed responses', async t => {
  const mock = await responsesFixture(t, (_req, send, id) => {
    if (id === 'r1') return 't1 check_layout'
    send({ type: 'response.completed', response: { id: 'r1' } })
    return 'done verified'
  })
  const run = await new StreamOperator(engineTabs('A'), fallback(mock.ws)).run('measure', options)
  assert.equal(run.summary, 'verified')
  assert.equal(mock.requests.length, 2)
  const [first, next] = mock.requests
  assert.equal(first?.generate, undefined)
  assert.equal(first?.max_output_tokens, 1024)
  assert.equal(first?.previous_response_id, undefined)
  assert.deepEqual(first?.input[0], { role: 'developer', content: systemInstruction })
  assert.match(JSON.stringify(first?.input[1]), /Task: measure.*e1 textbox/)
  assert.equal(next?.previous_response_id, 'r1')
  assert.deepEqual(
    next?.input.map(item => item.role),
    ['user'],
  )
  assert.match(JSON.stringify(next?.input), /check_layout.*\(no change\)/)
})

test('Responses WS: report length and resume from the last completed response', async t => {
  const usage = { output_tokens: 512 }
  const mock = await responsesFixture(
    t,
    (_req, send, id) => {
      if (id !== 'r2') return 'done ok'
      send({ type: 'response.created', response: { id } })
      send({ type: 'response.output_text.delta', delta: 'done partial' })
      send({
        type: 'response.incomplete',
        response: { id, usage, incomplete_details: { reason: 'max_output_tokens' } },
      })
    },
    { maxOutputTokens: '512' },
  )
  await mock.ws.connect()
  for (const reason of ['completed', 'length', 'completed']) {
    await mock.ws.pushObservation('inspect')
    const chunks = []
    for await (const chunk of mock.ws.streamResponse()) chunks.push(chunk)
    assert.equal(chunks.at(-1)?.finishReason, reason)
  }
  assert.deepEqual(mock.ws.stats.tokens, [usage])
  assert.ok(mock.requests.every(r => r.max_output_tokens === 512))
  assert.deepEqual(
    mock.requests.map(r => r.previous_response_id),
    [undefined, 'r1', 'r1'],
  )
  await mock.ws.close()
})

test('Responses WS: invalid DSL after an action gets one verification turn without reconnecting', async t => {
  const mock = await responsesFixture(t, (_req, _send, id) =>
    id === 'r3' ? 't1 check_layout\nt1 invalid' : 't1 invalid',
  )
  const run = await new StreamOperator(engineTabs('A'), fallback(mock.ws)).run('measure', { ...options, maxTurns: 3 })
  assert.equal(run.status, 'max_turns')
  assert.equal(run.finishReason, 'failed')
  assert.equal(run.metrics.invalidDslTurns, 4)
  assert.equal(run.metrics.commandsExecuted, 1)
  assert.equal(mock.ws.stats.interruptions, 0)
  assert.equal(mock.connections, 1)
  assert.deepEqual(
    mock.requests.map(r => r.previous_response_id),
    [undefined, 'r1', 'r2', 'r3'],
  )
})

test('Responses WS: DSL warmup overlaps AX, then chain only results and diffs on one connection', {
  timeout: 5000,
}, async t => {
  const tabs = engineTabs('A')
  const { session } = defined(tabs.get('A')).tab
  const send = session.send.bind(session)
  const ax = Promise.withResolvers<void>()
  const warm = Promise.withResolvers<void>()
  Object.assign(session, {
    async send(method: string) {
      if (method === 'Accessibility.getFullAXTree') {
        ax.resolve()
        await warm.promise
      }
      return send(method as 'Page.enable')
    },
  })
  const mock = await responsesFixture(
    t,
    (req, send, id) => {
      if (req.generate !== false) return id === 'r2' ? 't1 check_layout\n' : 'done ok'
      warm.resolve()
      void ax.promise.then(() => {
        send({ type: 'response.created', response: { id } })
        send({ type: 'response.completed', response: { id } })
      })
    },
    { warmup: true },
  )
  const run = await new StreamOperator(tabs, fallback(mock.ws)).run('measure', options)
  assert.equal(run.summary, 'ok')
  assert.equal(mock.connections, 1)
  assert.deepEqual(
    mock.requests.map(r => r.previous_response_id),
    [undefined, 'r1', 'r2'],
  )
  assert.ok(mock.requests.every(r => r.type === 'response.create' && r.store === false))
  assert.deepEqual(mock.requests[0]?.input, [{ role: 'developer', content: systemInstruction }])
  assert.match(JSON.stringify(mock.requests[1]), /Task: measure.*e1 textbox/)
  assert.match(JSON.stringify(mock.requests[2]), /check_layout.*\(no change\)/)
  assert.doesNotMatch(JSON.stringify(mock.requests.slice(1)), /text-only DSL generator/)
})

for (const trigger of ['steer', 'epoch', 'unsupported', 'timeout'] as const) {
  test(`Responses WS: ${trigger} cuts the FIFO, rejects retired output and keeps only committed AX`, {
    timeout: 5000,
  }, async t => {
    const tabs = engineTabs('A')
    const { tab, watcher } = defined(tabs.get('A'))
    const send = tab.session.send.bind(tab.session)
    let updated = false
    Object.assign(tab.session, {
      async send(method: string) {
        if (method !== 'Accessibility.getFullAXTree' || !updated) return send(method as 'Page.enable')
        const { nodes } = await send(method)
        return { nodes: nodes.map(n => (n.nodeId === 's' ? { ...n, value: { type: 'string', value: 'edited' } } : n)) }
      },
    })
    const mock = await responsesFixture(t, (request, send, id) => {
      if (id === 'r1') return 't1 check_layout\n'
      if (id === 'r2') {
        send({ type: 'response.created', response: { id } })
        send({ type: 'response.output_text.delta', delta: 't1 wait first\nt1 wait queued\n' })
        return
      }
      if (request.type === 'response.steer') {
        if (trigger === 'timeout') return
        if (trigger === 'unsupported') {
          send({ type: 'response.steer.failed', error: { code: 'steering_not_supported' } })
          return
        }
        send({ type: 'response.steer.accepted' })
        send({ type: 'response.output_text.delta', delta: 't1 wait stale\n' })
        send({ type: 'response.incomplete', response: { id: 'r2', incomplete_details: { reason: 'steered' } } })
        send({ type: 'response.created', response: { id } })
        send({ type: 'response.output_text.delta', response_id: 'r2', delta: 't1 wait late\n' })
        send({ type: 'response.output_text.delta', delta: 'done safe' })
        send({ type: 'response.completed', response: { id } })
        return
      }
      return 'done recovered'
    })
    const op = new StreamOperator(tabs, fallback(mock.ws))
    const calls: string[] = []
    Object.assign(tab.page, {
      evaluate: async () => {
        updated = true
      },
      async waitForSelector(selector: string, { signal }: { signal: AbortSignal }) {
        calls.push(selector)
        if (selector === 'first') {
          if (trigger === 'epoch') watcher.checkpoint()
          else op.steer('redirect')
          await delay(10000, undefined, { signal })
        }
      },
    })
    const run = await op.run('initial', options)
    assert.deepEqual(calls, ['first'])
    assert.equal(run.results[2]?.code, 'DROPPED')
    const steer = defined(mock.requests[2])
    assert.deepEqual(Object.keys(steer).sort(), ['input', 'previous_response_id', 'type'])
    assert.equal(steer.previous_response_id, 'r2')
    assert.equal(steer.type, 'response.steer')
    assert.match(JSON.stringify(steer), /~ e1 textbox.*edited/)
    if (trigger === 'unsupported' || trigger === 'timeout') {
      assert.equal(mock.connections, 2)
      assert.equal(mock.requests[3]?.previous_response_id, undefined)
      assert.match(JSON.stringify(mock.requests[3]), /\[STEER\] redirect.*TAB t1.*e2 checkbox/)
      assert.equal(run.summary, 'recovered')
    } else {
      assert.equal(mock.connections, 1)
      assert.equal(run.summary, 'safe')
      assert.match(JSON.stringify(steer), trigger === 'epoch' ? /Unexpected epoch change/ : /\[STEER\] redirect/)
    }
  })
}

function sseDone() {
  return new Response(
    'data: {"type":"response.output_text.delta","delta":"done recovered"}\n\n' +
      'data: {"type":"response.completed","response":{"id":"http","usage":{"input_tokens":7}}}\n\n',
  )
}

test('Responses WS: a stalled upgrade falls back to SSE at 5s, including preconnect', { timeout: 3000 }, async t => {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const upgrade = once(server, 'upgrade')
  const live = fallback(new ResponsesWsSession({ apiKey: 'fixture', url: `ws://127.0.0.1:${address.port}` }))
  const http = t.mock.method(globalThis, 'fetch', async () => sseDone())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = new StreamOperator(engineTabs('A'), live).run('verify', options)
  const [, socket] = await upgrade
  t.after(() => {
    socket.destroy()
  })
  t.mock.timers.tick(4999)
  await setImmediate()
  assert.equal(http.mock.callCount(), 0)
  t.mock.timers.tick(1)
  assert.equal((await run).summary, 'recovered')
  assert.equal(live.fallbackReason, 'timeout')
  assert.equal(http.mock.callCount(), 1)
})

test('Responses WS: created turns can run past 5s; a silent next turn preserves WS and SSE usage', {
  timeout: 3000,
}, async t => {
  const tabs = engineTabs('A')
  const mock = await responsesFixture(t, (_request, send, id) => {
    if (id === 'r1') {
      send({ type: 'response.created', response: { id } })
      send({ type: 'response.output_text.delta', delta: 't1 check_layout\n' })
      Object.assign(defined(tabs.get('A')).tab.page, {
        async evaluate() {
          t.mock.timers.tick(6000)
          send({ type: 'response.completed', response: { id, usage: { input_tokens: 13 } } })
          return {}
        },
      })
    } else t.mock.timers.tick(5000)
    return undefined
  })
  const live = fallback(mock.ws)
  t.mock.method(globalThis, 'fetch', async () => sseDone())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const run = await new StreamOperator(tabs, live).run('verify', options)
  assert.equal(run.summary, 'recovered')
  assert.equal(mock.requests[1]?.previous_response_id, 'r1')
  assert.equal(live.fallbackReason, 'timeout')
  assert.deepEqual(run.metrics.live, {
    prompts: 3,
    started: 2,
    firstTokens: 2,
    deltas: 2,
    interruptions: 0,
    cost: 0,
    tokens: [{ input_tokens: 13 }, { input_tokens: 7 }],
  })
  assert.deepEqual(live.stats, run.metrics.live)
  assert.deepEqual(mock.ws.stats.tokens, [{ input_tokens: 13 }])
})

for (const code of ['previous_response_not_found', 'websocket_connection_limit_reached', 'upgrade']) {
  test(`Responses WS: ${code} resumes SSE on full AX without replay`, { timeout: 5000 }, async t => {
    const tabs = engineTabs('A')
    const acted = Promise.withResolvers<void>()
    let calls = 0
    Object.assign(defined(tabs.get('A')).tab.page, {
      evaluate: async () => {
        calls++
        acted.resolve()
      },
    })
    const mock = await responsesFixture(t, (_request, send, id) => {
      if (id === 'r1' && code === 'previous_response_not_found') return 't1 eval 1;'
      if (id === 'r1') {
        send({ type: 'response.created', response: { id } })
        send({ type: 'response.output_text.delta', delta: 't1 eval 1;\n' })
      }
      void acted.promise.then(() => send({ type: 'error', error: { code } }))
    })
    const bodies: { previous_response_id?: string }[] = []
    t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)))
      const delta = bodies.length === 1 && code !== 'upgrade' ? 't1 eval 1;' : 'done verified'
      return new Response(
        `data: ${JSON.stringify({ type: 'response.output_text.delta', delta })}\n\ndata: {"type":"response.completed","response":{"id":"http"}}\n\n`,
      )
    })
    const ws =
      code === 'upgrade'
        ? new ResponsesWsSession({ apiKey: 'fixture', url: (await serve(t, '')).replace('http:', 'ws:') })
        : mock.ws
    const run = await new StreamOperator(tabs, fallback(ws)).run('verify', options)
    assert.equal(run.summary, 'verified')
    assert.equal(bodies[0]?.previous_response_id, undefined)
    assert.match(JSON.stringify(bodies[0]), /Task: verify.*TAB t1.*e1 textbox/)
    assert.equal(calls, code === 'upgrade' ? 0 : 1)
    if (code !== 'upgrade') assert.ok(run.results.some(r => r.code === 'LOOP_BLOCKED'))
  })
}

test('Responses transport: official aliases opt into WS; SSE override and custom URLs skip it', () => {
  for (const name of ['auto', 'openai', 'openai-responses', 'terra'] as const) {
    const env = { OPENAI_API_KEY: 'fixture', PATH: '' }
    assert.ok(liveProvider(name, undefined, undefined, env).prepare)
    assert.equal(liveProvider(name, undefined, undefined, { ...env, SKYDIVE_TRANSPORT: 'sse' }).prepare, undefined)
    assert.equal(
      liveProvider(name, undefined, undefined, {
        ...env,
        SKYDIVE_TRANSPORT: 'ws',
        OPENAI_BASE_URL: 'https://example.org',
      }).prepare,
      undefined,
    )
  }
})

test('Responses pool: hand off once, refill, expire and stop without closing active sockets', {
  timeout: 5000,
}, async t => {
  const mock = await responsesFixture(t, () => 'done verified')
  const sessions: ResponsesWsSession[] = []
  const pool = new ResponsesWsPool(config => {
    const session = new ResponsesWsSession({ ...config, url: mock.url })
    sessions.push(session)
    return session
  })
  t.after(() => pool.stop())
  const env = { OPENAI_API_KEY: 'fixture' }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  pool.start({})
  pool.start({ ...env, SKYDIVE_TRANSPORT: 'sse' })
  pool.start({ ...env, OPENAI_BASE_URL: 'https://example.org' })
  assert.equal(sessions.length, 0)
  pool.start(env)
  pool.start(env)
  await defined(sessions[0]).connect()
  assert.equal(mock.connections, 1)
  const live = liveProvider('openai', undefined, undefined, env, pool)
  t.after(() => live.close())
  await defined(sessions[1]).connect()
  assert.equal(mock.connections, 2)
  assert.equal(mock.requests.length, 0)
  const [, idle] = mock.server.clients
  const closed = once(defined(idle), 'close')
  t.mock.timers.tick(50_000)
  await closed
  assert.equal(mock.server.clients.size, 1)
  const run = await new StreamOperator(engineTabs('A'), live).run('verify', options)
  assert.equal(run.summary, 'verified')
  assert.equal(sessions[0]?.stats.prompts, 1)
  pool.start(env)
  await defined(sessions[2]).connect()
  const broken = defined([...mock.server.clients].at(-1))
  const discarded = once(broken, 'close')
  broken.send(JSON.stringify({ type: 'error', error: { code: 'connection' } }))
  await discarded
  pool.start(env)
  await defined(sessions[3]).connect()
  const last = once(defined([...mock.server.clients].at(-1)), 'close')
  await pool.stop()
  await last
  assert.equal(mock.server.clients.size, 0)
})

test('Responses WS: tier rejection retries the same chained input once and disables the tier for SSE too', async t => {
  const mock = await responsesFixture(
    t,
    (_req, send, id) => {
      if (id === 'r1') return 't1 check_layout'
      if (id === 'r2') {
        send({ type: 'error', error: { type: 'invalid_request_error', param: 'service_tier' } })
        return
      }
      return 'done ok'
    },
    { serviceTier: 'priority' },
  )
  const result = await new StreamOperator(engineTabs('A'), mock.ws).run('verify', options)
  assert.equal(result.summary, 'ok')
  assert.equal(result.metrics.commandsExecuted, 1)
  assert.equal(mock.connections, 1)
  assert.deepEqual(
    mock.requests.map(r => r.service_tier),
    ['priority', 'priority', undefined],
  )
  assert.deepEqual(mock.requests[1], { ...mock.requests[2], service_tier: 'priority' })
  let body: object | undefined
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    body = JSON.parse(String(init.body))
    return sseDone()
  })
  await new StreamOperator(engineTabs('A'), new OpenAIResponsesLiveSession({ apiKey: 'fixture' })).run(
    'verify',
    options,
  )
  assert.ok(body && !Object.hasOwn(body, 'service_tier'))
})
