import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { loadLocalEnv } from '../../src/config/env.ts'
import { OpenCodeServeLiveSession, ScriptedLiveSession } from '../../src/engine/live-session.ts'
import { OpenCodeServer } from '../../src/engine/opencode-server.ts'
import { AutoSession, liveProvider } from '../../src/engine/providers.ts'
import { defined } from '../defined.ts'
import { dynamicFixture, isolatedEnv } from './daemon-fixture.ts'

test('loadLocalEnv restricts keys, honors caller values and warns without secrets', t => {
  const file = join(isolatedEnv(t), 'env')
  const warnings = t.mock.method(console, 'warn', () => {})
  loadLocalEnv()
  assert.equal(warnings.mock.callCount(), 0)
  process.env.GEMINI_API_KEY = 'caller'
  writeFileSync(
    file,
    'OPENAI_API_KEY="private-fixture"\nGEMINI_API_KEY=other\nSKYDIVE_WS_WARMUP=1\nIGNORED_TEST_KEY=bad\n',
    { mode: 0o644 },
  )
  if (process.platform !== 'win32') chmodSync(file, 0o644)
  loadLocalEnv()
  assert.equal(process.env.OPENAI_API_KEY, 'private-fixture')
  assert.equal(process.env.GEMINI_API_KEY, 'caller')
  assert.equal(process.env.SKYDIVE_WS_WARMUP, '1')
  assert.equal(process.env.IGNORED_TEST_KEY, undefined)
  if (process.platform === 'win32') return assert.equal(warnings.mock.callCount(), 0)
  assert.equal(warnings.mock.callCount(), 1)
  assert.doesNotMatch(JSON.stringify(defined(warnings.mock.calls[0]).arguments), /private-fixture|other/)
})

const bashOnly = { skip: process.platform === 'win32' && 'Requires Bash and POSIX file modes' }

test('save-key: private upsert via stdin and mock clipboard without echo', bashOnly, t => {
  const dir = isolatedEnv(t)
  const env = { HOME: dir, PATH: `${dir}:${process.env.PATH}` }
  writeFileSync(join(dir, 'pbpaste'), '#!/bin/sh\necho clipboard-fixture\n', { mode: 0o700 })
  writeFileSync(join(dir, 'pbcopy'), '#!/bin/sh\ncat > "$HOME/cleared"\n', { mode: 0o700 })
  for (const args of [['GEMINI_API_KEY'], ['ANTHROPIC_API_KEY'], ['OPENAI_COMPATIBLE_API_KEY'], [], ['--clipboard']]) {
    const result = spawnSync('./scripts/save-key.sh', args, { env, input: 'stdin-fixture\n', encoding: 'utf8' })
    assert.equal(result.status, 0)
    assert.doesNotMatch(result.stdout + result.stderr, /stdin-fixture|clipboard-fixture/)
  }
  const folder = join(dir, '.config/skydive-browser')
  const file = join(folder, 'env')
  assert.equal(statSync(folder).mode & 0o777, 0o700)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.equal(
    readFileSync(file, 'utf8'),
    'GEMINI_API_KEY=stdin-fixture\nANTHROPIC_API_KEY=stdin-fixture\nOPENAI_COMPATIBLE_API_KEY=stdin-fixture\nOPENAI_API_KEY=clipboard-fixture\n',
  )
  assert.equal(statSync(join(dir, 'cleared')).size, 0)
})

