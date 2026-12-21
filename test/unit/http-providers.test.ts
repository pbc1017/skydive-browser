import assert from 'node:assert/strict'
import { type TestContext, test } from 'node:test'
import { systemInstruction } from '../../src/engine/dsl-instructions.ts'
import {
  AnthropicLiveSession,
  AutoSession,
  type LiveSession,
  liveProvider,
  OpenAICompatibleLiveSession,
  OpenAICompatibleStreamProvider,
  ScriptedLiveSession,
} from '../../src/engine/providers.ts'
import { StreamOperator } from '../../src/engine/stream-operator.ts'
import { defined } from '../defined.ts'

const image = 'data:image/jpeg;base64,YWJj'
const options = { agentId: 'test', assertOwner() {} }
const sse = (event: object) => `data: ${JSON.stringify(event)}\r\n\r\n`
const anthropicText = (text: string) => sse({ type: 'content_block_delta', delta: { type: 'text_delta', text } })
const anthropicStop = (stop_reason = 'end_turn') =>
  sse({ type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 8 } }) + sse({ type: 'message_stop' })
const chatText = (content: string) => sse({ choices: [{ delta: { content } }] })
const chatStop = (finish_reason = 'stop') => sse({ choices: [{ delta: {}, finish_reason }] })
const done = 'data: [DONE]\n\n'

interface Request {
  url: string
  method?: string
  headers: Headers
  signal: AbortSignal
  body: {
    model: string
    messages: { role: string; content: unknown }[]
    stream_options?: object
  }
}

function capture(t: TestContext, respond: (n: number) => Response) {
  const requests: Request[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    requests.push({
      url,
      method: init.method,
      headers: new Headers(init.headers),
      signal: defined(init.signal),
      body: JSON.parse(String(init.body)),
    })
    return respond(requests.length)
  })
  return requests
}

function fragmented(wire: string) {
  return new Response(
    new ReadableStream({
      start(c) {
        for (const byte of Buffer.from(`: ping\r\n\r\n${wire}`)) c.enqueue(Uint8Array.of(byte))
        c.close()
      },
    }),
  )
}

async function turn(session: LiveSession, text: string, jpeg?: string) {
  await session.pushObservation(text, jpeg)
  const chunks = []
  for await (const chunk of session.streamResponse()) chunks.push(chunk)
  return chunks
}

test('Anthropic: byte-fragmented Messages SSE, prompt caching, vision, cumulative usage and history', async t => {
  const usage = { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 40 }
  const requests = capture(t, () =>
    fragmented(
      `event: message_start\r\n${sse({ type: 'message_start', message: { usage } })}` +
        sse({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'ignore' } }) +
        anthropicText('done ') +
        anthropicText('완료 🪂') +
        anthropicStop(),
    ),
  )
  const live = liveProvider('claude', undefined, undefined, { ANTHROPIC_API_KEY: 'fixture' })
  assert.ok(live instanceof AnthropicLiveSession)
  await live.connect()
  assert.deepEqual(await turn(live, 'inspect', image), [
    { seq: 0, text: 'done ' },
    { seq: 1, text: '완료 🪂' },
    { seq: 2, text: '', finishReason: 'completed' },
  ])
  const first = defined(requests[0])
  assert.equal(first.method, 'POST')
  assert.equal(first.url, 'https://api.anthropic.com/v1/messages')
  assert.equal(first.headers.get('x-api-key'), 'fixture')
  assert.equal(first.headers.get('anthropic-version'), '2023-06-01')
  assert.deepEqual(first.body, {
    model: 'claude-haiku-4-5',
    max_tokens: 2048,
    stream: true,
    system: [{ type: 'text', text: systemInstruction, cache_control: { type: 'ephemeral' } }],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect' },
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'YWJj' } },
        ],
      },
    ],
  })
  assert.deepEqual(live.stats.tokens, [{ ...usage, output_tokens: 8 }])
  await live.pushSteer('verify')
  await turn(live, 'updated')
  assert.deepEqual(requests[1]?.body.messages, [
    ...first.body.messages,
    { role: 'assistant', content: 'done 완료 🪂' },
    { role: 'user', content: '[STEER] verify\nupdated' },
  ])
  await live.close()
})

