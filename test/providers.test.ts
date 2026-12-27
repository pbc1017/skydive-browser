import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  AutoSession,
  DEFAULT_OPENCODE_MODEL,
  DEFAULT_REALTIME_MODEL,
  GeminiLiveSession,
  LiveError,
  type LiveSession,
  liveProvider,
  OpenAIRealtimeLiveSession,
  OpenAIResponsesLiveSession,
  OpenCodeServeLiveSession,
  ScriptedLiveSession,
} from '../src/engine/providers.ts'
import { StreamOperator } from '../src/engine/stream-operator.ts'
import { defined } from './defined.ts'

const options = { agentId: 'test', assertOwner() {} }
const sse = (event: object) => `data: ${JSON.stringify(event)}\r\n\r\n`
const delta = (text: string) => sse({ type: 'response.output_text.delta', delta: text, sequence_number: 1 })
const usage = { input_tokens: 23, output_tokens: 5 }
interface ResponsesRequest {
  model: string
  previous_response_id?: string
  input: { content: { text?: string }[] }[]
}
const complete = (id: string) => sse({ type: 'response.completed', response: { id, usage, status: 'completed' } })
async function collect(session: LiveSession, signal?: AbortSignal) {
  const chunks = []
  for await (const chunk of session.streamResponse(signal)) chunks.push(chunk)
  return chunks
}

test('Responses: fragmented UTF-8 SSE, inline vision, completed turn IDs, usage and model precedence', async t => {
  const requests: ResponsesRequest[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://fixture.invalid/v1/responses')
    assert.equal(init.method, 'POST')
    requests.push(JSON.parse(String(init.body)))
    const wire = `: keep-alive\r\n\r\n${delta('done 완료')}${complete(`r${requests.length}`)}`
    return new Response(
      new ReadableStream({
        start(c) {
          for (const byte of Buffer.from(wire)) c.enqueue(Uint8Array.of(byte))
          c.close()
        },
      }),
    )
  })
  const image = 'data:image/jpeg;base64,YWJj'
  const session = new OpenAIResponsesLiveSession({ apiKey: 'fixture', baseUrl: 'https://fixture.invalid/' })
  await session.connect()
  await session.pushObservation('inspect', image)
  assert.deepEqual(
    (await collect(session)).map(c => c.text),
    ['done 완료', ''],
  )
  await session.pushSteer('finish')
  assert.equal((await collect(session)).at(-1)?.finishReason, 'completed')
  assert.deepEqual(requests[0], {
    model: 'gpt-6.1-terra',
    max_output_tokens: 1024,
    reasoning: { effort: 'none' },
    stream: true,
    prompt_cache_key: 'skydive-browser-dsl-v1',
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'inspect' },
          { type: 'input_image', image_url: image },
        ],
      },
    ],
  })
  assert.equal(requests[1]?.previous_response_id, 'r1')
  assert.equal(requests[1]?.input[0]?.content[0]?.text, '[STEER] finish')
  assert.deepEqual(session.stats.tokens, [usage, usage])
  await session.close()
  for (const provider of ['openai', 'terra', 'openai-responses'] as const) {
    const override = provider === 'terra' ? 'explicit' : undefined
    const live = liveProvider(provider, override, undefined, {
      OPENAI_API_KEY: 'fixture',
      OPENAI_BASE_URL: 'https://fixture.invalid/v1/',
      OPENAI_RESPONSES_MODEL: 'custom',
    })
    assert.ok(live instanceof OpenAIResponsesLiveSession)
    await live.pushObservation('test')
    await collect(live)
    assert.equal(requests.at(-1)?.model, override ?? 'custom')
    await live.close()
  }
})

test('Responses SSE: cap output and exclude truncated IDs from subsequent turns', async t => {
  const requests: { max_output_tokens: number; previous_response_id?: string }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    return new Response(
      delta('done partial') +
        sse({
          type: 'response.incomplete',
          response: { id: 'cut', usage, incomplete_details: { reason: 'max_output_tokens' } },
        }),
    )
  })
  for (const value of ['0', '512', '-1', 'abc', '1.5']) {
    const live = liveProvider('openai', undefined, undefined, {
      OPENAI_API_KEY: 'fixture',
      SKYDIVE_TRANSPORT: 'sse',
      SKYDIVE_MAX_OUTPUT_TOKENS: value,
    })
    for (let i = 0; i < 2; i++) {
      await live.pushObservation('inspect')
      assert.equal((await collect(live)).at(-1)?.finishReason, 'length')
      assert.equal(requests.at(-1)?.max_output_tokens, value === '512' ? 512 : 1024)
      assert.equal(requests.at(-1)?.previous_response_id, undefined)
    }
    assert.deepEqual(live.stats?.tokens, [usage, usage])
    await live.close()
  }
})

test('Responses SSE: default priority, overrides and a single untiered retry across sessions', async t => {
  const requests: { service_tier?: string; input: unknown }[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)))
    if (requests.length === 6) return new Response('unsupported', { status: 400 })
    return new Response(delta('done ok') + complete('r1'))
  })
  for (const tier of [undefined, 'none', 'default', 'auto', 'flex', 'priority', 'priority']) {
    const live = liveProvider('openai', undefined, undefined, {
      OPENAI_API_KEY: 'fixture',
      SKYDIVE_TRANSPORT: 'sse',
      SKYDIVE_SERVICE_TIER: tier,
    })
    await live.pushObservation('verify')
    assert.equal((await collect(live))[0]?.text, 'done ok')
    await live.close()
  }
  assert.deepEqual(
    requests.map(r => r.service_tier),
    ['priority', undefined, 'default', 'auto', 'flex', 'priority', undefined, undefined],
  )
  assert.deepEqual(requests[5]?.input, requests[6]?.input)
})