test('save-key: Linux clipboard tools clear after saving and preserve directory mode', bashOnly, t => {
  const dir = isolatedEnv(t)
  chmodSync(dir, 0o750)
  const file = join(dir, 'custom env')
  const env = { HOME: dir, PATH: `${dir}:${process.env.PATH}`, SKYDIVE_BROWSER_ENV_FILE: file }
  const mock = (name: string, script: string) =>
    writeFileSync(join(dir, name), `#!/bin/sh\n${script}\n`, { mode: 0o700 })
  // Shadow all real clipboard programs, including those installed on the host.
  for (const tool of ['pbpaste', 'pbcopy', 'wl-paste', 'wl-copy', 'xclip', 'xsel']) mock(tool, 'exit 1')
  for (const [reader, readArgs, writer, clearArgs] of [
    ['wl-paste', '--no-newline', 'wl-copy', '--clear'],
    ['xclip', '-selection clipboard -o', 'xclip', '-selection clipboard -i'],
    ['xsel', '--clipboard --output', 'xsel', '--clipboard --clear'],
  ] as const) {
    const read = `if [ "$*" = "${readArgs}" ]; then echo fixture-${reader}; exit 0; fi`
    const clear = `[ "$*" = "${clearArgs}" ] && [ -s "$SKYDIVE_BROWSER_ENV_FILE" ] && echo ${writer} > "$HOME/cleared"`
    mock(reader, read)
    mock(writer, reader === writer ? `${read}\n${clear}` : clear)
    const result = spawnSync('./scripts/save-key.sh', ['--clipboard'], { env, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-/)
    assert.equal(readFileSync(file, 'utf8'), `OPENAI_API_KEY=fixture-${reader}\n`)
    assert.equal(readFileSync(join(dir, 'cleared'), 'utf8'), `${writer}\n`)
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.equal(statSync(dir).mode & 0o777, 0o750)
    mock(reader, 'exit 1')
  }
})

test('OpenCode: per-request model overrides configuration; auto keeps its own fallback model', async t => {
  const file = join(isolatedEnv(t), 'env')
  writeFileSync(file, 'SKYDIVE_BROWSER_OPENCODE_MODEL=custom/org/model\n', { mode: 0o600 })
  const env = loadLocalEnv(file, {})
  process.env.SKYDIVE_BROWSER_OPENCODE_MODEL = 'local/direct'
  const models: unknown[] = []
  class FakeServer extends OpenCodeServer {
    override async connect() {
      return async (path: string, body?: object) => {
        if (path === '/session') {
          models.push((body as { model: unknown }).model)
          return Response.json({ data: { id: 'ses_local' } })
        }
        assert.equal(path, '/event')
        return new Response(new ReadableStream())
      }
    }
  }
  const server = new FakeServer()
  for (const session of [
    new OpenCodeServeLiveSession(undefined, server),
    liveProvider('opencode', undefined, server, env),
    liveProvider('opencode', 'other/override', server, env),
    liveProvider('auto', 'responses-model', server, env),
    liveProvider('opencode', undefined, server, { SKYDIVE_BROWSER_OPENCODE_MODEL: '' }),
  ]) {
    try {
      await session.connect()
    } finally {
      await session.close()
    }
  }
  assert.deepEqual(models, [
    { providerID: 'local', id: 'direct' },
    { providerID: 'custom', id: 'org/model' },
    { providerID: 'other', id: 'override' },
    { providerID: 'custom', id: 'org/model' },
    { providerID: 'openai', id: 'gpt-6.1-terra' },
  ])
})

test('stream provider precedence: request, environment, auto; CLI defers to daemon unless overridden', async t => {
  isolatedEnv(t)
  const { base, post } = await dynamicFixture(t, [], undefined, () => new ScriptedLiveSession([['done ok']]))
  await post('/tabs/parent/claim')
  const run = (provider?: string) => post('/stream', { task: 'verify', provider })
  assert.equal((await run()).providerUsed, 'auto')
  const cli = async (args: string[], provider?: string) => {
    const env = { SKYDIVE_BROWSER_DAEMON_URL: base, SKYDIVE_BROWSER_PROVIDER: provider }
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['src/cli.ts', 'stream', '--agent', 'a', ...args, 'verify'],
      { env },
    )
    return JSON.parse(stdout).providerUsed
  }
  assert.equal(await cli([]), 'auto')
  assert.equal(await cli([], 'openai'), 'openai-responses')
  assert.equal(await cli(['--provider', 'opencode'], 'openai'), 'opencode')
  for (const alias of ['anthropic', 'claude']) assert.equal((await run(alias)).providerUsed, 'anthropic')
  for (const alias of ['chat-completions', 'openai-compatible'])
    assert.equal((await run(alias)).providerUsed, 'openai-compatible')
  for (const provider of ['gemini', 'openai', 'openai-responses', 'terra', 'openai-realtime', 'opencode', 'auto']) {
    process.env.SKYDIVE_BROWSER_PROVIDER = provider
    assert.equal((await run()).providerUsed, ['terra', 'openai'].includes(provider) ? 'openai-responses' : provider)
    assert.equal((await run('gemini')).providerUsed, 'gemini')
  }
})