test('OpenAI-compatible: fragmented content, JPEG, usage after finish_reason, [DONE] and history', async t => {
  const usage = { prompt_tokens: 24, completion_tokens: 7, total_tokens: 31 }
  const requests = capture(t, () =>
    fragmented(
      chatText('done ') + chatText('완료 🪂') + chatStop() + sse({ choices: [], usage }) + done + chatText('ignore'),
    ),
  )
  const live = liveProvider('openai-compatible', undefined, undefined, {
    OPENAI_COMPATIBLE_BASE_URL: 'https://fixture.invalid/v1',
    OPENAI_COMPATIBLE_API_KEY: 'fixture',
  })
  assert.ok(live instanceof OpenAICompatibleLiveSession)
  await live.connect()
  assert.deepEqual(await turn(live, 'inspect', image), [
    { seq: 0, text: 'done ' },
    { seq: 1, text: '완료 🪂' },
    { seq: 2, text: '', finishReason: 'completed' },
  ])
  const first = defined(requests[0])
  assert.equal(first.url, 'https://fixture.invalid/v1/chat/completions')
  assert.equal(first.method, 'POST')
  assert.equal(first.headers.get('authorization'), 'Bearer fixture')
  assert.deepEqual(first.body, {
    model: 'gpt-4o-mini',
    stream: true,
    stream_options: { include_usage: true },
    messages: [
      { role: 'system', content: systemInstruction },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'inspect' },
          { type: 'image_url', image_url: { url: image } },
        ],
      },
    ],
  })
  assert.deepEqual(live.stats.tokens, [usage])
  await turn(live, 'updated')
  assert.deepEqual(requests[1]?.body.messages, [
    ...first.body.messages,
    { role: 'assistant', content: 'done 완료 🪂' },
    { role: 'user', content: 'updated' },
  ])
  await live.close()
})

test('OpenAI-compatible: both streaming APIs reject incomplete configuration before fetch', async t => {
  const requests = capture(t, () => new Response(done))
  const official = { OPENAI_API_KEY: 'official', OPENAI_BASE_URL: 'http://localhost:9999' }
  for (const env of [
    official,
    { ...official, OPENAI_COMPATIBLE_API_KEY: 'compatible' },
    { ...official, OPENAI_COMPATIBLE_BASE_URL: 'https://fixture.invalid' },
    { OPENAI_COMPATIBLE_BASE_URL: 'file://localhost/v1' },
  ]) {
    const live = liveProvider('openai-compatible', undefined, undefined, env)
    await assert.rejects(live.connect(), { message: 'authentication' })
    await assert.rejects(new OpenAICompatibleStreamProvider(env).stream('inspect').next(), {
      message: 'authentication',
    })
  }
  assert.equal(requests.length, 0)
})

test('OpenAI-compatible: loopback omits authorization; remote URLs and Anthropic require keys', async t => {
  const requests = capture(t, () => new Response(chatText('done ok') + chatStop()))
  for (const host of ['127.0.0.1:11434', 'localhost:8000', '[::1]:8000']) {
    const live = liveProvider('chat-completions', undefined, undefined, {
      OPENAI_API_KEY: 'official',
      OPENAI_COMPATIBLE_BASE_URL: `http://${host}/v1/`,
    })
    await live.connect()
    assert.equal((await turn(live, 'inspect')).at(-1)?.finishReason, 'completed')
    assert.equal(requests.at(-1)?.headers.has('authorization'), false)
    assert.equal(requests.at(-1)?.url, `http://${host}/v1/chat/completions`)
    await live.close()
  }
  for (const host of ['localhost.invalid', '127.0.0.1.example.org', 'localhost@fixture.invalid', '192.0.2.1']) {
    const live = new OpenAICompatibleLiveSession({ baseUrl: `https://${host}/v1` })
    await assert.rejects(live.connect(), { message: 'authentication' })
    await assert.rejects(turn(live, 'inspect'), { message: 'authentication' })
  }
  await assert.rejects(new AnthropicLiveSession().connect(), { message: 'authentication' })
  assert.equal(requests.length, 3)
})