test('Responses: interrupt aborts fetch, drops pending text and excludes cancelled IDs from the next turn', async t => {
  const requests: ResponsesRequest[] = []
  const signals: AbortSignal[] = []
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const signal = defined(init.signal)
    signals.push(signal)
    requests.push(JSON.parse(String(init.body)))
    if (signals.length !== 2) return new Response(delta('done next') + complete('first'))
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(Buffer.from(sse({ type: 'response.created', response: { id: 'cancelled' } }) + delta('t1 click e')))
          signal.addEventListener('abort', () => c.error(signal.reason))
        },
      }),
    )
  })
  const session = new OpenAIResponsesLiveSession({ apiKey: 'fixture' })
  await session.pushObservation('start')
  await collect(session)
  await session.pushObservation('old')
  const controller = new AbortController()
  const stream = session.streamResponse(controller.signal)
  assert.equal((await stream.next()).value?.text, 't1 click e')
  controller.abort()
  assert.equal((await stream.next()).value?.finishReason, 'cancelled')
  await stream.next()
  assert.ok(signals[1]?.aborted)
  await session.pushSteer('next')
  await collect(session)
  assert.equal(requests[2]?.previous_response_id, 'first')
  assert.equal(requests[2]?.input.length, 1)
  await session.close()
})

test('Responses: timeout cancels the HTTP request and advances to the final provider', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const started = Promise.withResolvers<AbortSignal>()
  t.mock.method(globalThis, 'fetch', async (_url: string, { signal }: { signal: AbortSignal }) => {
    started.resolve(signal)
    return new Promise<Response>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  })
  const auto = new AutoSession({
    responses: new OpenAIResponsesLiveSession({ apiKey: 'fixture' }),
    opencode: new ScriptedLiveSession([['done recovered']]),
  })
  const run = new StreamOperator(new Map(), auto).run('verify', options)
  const signal = await started.promise
  t.mock.timers.tick(90_000)
  assert.equal((await run).summary, 'recovered')
  assert.ok(signal.aborted)
  assert.equal(auto.fallbackReason, 'timeout')
})

test('Responses: failed, truncated and rejected streams report sanitized failure codes', async t => {
  const live = new OpenAIResponsesLiveSession({ apiKey: 'fixture' })
  for (const [response, code] of [
    [new Response('denied', { status: 403 }), 'authentication'],
    [new Response('busy', { status: 429 }), 'quota'],
    [new Response(delta('done unconfirmed')), 'connection'],
    [new Response(sse({ type: 'response.failed', response: { error: { code: 'server_error' } } })), 'response_failed'],
  ] as const) {
    const mock = t.mock.method(globalThis, 'fetch', async () => response)
    await live.reconnect()
    await live.pushObservation('verify')
    await assert.rejects(collect(live), { message: code })
    mock.mock.restore()
  }
  await live.close()
})

test('auto: provider selection and optional executable fallback require no live credentials', async () => {
  assert.equal(DEFAULT_REALTIME_MODEL, 'gpt-realtime-2.1-mini')
  assert.equal(DEFAULT_OPENCODE_MODEL, 'openai/gpt-6.1-terra')
  assert.ok(liveProvider('openai-realtime') instanceof OpenAIRealtimeLiveSession)
  assert.ok(liveProvider('opencode') instanceof OpenCodeServeLiveSession)
  assert.ok(liveProvider('gemini') instanceof GeminiLiveSession)
  const noKey = liveProvider('auto', undefined, undefined, {}) as AutoSession
  assert.equal(noKey.providerUsed, 'opencode')
  assert.equal(noKey.fallbackReason, 'missing_key')
  for (const enabled of [false, true]) {
    const env = { OPENAI_API_KEY: 'fixture', PATH: '', SKYDIVE_BROWSER_OPENCODE_FALLBACK: enabled ? '1' : '0' }
    const auto = liveProvider('auto', undefined, undefined, env) as AutoSession
    assert.equal(auto.providerUsed, 'openai-responses')
    assert.equal(auto.canFallback, enabled)
    if (!enabled) await assert.rejects(auto.reconnect(new LiveError('timeout')), /timeout/)
    await auto.close()
  }
})

test('auto: authentication, quota and connection failures resume on OpenCode within one turn', async t => {
  for (const [status, reason] of [
    [401, 'authentication'],
    [429, 'quota'],
    [503, 'connection'],
  ] as const) {
    const mock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status }))
    const opencode = new ScriptedLiveSession([['done recovered']])
    const auto = new AutoSession({ responses: new OpenAIResponsesLiveSession({ apiKey: 'fixture' }), opencode })
    const result = await new StreamOperator(new Map(), auto).run('verify', { ...options, maxTurns: 1 })
    assert.equal(mock.mock.callCount(), 1)
    mock.mock.restore()
    assert.equal(result.summary, 'recovered')
    assert.equal(auto.providerUsed, 'opencode')
    assert.equal(auto.fallbackReason, reason)
    assert.match(defined(opencode.observations[0]).text, /Task: verify/)
  }
})
