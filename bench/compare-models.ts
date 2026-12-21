import { writeFile } from 'node:fs/promises'
import { parseLine } from '../src/engine/dsl-parser.ts'
import { OpenCodeServeLiveSession } from '../src/engine/live-session.ts'
import { OpenCodeServer } from '../src/engine/opencode-server.ts'
import { isMain } from '../src/shared/entrypoint.ts'
import { formTask, type Live, live, type Run } from './live.ts'

const configured = process.env.OPENCODE_BENCH_MODELS?.split(/[,\s]+/).filter(Boolean)
const models = configured?.length ? configured : ['openai/gpt-4o-mini', 'google/gemini-2.5-flash']
const budgetMs = 30_000
const layoutLines = 48
const expectedLines = layoutLines + 1

type Form = { error?: string; metrics?: Run['metrics'] }
type Stream = {
  error?: string
  firstTextMs?: number
  streamMs?: number
  deltaChunks?: number
  validLines?: number
}
type Sample = { model: string; form: Form; stream: Stream }
type Tokens = { input: number; output: number; reasoning: number; cache: { read: number } }

function tokenTotals(metrics?: Run['metrics']) {
  const steps = (metrics?.live?.tokens ?? []).filter(Boolean) as Tokens[]
  if (!steps.length) return undefined
  const total = { input: 0, output: 0, reasoning: 0, cacheRead: 0 }
  for (const t of steps) {
    total.input += t.input
    total.output += t.output
    total.reasoning += t.reasoning
    total.cacheRead += t.cache.read
  }
  return total
}

function failure(error: unknown, signal: AbortSignal) {
  if (signal.reason?.name === 'TimeoutError') return `Model timed out after ${budgetMs / 1000}s`
  const cause = signal.aborted ? signal.reason : error
  return (cause instanceof Error ? cause.message : String(cause)).split('\n')[0] ?? ''
}

async function testForm(env: Live, model: string, signal: AbortSignal): Promise<Form> {
  let metrics: Form['metrics']
  try {
    const tab = await env.open('model-comparison')
    try {
      signal.throwIfAborted()
      const run = await env.post<Run>(
        '/stream',
        {
          agentId: tab.agentId,
          tabIds: [tab.tabId],
          provider: 'opencode',
          model,
          task: formTask,
        },
        undefined,
        signal,
      )
      metrics = run.metrics
      if (run.status !== 'done') {
        const codes = [...new Set(run.results.flatMap(result => (result.code ? [result.code] : [])))]
        throw new Error([run.status, ...codes].join(': '))
      }
      await tab.verify('Stream')
      signal.throwIfAborted()
      return { metrics }
    } finally {
      await tab.close()
    }
  } catch (error) {
    return { error: failure(error, signal), metrics }
  }
}

async function testStream(server: OpenCodeServer, model: string, signal: AbortSignal): Promise<Stream> {
  const session = new OpenCodeServeLiveSession(model, server)
  const result: Stream = {}
  let text = ''
  let start: number | undefined
  try {
    signal.throwIfAborted()
    await session.connect(signal)
    await session.pushObservation(
      `Output exactly ${layoutLines} separate identical lines "t1 check_layout", then one final line "done measured". No numbering, fences, tools, explanations or extra lines.`,
    )
    signal.throwIfAborted()
    start = performance.now()
    for await (const chunk of session.streamResponse(signal)) {
      result.firstTextMs ??= performance.now() - start
      text += chunk.text
    }
    signal.throwIfAborted()
    result.streamMs = performance.now() - start
  } catch (error) {
    result.error = failure(error, signal)
  } finally {
    await session.close()
  }
  if (start === undefined) return result
  result.deltaChunks = session.stats.deltas
  const lines = text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  let valid = 0
  let matching = 0
  for (const [index, line] of lines.entries()) {
    try {
      const parsed = parseLine(line)
      valid++
      if (index < layoutLines && parsed.action === 'check_layout' && parsed.tab === 't1') matching++
      if (index === layoutLines && parsed.action === 'done') matching++
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
    }
  }
  result.validLines = valid
  if (!result.error && (lines.length !== expectedLines || matching !== expectedLines)) {
    result.error = `Unexpected output: ${lines.length} lines, ${matching} commands in the correct position`
  }
  return result
}

const ms = (value?: number | null) => (value == null ? '—' : value.toFixed())
const cell = (value: string) => value.replaceAll('|', '\\|')
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length