test('CLI: profile discovery, leased focus, eval and redirect waits use the same daemon identity', async t => {
  const { base, parent, post } = await dynamicFixture(t)
  const cli = async (command: string, ...args: string[]) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['src/cli.ts', command, '--agent', 'a', '--tab', 'parent', ...args],
      { env: { SKYDIVE_BROWSER_DAEMON_URL: base } },
    )
    return JSON.parse(stdout)
  }
  const send = parent.session.send.bind(parent.session)
  Object.assign(parent.session, {
    async send(method: string, params: { expression: string }) {
      if (method === 'Page.bringToFront') return {}
      if (method === 'Runtime.evaluate')
        return { result: { type: 'number', value: params.expression === '1+2' ? 3 : 0 } }
      return send(method as 'Page.enable')
    },
  })
  Object.assign(parent.page, {
    waitForURL: async (match: (url: URL) => boolean) => assert.ok(match(new URL('https://example.org/complete'))),
  })
  assert.equal((await cli('browser_profiles')).profiles.length, 2)
  await assert.rejects(cli('tab_focus'), /HTTP 40/)
  await post('/tabs/parent/claim')
  assert.deepEqual(await cli('tab_focus'), { ok: true })
  assert.deepEqual(await cli('tab_eval', '1+2'), { ok: true, value: 3 })
  assert.equal((await cli('wait_url', '/complete', '500')).status, 'done')
})

test('auto discards partial DSL and preserves completed commands when Responses disconnects', async t => {
  isolatedEnv(t)
  class Interrupted extends ScriptedLiveSession {
    override async *streamResponse() {
      yield { seq: 0, text: 't1 snapshot\nt1 click e' }
      throw new Error('private-fixture')
    }
  }
  const backup = new ScriptedLiveSession([['done verified']])
  const { post, actions } = await dynamicFixture(
    t,
    [],
    undefined,
    () => new AutoSession({ responses: new Interrupted([]), opencode: backup }),
  )
  await post('/tabs/parent/claim')
  const result = await post('/stream', { task: 'verify', provider: 'auto', maxTurns: 1 })
  assert.equal(result.status, 'done')
  assert.equal(result.providerUsed, 'opencode')
  assert.equal(result.fallbackReason, 'connection')
  assert.equal(result.results.length, 1)
  assert.deepEqual(actions, [])
})

test('auto: a click interrupted during Playwright dispatch stays blocked after fallback', async t => {
  const started = Promise.withResolvers<void>()
  class Interrupted extends ScriptedLiveSession {
    override async *streamResponse() {
      yield { seq: 0, text: 't1 click e2\n' }
      await started.promise
      throw new Error('connection lost')
    }
  }
  const opencode = new ScriptedLiveSession([['t1 click e2'], ['done checked']])
  const auto = new AutoSession({ responses: new Interrupted([]), opencode })
  const { post, parent } = await dynamicFixture(t, [], undefined, () => auto)
  let clicks = 0
  Object.assign(parent.page, {
    locator: () => ({
      boundingBox: async () => null,
      click: async ({ signal }: { signal: AbortSignal }) => {
        clicks++
        started.resolve()
        await delay(1000, undefined, { signal })
      },
    }),
  })
  await post('/tabs/parent/claim')
  const result = await post('/stream', { task: 'verify' })
  assert.equal(clicks, 1)
  assert.equal(result.providerUsed, 'opencode')
  assert.equal(result.status, 'done')
  assert.deepEqual(
    result.results.map((r: { code: string }) => r.code),
    ['DROPPED', 'LOOP_BLOCKED'],
  )
})