test('OpenAI-compatible: retry a strict 400 once without stream_options and remember it across turns', async t => {
  const requests = capture(t, n =>
    n === 1
      ? Response.json({ error: { message: 'Unsupported parameter: stream_options' } }, { status: 400 })
      : new Response(chatText('done ok') + chatStop() + done),
  )
  const live = new OpenAICompatibleLiveSession({ baseUrl: 'http://localhost/v1' })
  await turn(live, 'inspect')
  await turn(live, 'verify')
  assert.equal(requests.length, 3)
  const { stream_options, ...body } = defined(requests[0]).body
  assert.deepEqual(stream_options, { include_usage: true })
  assert.deepEqual(requests[1]?.body, body)
  assert.equal(requests[2]?.body.stream_options, undefined)
  assert.equal(requests[2]?.body.messages.length, 4)
  assert.deepEqual(live.stats.tokens, [])
  await live.close()
})

test('OpenAI-compatible: no recursive retry, no retry on unrelated errors, no error body disclosure', async t => {
  for (const [status, message, count, code] of [
    [400, 'bad model', 1, 'response_failed'],
    [400, 'stream_options', 2, 'response_failed'],
    [401, 'stream_options', 1, 'authentication'],
    [429, 'stream_options', 1, 'quota'],
  ] as const) {
    const mock = t.mock.method(globalThis, 'fetch', async () => new Response(`private-fixture ${message}`, { status }))
    const live = new OpenAICompatibleLiveSession({ baseUrl: 'http://localhost/v1' })
    await assert.rejects(new StreamOperator(new Map(), live).run('inspect', options), { message: code })
    assert.equal(mock.mock.callCount(), count)
    await live.close()
    mock.mock.restore()
  }
})

for (const name of ['anthropic', 'openai-compatible'] as const) {
  const claude = name === 'anthropic'
  const text = claude ? anthropicText : chatText
  const stop = claude ? anthropicStop : chatStop
  const env = {
    OPENAI_API_KEY: 'fallback',
    OPENAI_BASE_URL: 'https://other.invalid/v1',
    OPENAI_COMPATIBLE_API_KEY: 'chat',
    OPENAI_COMPATIBLE_MODEL: 'configured',
    OPENAI_COMPATIBLE_BASE_URL: 'https://fixture.invalid/api/v1/',
    ANTHROPIC_API_KEY: 'fixture',
    ANTHROPIC_BASE_URL: 'https://fixture.invalid/',
    ANTHROPIC_MODEL: 'configured',
  }
  const session = (model?: string) => liveProvider(name, model, undefined, env)

  test(`${name}: custom URL, key and per-task model precedence`, async t => {
    const requests = capture(t, () => new Response(text('done ok') + stop()))
    for (const model of [undefined, 'override']) {
      const live = session(model)
      await turn(live, 'inspect')
      const request = defined(requests.at(-1))
      assert.equal(request.url, `https://fixture.invalid/${claude ? 'v1/messages' : 'api/v1/chat/completions'}`)
      assert.equal(request.body.model, model ?? 'configured')
      if (!claude) assert.equal(request.headers.get('authorization'), 'Bearer chat')
      await live.close()
    }
  })

  test(`${name}: abort and cancel stop fetch and discard only the interrupted pair`, async t => {
    const requests = capture(t, n => {
      if (n === 1 || n === 4) return new Response(text('done ok') + stop())
      return new Response(new ReadableStream({ start: c => c.enqueue(Buffer.from(text('t1 click e'))) }))
    })
    const live = session()
    await turn(live, 'start')
    for (const abort of [true, false]) {
      await live.pushObservation('stale')
      const controller = new AbortController()
      const stream = live.streamResponse(controller.signal)[Symbol.asyncIterator]()
      assert.equal((await stream.next()).value?.text, 't1 click e')
      if (abort) controller.abort()
      else await live.cancel()
      assert.equal((await stream.next()).value?.finishReason, 'cancelled')
      assert.ok((await stream.next()).done)
      assert.ok(requests.at(-1)?.signal.aborted)
    }
    await turn(live, 'fresh')
    assert.deepEqual(requests[3]?.body.messages, [
      ...defined(requests[0]).body.messages,
      { role: 'assistant', content: 'done ok' },
      { role: 'user', content: 'fresh' },
    ])
    assert.equal(live.stats?.interruptions, 2)
    await live.close()
  })

  test(`${name}: length drops the partial assistant and restores task context for the next turn`, async t => {
    const requests = capture(
      t,
      n =>
        new Response(n === 1 ? text('done part') + stop(claude ? 'max_tokens' : 'length') : text('done ok') + stop()),
    )
    const result = await new StreamOperator(new Map(), session()).run('verify', options)
    assert.equal(result.summary, 'ok')
    const messages = defined(requests[1]).body.messages
    assert.deepEqual(
      messages.map(m => m.role),
      claude ? ['user'] : ['system', 'user'],
    )
    assert.match(String(messages.at(-1)?.content), /^Task: verify\nResponse ended: length/)
  })

  test(`${name}: empty output and interrupted invalid DSL leave the task available for replanning`, async t => {
    const requests = capture(t, n => {
      if (n === 1) return new Response(stop())
      if (n === 2) return new Response(new ReadableStream({ start: c => c.enqueue(Buffer.from(text('invalid\n'))) }))
      return new Response(text('done ok') + stop())
    })
    const result = await new StreamOperator(new Map(), session()).run('verify', options)
    assert.equal(result.summary, 'ok')
    assert.ok(requests[1]?.signal.aborted)
    for (const { body } of requests.slice(1)) {
      assert.match(String(body.messages.at(-1)?.content), /^Task: verify/)
      assert.ok(!body.messages.some(message => message.role === 'assistant'))
    }
  })

  test(`${name}: truncated SSE never commits unconfirmed DSL; auto recovers with a full prompt`, async t => {
    capture(t, () => new Response(text('done unconfirmed')))
    const backup = new ScriptedLiveSession([['done recovered']])
    const auto = new AutoSession({ primary: { name, session: session() }, opencode: backup })
    const result = await new StreamOperator(new Map(), auto).run('verify', { ...options, maxTurns: 1 })
    assert.equal(result.summary, 'recovered')
    assert.equal(auto.fallbackReason, 'connection')
    assert.equal(auto.providerUsed, 'opencode')
    assert.equal(backup.observations[0]?.text.startsWith(`${systemInstruction}\nTask: verify`), true)
  })

  test(`${name}: streaming quota errors are sanitized and permit fallback`, async t => {
    const error = { type: 'rate_limit_error', message: 'private-fixture' }
    capture(t, () => new Response(sse({ type: 'error', error })))
    const auto = new AutoSession({
      primary: { name, session: session() },
      opencode: new ScriptedLiveSession([['done ok']]),
    })
    const result = await new StreamOperator(new Map(), auto).run('verify', options)
    assert.equal(result.summary, 'ok')
    assert.equal(auto.fallbackReason, 'quota')
    assert.doesNotMatch(JSON.stringify(result), /private-fixture/)
  })
}