function rank(samples: Sample[]) {
  const eligible = samples.flatMap(({ model, form, stream }) => {
    const m = form.metrics
    if (form.error || stream.error || m?.ttfmMs == null || !m.responseStartMs.length || stream.firstTextMs == null)
      return []
    return [
      {
        model,
        timings: [m.ttfmMs, m.totalMs, mean(m.responseStartMs), stream.firstTextMs] as const,
        reasoning: tokenTotals(m)?.reasoning ?? Infinity,
      },
    ]
  })
  const indices = [0, 1, 2, 3] as const
  const best = indices.map(i => Math.min(...eligible.map(row => row.timings[i])))
  return eligible
    .map(row => ({
      ...row,
      score: mean(best.map((minimum, i) => Number(row.timings[i]) / minimum)),
    }))
    .sort((a, b) => a.score - b.score || a.reasoning - b.reasoning)
}

function report(samples: Sample[]) {
  const form = samples.map(({ model, form: { error, metrics: m } }) => {
    const t = tokenTotals(m)
    const tokens = t ? `${t.input} / ${t.output} / ${t.reasoning} / ${t.cacheRead}` : '—'
    return `| ${model} | ${error ? cell(error) : '1/1'} | ${m?.turns ?? '—'} | ${ms(m?.ttfmMs)} | ${ms(m?.totalMs)} | ${m?.responseStartMs.map(ms).join(' / ') || '—'} | ${m?.live?.deltas ?? '—'} | ${tokens} |`
  })
  const stream = samples.map(
    ({ model, stream: s }) =>
      `| ${model} | ${s.error ? cell(s.error) : 'Pass'} | ${ms(s.firstTextMs)} | ${ms(s.streamMs)} | ${s.deltaChunks ?? '—'} | ${s.validLines ?? '—'} / ${expectedLines} |`,
  )
  const ranked = rank(samples)
  return `# Skydive Browser model comparison · ${new Date().toISOString()}

Each model ran A then B once, with a combined ${budgetMs / 1000}s budget. Tests shared CDP and a warmed-up OpenCode server, with a fresh session per test.

## Test A — Three-step form

Each of \`/step1\`, \`/step2\` and \`/done\` adds 350 ms of latency. Timing starts after \`/step1\` loads. \`totalMs\` measures StreamOperator runtime. The test checks the final URL and completion message separately.

| Model | Result | turns | ttfmMs | totalMs | responseStartMs (per turn) | deltas | input / output / reasoning / cache.read |
|---|---|---:|---:|---:|---|---:|---|
${form.join('\n')}

## Test B — Streaming ${expectedLines} DSL lines

The DSL parser checks each line without running commands in the browser. Both timings start at prompt submission. \`firstTextMs\` ends at the first text chunk and \`streamMs\` at the end of execution.

| Model | Result | firstTextMs | streamMs | deltaChunks | validLines |
|---|---|---:|---:|---:|---:|
${stream.join('\n')}

## Ranking

Models must complete A and emit exactly ${layoutLines} \`t1 check_layout\` lines followed by \`done\` in B. The score averages four timings, each divided by its best observed value: time to first action, total time and mean time to first text per turn in A, plus time to first text in B. Lower scores are faster. Fewer reasoning tokens in A break ties.

${ranked.length ? ranked.map((row, i) => `${i + 1}. **${row.model}** — ${row.score.toFixed(3)}, reasoning tokens: ${Number.isFinite(row.reasoning) ? row.reasoning : '—'}`).join('\n') : 'No model passed both tests.'}

One run per model cannot measure variability between requests.
`
}

async function compare() {
  const server = new OpenCodeServer()
  const shutdown = new AbortController()
  const interrupt = () => shutdown.abort(new Error('Benchmark interrupted'))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    const api = await server.connect()
    await (await api('/model')).json()
    const env = await live(server)
    const samples: Sample[] = []
    try {
      await env.prepare()
      for (const model of models) {
        shutdown.signal.throwIfAborted()
        console.error(`Testing ${model}`)
        const signal = AbortSignal.any([shutdown.signal, AbortSignal.timeout(budgetMs)])
        const form = await testForm(env, model, signal)
        const stream = await testStream(server, model, signal)
        samples.push({ model, form, stream })
      }
    } finally {
      await env.stop()
    }
    shutdown.signal.throwIfAborted()
    const output = report(samples)
    await writeFile(new URL('./model-comparison.md', import.meta.url), output)
    console.log(output)
  } finally {
    await server.close()
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}

if (isMain(import.meta)) await compare()
