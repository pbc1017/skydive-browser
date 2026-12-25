import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { localEnv } from '../src/config/env.ts'
import { parseLine } from '../src/engine/dsl-parser.ts'
import { OpenCodeServer } from '../src/engine/opencode-server.ts'
import {
  DEFAULT_REALTIME_MODEL,
  DEFAULT_RESPONSES_MODEL,
  LiveError,
  liveProvider,
  openCodeModel,
} from '../src/engine/providers.ts'
import { formTask, type Live, live, type Run } from './live.ts'

const env = localEnv()
env.SKYDIVE_TRANSPORT = 'sse'
const routes = [
  { name: 'OpenCode SSE', provider: 'opencode', model: openCodeModel(env) },
  {
    name: 'OpenAI Responses SSE',
    provider: 'openai-responses',
    model: env.OPENAI_RESPONSES_MODEL ?? DEFAULT_RESPONSES_MODEL,
  },
  {
    name: 'OpenAI Realtime WS',
    provider: 'openai-realtime',
    model: env.OPENAI_REALTIME_MODEL ?? DEFAULT_REALTIME_MODEL,
  },
] as const
type Route = (typeof routes)[number]
const server = new OpenCodeServer()
const create = (route: Route) => liveProvider(route.provider, route.model, server, env)

interface Sample {
  first?: number | null
  total?: number
  chunks?: number
  tokens?: unknown[]
  reason?: string
  valid?: number
}

function failure(error: unknown) {
  if (error instanceof LiveError) return error.code
  if (error instanceof Error) {
    const { code, status } = error as NodeJS.ErrnoException & { status?: number }
    if (code && /^(authentication|quota|connection|response_failed|unexpected_modality|timeout)$/.test(code))
      return code
    if (status && Number.isInteger(status)) return `HTTP ${status}`
    if (/^Provider HTTP \d{3}$/.test(error.message)) return error.message
    if (error.name === 'TimeoutError' || /timed out/.test(error.message)) return 'timeout'
    if (error instanceof assert.AssertionError) return 'verification'
  }
  return 'operation_failed'
}

function usage(tokens: unknown[] = []) {
  let input = 0,
    output = 0
  if (!tokens.length) return '—'
  for (const raw of tokens) {
    const t = raw as Record<string, number> | undefined
    const i = t?.input ?? t?.input_tokens ?? t?.prompt_tokens
    const o = t?.output ?? t?.output_tokens ?? t?.completion_tokens
    if (typeof i !== 'number' || typeof o !== 'number') return '—'
    input += i
    output += o
  }
  return `${input}/${output}`
}

function cells(sample: Sample) {
  const { reason, valid, first, total, chunks, tokens } = sample
  return (
    [reason ? `FAIL: ${reason}` : 'PASS', ...(valid === undefined ? [] : [`(${valid}/49)`])].join(' ') +
    ` | ${first?.toFixed() ?? '—'} | ${total?.toFixed() ?? '—'} | ${chunks ?? '—'} | ${usage(tokens)}`
  )
}

async function form(browser: Live, route: Route): Promise<Sample> {
  const tab = await browser.open('realtime-comparison')
  const sample: Sample = {}
  try {
    const run = await browser.post<Run>(
      '/stream',
      {
        agentId: tab.agentId,
        tabIds: [tab.tabId],
        task: formTask,
        provider: route.provider,
        model: route.model,
      },
      undefined,
      AbortSignal.timeout(60000),
    )
    const m = run.metrics
    sample.first = m.ttfmMs
    sample.total = m.totalMs
    sample.chunks = m.chunks
    sample.tokens = m.live?.tokens ?? m.cliTokens
    if (run.status !== 'done') {
      const code = run.results.findLast(r => r.code && r.code !== 'DROPPED')?.code
      const reason = m.invalidDslTurns ? `${m.invalidDslTurns} invalid DSL` : (code ?? run.finishReason)
      sample.reason = `${run.status} (${reason}, ${m.turns} turns)`
    } else {
      const url = new URL(tab.page.url())
      if (url.pathname !== '/done') sample.reason = 'form not submitted'
      else if (url.searchParams.get('name') !== 'Stream') sample.reason = 'incorrect name'
      else if (url.searchParams.get('code') !== '1234') sample.reason = 'incorrect code'
      else await tab.verify('Stream')
    }
  } catch (error) {
    sample.reason = failure(error)
  } finally {
    await tab.close()
  }
  return sample
}