test('auto: Responses, Claude, Gemini, compatible base URL, then local OpenCode', async () => {
  const env: NodeJS.ProcessEnv = {
    OPENAI_API_KEY: 'fixture',
    ANTHROPIC_API_KEY: 'fixture',
    GEMINI_API_KEY: 'fixture',
    OPENAI_COMPATIBLE_API_KEY: 'fixture',
    OPENAI_COMPATIBLE_BASE_URL: 'https://fixture.invalid/v1',
    SKYDIVE_BROWSER_OPENCODE_FALLBACK: '1',
  }
  for (const [expected, key] of [
    ['openai-responses', 'OPENAI_API_KEY'],
    ['anthropic', 'ANTHROPIC_API_KEY'],
    ['gemini', 'GEMINI_API_KEY'],
    ['openai-compatible', 'OPENAI_COMPATIBLE_BASE_URL'],
    ['opencode', 'SKYDIVE_BROWSER_OPENCODE_FALLBACK'],
  ] as const) {
    const auto = liveProvider('auto', undefined, undefined, env)
    assert.ok(auto instanceof AutoSession)
    assert.equal(auto.providerUsed, expected)
    assert.equal(auto.canFallback, expected !== 'opencode')
    await auto.close()
    delete env[key]
  }
  const chat = liveProvider('auto', undefined, undefined, { OPENAI_COMPATIBLE_BASE_URL: 'http://localhost:8000/v1' })
  assert.ok(chat instanceof AutoSession)
  assert.equal(chat.providerUsed, 'openai-compatible')
  assert.equal(chat.canFallback, false)
  await chat.close()
})
