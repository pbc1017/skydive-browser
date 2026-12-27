import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import sharp from 'sharp'
import { mockLive } from '../../bench/mock-live.ts'
import { ScriptedLiveSession, OpenCodeServeLiveSession as ServeSession } from '../../src/engine/live-session.ts'
import { OpenCodeServer } from '../../src/engine/opencode-server.ts'
import { GeminiStreamProvider, OpenAICompatibleStreamProvider } from '../../src/engine/providers.ts'
import { StreamOperator } from '../../src/engine/stream-operator.ts'
import { defined } from '../defined.ts'
import { engineTabs, options } from './tab-fixture.ts'

test('OpenCode SSE: isolate sessions, deduplicate event IDs and consume a crop only once', async () => {
  let writer!: ReadableStreamDefaultController<Uint8Array>
  const wire = new ReadableStream<Uint8Array>({
    start(c) {
      writer = c
    },
  })
  const prompts: object[] = []
  let subscriptions = 0
  const send = (type: string, data: object, id = crypto.randomUUID() as string) => {
    const event = { id, type, data: { sessionID: 'ses_local', ordinal: 0, assistantMessageID: 'msg_local', ...data } }
    for (const byte of Buffer.from(`data: ${JSON.stringify(event)}\r\n\r\n`)) writer.enqueue(Uint8Array.of(byte))
  }
  class FixtureServer extends OpenCodeServer {
    override async connect() {
      return async (path: string, body?: object) => {
        if (path === '/session') return Response.json({ data: { id: 'ses_local' } })
        if (path === '/event') {
          subscriptions++
          return new Response(wire)
        }
        if (path === '/session/ses_local/interrupt') {
          send('session.text.delta', { delta: 'ignored' })
          send('session.execution.interrupted', {})
          return Response.json({ interrupted: true })
        }
        assert.equal(path, '/session/ses_local/prompt')
        prompts.push(defined(body))
        if (prompts.length === 1) {
          send('session.text.delta', { sessionID: 'other', delta: 'wrong' })
          send('session.text.delta', { delta: '부분' })
        } else {
          send('session.text.delta', { delta: 'done ' }, 'same')
          send('session.text.delta', { delta: 'done ' }, 'same')
          send('session.text.delta', { delta: '완료' })
          send('session.text.ended', { text: 'done 완료' })
          send('session.execution.succeeded', {})
        }
        return Response.json({ data: {} })
      }
    }
  }
  const session = new ServeSession(undefined, new FixtureServer())
  try {
    await session.connect()
    const uri = 'data:image/jpeg;base64,/9j/2Q=='
    await session.pushObservation('AX', uri)
    for await (const part of session.streamResponse()) {
      if (part.finishReason) {
        assert.equal(part.finishReason, 'cancelled')
        continue
      }
      assert.equal(part.text, '부분')
      await session.cancel()
    }
    await session.pushSteer('redirect')
    await session.pushObservation('diff')
    const output = []
    for await (const part of session.streamResponse()) output.push(part)
    assert.deepEqual(output, [
      { seq: 0, text: 'done ' },
      { seq: 1, text: '완료' },
      { seq: 2, text: '', finishReason: 'completed' },
    ])
    assert.equal(subscriptions, 1)
    assert.equal(session.stats.interruptions, 1)
    assert.equal(session.stats.deltas, 3)
    assert.deepEqual(prompts, [
      { text: 'AX', files: [{ uri }] },
      { text: '[STEER] redirect\ndiff', files: undefined },
    ])
  } finally {
    await session.close()
    writer.close()
  }
})

test('Live: scripted chunks and GA output_text.delta start the first action before done', async () => {
  const mock = await mockLive('openai-ga', [['t1 check_', 'layout\n', 'done early'], ['done ok']], 8)
  const scripted = new ScriptedLiveSession([['t1 check_layout\n', { text: 'done early', delayMs: 10 }], ['done ok']])
  try {
    for (const provider of [mock.session, scripted]) {
      const result = await new StreamOperator(engineTabs('A'), provider).run('layout', options)
      assert.equal(result.summary, 'ok')
      assert.equal(result.metrics.turns, 2)
      assert.ok(result.metrics.ttfmMs !== null && result.metrics.ttfmMs < result.metrics.streamEndMs)
    }
    const session = mock.received[0]?.session
    assert.equal(session?.type, 'realtime')
    assert.deepEqual(session.output_modalities, ['text'])
    assert.match(session.instructions ?? '', /DSL/)
  } finally {
    await mock.close()
  }
})