test('health reflects newly saved keys as booleans only; auto falls back through OpenCode SSE', async t => {
  const file = join(isolatedEnv(t), 'env')
  class FakeServer extends OpenCodeServer {
    override async connect() {
      let writer!: ReadableStreamDefaultController<Uint8Array>
      return async (path: string, body?: object) => {
        if (path === '/session') {
          assert.ok(body && 'model' in body)
          assert.deepEqual(body.model, { providerID: 'openai', id: 'gpt-6.1-terra' })
          return Response.json({ data: { id: 'ses_local' } })
        }
        if (path === '/event')
          return new Response(
            new ReadableStream({
              start(c) {
                writer = c
              },
            }),
          )
        assert.ok(body && 'text' in body && typeof body.text === 'string')
        assert.match(body.text, /Task: verify/)
        for (const type of ['session.text.delta', 'session.execution.succeeded']) {
          const data = { sessionID: 'ses_local', assistantMessageID: 'msg_local', ordinal: 0, delta: 'done verified' }
          writer.enqueue(Buffer.from(`data: ${JSON.stringify({ type, data })}\n\n`))
        }
        return Response.json({})
      }
    }
  }
  const server = new FakeServer()
  const request = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (url: string, init?: RequestInit) =>
    url === 'https://fixture.invalid/v1/responses'
      ? Promise.resolve(new Response(null, { status: 429 }))
      : request(url, init),
  )
  const { base, post } = await dynamicFixture(t, [], undefined, (provider, model, _, env) => {
    assert.equal(provider, 'auto')
    return liveProvider(provider, model, server, {
      ...env,
      OPENAI_BASE_URL: 'https://fixture.invalid',
      SKYDIVE_BROWSER_OPENCODE_FALLBACK: '1',
    })
  })
  await post('/tabs/parent/claim')
  for (const enabled of [false, true]) {
    if (enabled)
      writeFileSync(
        file,
        'OPENAI_API_KEY=private-fixture\nANTHROPIC_API_KEY=fixture\nSKYDIVE_BROWSER_PROVIDER=auto\n',
        {
          mode: 0o600,
        },
      )
    assert.deepEqual(await (await fetch(`${base}/health`)).json(), {
      ok: true,
      providers: { opencode: true, openai: enabled, anthropic: enabled, gemini: false, openaiCompatible: false },
    })
    const result = await post('/stream', { task: 'verify' })
    assert.equal(result.status, 'done')
    assert.equal(result.providerUsed, 'opencode')
    assert.equal(result.fallbackReason, enabled ? 'quota' : 'missing_key')
    assert.doesNotMatch(JSON.stringify(result), /private-fixture/)
  }
})

test('health: official and compatible OpenAI settings are independent', async t => {
  const file = join(isolatedEnv(t), 'env')
  const { base } = await dynamicFixture(t, [])
  const official = 'OPENAI_API_KEY=official'
  const remote = 'OPENAI_COMPATIBLE_BASE_URL=https://fixture.invalid/v1'
  const key = 'OPENAI_COMPATIBLE_API_KEY=compatible'
  for (const [settings, openai, openaiCompatible] of [
    [official, true, false],
    [key, false, false],
    [`${official}\n${remote}`, true, false],
    [`${remote}\n${key}`, false, true],
    [`${key}\nOPENAI_COMPATIBLE_BASE_URL=invalid`, false, false],
    ['OPENAI_COMPATIBLE_BASE_URL=http://localhost:11434/v1', false, true],
    [`${official}\nOPENAI_COMPATIBLE_BASE_URL=http://[::1]:8000/v1`, true, true],
  ] as const) {
    writeFileSync(file, settings, { mode: 0o600 })
    assert.deepEqual((await (await fetch(`${base}/health`)).json()).providers, {
      opencode: true,
      openai,
      anthropic: false,
      gemini: false,
      openaiCompatible,
    })
  }
})