async function stream(route: Route): Promise<Sample> {
  const session = create(route)
  const signal = AbortSignal.timeout(60000)
  const prompt =
    'Output exactly 48 separate identical lines "t1 check_layout", then one final line "done measured". No numbering, fences, tools, explanations or extra lines.'
  const sample: Sample & { chunks: number } = { chunks: 0, tokens: session.stats?.tokens }
  try {
    await session.connect()
    await session.pushObservation(prompt)
    const start = performance.now()
    const chunks = session.streamResponse(signal)
    let text = ''
    let completed = false
    for await (const chunk of chunks) {
      if (chunk.text) {
        sample.first ??= performance.now() - start
        sample.chunks++
      }
      text += chunk.text
      if (chunk.finishReason) completed = chunk.finishReason === 'completed'
    }
    sample.total = performance.now() - start
    const lines = text.trim().split(/\r?\n/)
    const valid = lines.filter((line, i) => {
      try {
        parseLine(line.trim())
        return line.trim() === (i < 48 ? 't1 check_layout' : 'done measured')
      } catch {
        return false
      }
    }).length
    sample.valid = valid
    if (!completed) sample.reason = signal.aborted ? 'timeout' : 'incomplete'
    else if (lines.length !== 49 || valid !== 49) sample.reason = `DSL mismatch (${lines.length} lines)`
  } catch (error) {
    sample.reason = failure(error)
  } finally {
    if ('close' in session) await session.close()
  }
  return sample
}

function stability(samples: Sample[]) {
  if (!samples.length) return ''
  const passed = samples.filter(s => !s.reason)
  function range(key: 'first' | 'total') {
    const ms = passed
      .map(s => s[key])
      .filter((n): n is number => typeof n === 'number')
      .sort((a, b) => a - b)
    if (!ms.length) return '—'
    const mid = (ms.length - 1) / 2
    const median = (Number(ms[Math.floor(mid)]) + Number(ms[Math.ceil(mid)])) / 2
    return [ms[0], median, ms.at(-1)].map(n => n?.toFixed()).join('/')
  }
  return `
## Realtime WS stability · ${passed.length}/${samples.length} passed

Consecutive fresh form sessions. Min/median/max (ms, passes): first action ${range('first')}, total ${range('total')}.

| Trial | Form | First action | Total | Chunks | In/out |
|---:|---|---:|---:|---:|---:|
${samples.map((s, i) => `| ${i + 1} | ${cells(s)} |`).join('\n')}
`
}

async function compare() {
  const dry = process.argv.includes('--dry-run')
  let current: Route = routes[0]
  let browser: Live | undefined
  const rows: string[] = []
  const trials: Sample[] = []
  try {
    if (!dry) {
      browser = await live(server, () => create(current))
      await browser.prepare()
    }
    for (const route of routes) {
      current = route
      const skip = route.provider !== 'opencode' && !env.OPENAI_API_KEY
      const empty = `${skip ? 'skipped (no key)' : 'dry-run'} | — | — | — | —`
      let a = empty,
        b = empty
      if (browser && !skip) {
        if (route === routes[2] && process.argv.includes('--stability')) {
          for (let i = 0; i < 5; i++) trials.push(await form(browser, route))
        }
        const formRun = await form(browser, route)
        const dslRun = await stream(route)
        a = cells(formRun)
        b = cells(dslRun)
        if (formRun.reason || dslRun.reason || trials.some(t => t.reason)) process.exitCode = 1
      }
      const model = /^(?:openai\/)?gpt-[\w.-]+$/.test(route.model) ? route.model : 'custom'
      rows.push(`| ${route.name} (${model}) | ${a} | ${b} |`)
    }
  } finally {
    try {
      await browser?.stop()
    } finally {
      await server.close()
    }
  }
  const report = `# Realtime comparison · ${new Date().toISOString()}

CDP · local 3-step form and 49-line DSL. One sample per route. Times in ms; DSL excludes setup. Chunks count nonempty text deltas. In/out = provider-reported input/output tokens summed across turns.

| Route | Form | First action | Total | Chunks | In/out | DSL | First text | Total | Chunks | In/out |
|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|
${rows.join('\n')}
${stability(trials)}`
  console.log(report)
  if (!dry) await writeFile(new URL('./realtime-comparison.md', import.meta.url), report)
}

await compare().catch(() => {
  console.error('Benchmark setup or cleanup failed')
  process.exitCode = 1
})