for (const kind of ['openai', 'gemini'] as const) {
  test(`${kind} WebSocket: run at newline, barge in, drop queued and late commands`, { timeout: 5000 }, async () => {
    const mock = await mockLive(kind, [['t1 wa', 'it first\nt1 wait never\n', null], ['t1 wait new\n'], ['done ok']])
    const tabs = engineTabs('A')
    const op = new StreamOperator(tabs, mock.session)
    const seen: string[] = []
    Object.assign(defined(tabs.get('A')).tab.page, {
      async waitForSelector(selector: string, { signal }: { signal: AbortSignal }) {
        seen.push(selector)
        if (selector === 'first') {
          queueMicrotask(() => op.steer('redirect'))
          await delay(10000, undefined, { signal })
        }
      },
    })
    try {
      const result = await op.run('initial', options)
      assert.deepEqual(seen, ['first', 'new'])
      assert.equal(result.summary, 'ok')
      assert.equal(result.results[1]?.code, 'DROPPED')
      assert.ok(defined(result.metrics.ttfmMs) < result.metrics.streamEndMs)
      assert.equal(result.metrics.live?.interruptions, 1)
      assert.equal(mock.times.connections, 1)
      assert.ok(mock.times.resumed > mock.times.cancelled && mock.times.cancelled > 0)
      assert.match(JSON.stringify(mock.received), /\[STEER\] redirect/)
      assert.equal(JSON.stringify(mock.received).match(/TAB t1 v1/g)?.length, 2)
    } finally {
      await mock.close()
    }
  })

  test(`${kind} WebSocket: peek sends exactly one inline JPEG on the next turn`, { timeout: 5000 }, async () => {
    const mock = await mockLive(kind, [['t1 peek\n'], ['t1 check_layout\n'], ['done verified']])
    const tabs = engineTabs('A')
    const { tab } = defined(tabs.get('A'))
    const data = (
      await sharp({ create: { width: 960, height: 360, channels: 3, background: 'white' } })
        .jpeg()
        .toBuffer()
    ).toString('base64')
    const original = tab.session.send.bind(tab.session)
    Object.assign(tab.page, { evaluate: async () => 2 })
    Object.assign(tab.session, {
      send(method: string, params: { clip: { scale: number }; format: string; quality: number }) {
        if (method === 'Page.getLayoutMetrics')
          return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 2048, clientHeight: 768 } }
        if (method === 'Page.captureScreenshot') {
          assert.equal(params.clip.scale, 960 / 2048 / 2)
          assert.equal(params.format, 'jpeg')
          assert.equal(params.quality, 65)
          return { data }
        }
        return original(method as 'Page.enable')
      },
    })
    try {
      const result = await new StreamOperator(tabs, mock.session).run('inspect', options)
      assert.equal(result.summary, 'verified')
      assert.doesNotMatch(JSON.stringify(result), /data:image|\/9j\//)
      const payloads = mock.received.filter(m => JSON.stringify(m).includes('/9j/'))
      assert.equal(payloads.length, 1)
      assert.match(JSON.stringify(payloads), /clip=0,0,2048,768.*multiplying both axes by 2\.13333/)
      if (kind === 'openai') {
        assert.deepEqual(mock.received[0]?.session?.modalities, ['text'])
        const part = payloads[0]?.item?.content[1] as { type: string; image_url: string }
        assert.equal(part?.type, 'input_image')
        assert.match(defined(part?.image_url), /^data:image\/jpeg;base64,\/9j\//)
      } else {
        const contents = mock.received.filter(m => m.clientContent)
        assert.equal(contents[1], payloads[0])
        const part = contents[1]?.clientContent?.turns[0]?.parts.at(-1)?.inlineData as {
          mimeType: string
          data: string
        }
        assert.equal(part?.mimeType, 'image/jpeg')
        assert.match(defined(part?.data), /^\/9j\//)
      }
    } finally {
      await mock.close()
    }
  })
}

test('OpenAI-compatible and Gemini decode fragmented UTF-8 SSE and omit non-text events', async t => {
  const env = { ...process.env }
  t.after(() => {
    process.env = env
  })
  process.env.OPENAI_COMPATIBLE_API_KEY = process.env.GEMINI_API_KEY = 'fake'
  process.env.OPENAI_COMPATIBLE_BASE_URL = 'https://local.invalid/v1'
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const openai = url.endsWith('/v1/chat/completions')
    if (openai) assert.equal(JSON.parse(String(init.body)).stream, true)
    else assert.match(url, /streamGenerateContent\?alt=sse$/)
    const event = openai
      ? { choices: [{ delta: { content: '완료' }, finish_reason: 'length' }] }
      : {
          candidates: [
            { content: { parts: [{ thought: true, text: 'omit' }, { text: '완료' }] }, finishReason: 'MAX_TOKENS' },
          ],
        }
    const frame = `id: same\r\ndata: ${JSON.stringify(event)}\r\n\r\n`
    const data = Buffer.from(`: ping\r\n\r\n${frame}${frame}data: [DONE]\n\n`)
    return new Response(
      new ReadableStream({
        start(c) {
          for (const byte of data) c.enqueue(Uint8Array.of(byte))
          c.close()
        },
      }),
    )
  })
  for (const provider of [new GeminiStreamProvider(), new OpenAICompatibleStreamProvider()]) {
    const chunks = []
    for await (const chunk of provider.stream('test')) chunks.push(chunk)
    assert.deepEqual(chunks, [
      { seq: 0, text: '완료' },
      { seq: 1, text: '', finishReason: 'length' },
    ])
  }
})
