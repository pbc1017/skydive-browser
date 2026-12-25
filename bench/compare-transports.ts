import { chromium } from 'playwright-core'
import { localEnv } from '../src/config/env.ts'
import {
  DEFAULT_REALTIME_MODEL,
  DEFAULT_RESPONSES_MODEL,
  LiveError,
  OpenAIRealtimeLiveSession,
  OpenAIResponsesLiveSession,
} from '../src/engine/live-session.ts'
import { ResponsesWsSession } from '../src/engine/responses-ws-session.ts'
import { StreamOperator } from '../src/engine/stream-operator.ts'
import { EpochWatcher } from '../src/guard/epoch-watcher.ts'
import { RefRegistry } from '../src/observation/ref-registry.ts'

const env = localEnv()
const apiKey = env.OPENAI_API_KEY
if (!apiKey || (env.OPENAI_BASE_URL && !/^https:\/\/api\.openai\.com(?:\/v1)?\/*$/.test(env.OPENAI_BASE_URL)))
  throw new Error('This benchmark needs the official OpenAI endpoint and local configuration.')
const rounds = Number(process.argv[2] ?? 5)
if (!Number.isSafeInteger(rounds) || rounds < 1) throw new Error('Expected a positive trial count')
const model = env.OPENAI_RESPONSES_MODEL ?? DEFAULT_RESPONSES_MODEL
const realtime = env.OPENAI_REALTIME_MODEL ?? DEFAULT_REALTIME_MODEL
const routes = [
  { name: 'SSE', model, create: () => new OpenAIResponsesLiveSession({ model, apiKey }) },
  { name: 'WS', model, create: () => new ResponsesWsSession({ model, apiKey }) },
  { name: 'WS + warmup', model, create: () => new ResponsesWsSession({ model, apiKey, warmup: true }) },
  { name: 'Realtime', model: realtime, create: () => new OpenAIRealtimeLiveSession({ model: realtime, apiKey }) },
]
const task = 'Click Apply exactly once. When the button says Applied, answer done verified.'
class TrialFailure extends Error {}
const browser = await chromium.launch()
async function trial(route: (typeof routes)[number], attempt: number) {
  const page = await browser.newPage()
  const watcher = new EpochWatcher('fixture')
  const session = route.create()
  const actions: string[] = []
  try {
    await page.setContent(`<button onclick="this.textContent='Applied'">Apply</button>`)
    const tab = { tabId: 'fixture', page, session: await page.context().newCDPSession(page) }
    watcher.start(page)
    const tabs = new Map([[tab.tabId, { tab, watcher, registry: new RefRegistry(tab.tabId) }]])
    const run = await new StreamOperator(tabs, session).run(task, {
      agentId: 'benchmark',
      assertOwner() {},
      maxTurns: 3,
      signal: AbortSignal.timeout(30000),
      validate(cmd) {
        actions.push(`${session.stats.prompts}:${cmd.action}`)
        if (cmd.action !== 'click') throw new TrialFailure('model: unexpected action')
        if (cmd.tab !== 't1') throw new TrialFailure('model: wrong tab')
      },
    })
    const { ttftMs, ttfmMs, totalMs } = run.metrics
    const { status, finishReason, results, metrics } = run
    if (status !== 'done' || results.length !== 1 || results[0]?.code)
      throw new TrialFailure(
        `verification: ${status}/${finishReason}, invalidDSL=${metrics.invalidDslTurns}, results=${results.map(r => r.code ?? r.effect).join(',') || 'none'}`,
      )
    if ((await page.textContent('button')) !== 'Applied') throw new TrialFailure('browser: button unchanged')
    if (ttftMs === null || ttfmMs === null) throw new TrialFailure('metrics: missing timing')
    let cached = 0,
      uncached = 0
    for (const raw of session.stats.tokens) {
      const usage = raw as {
        input_tokens: number
        input_tokens_details?: { cached_tokens: number }
        input_token_details?: { cached_tokens: number }
      }
      const hits = (usage.input_tokens_details ?? usage.input_token_details)?.cached_tokens ?? 0
      cached += hits
      uncached += usage.input_tokens - hits
    }
    return [ttftMs, ttfmMs, totalMs, ...(session.stats.tokens.length ? [cached, uncached] : [])]
  } catch (error) {
    // Keep provider payloads, page data and raw errors out of benchmark logs.
    const { prompts, started, firstTokens, deltas, interruptions, tokens } = session.stats
    const reason =
      error instanceof TrialFailure
        ? error.message
        : error instanceof LiveError
          ? `provider: ${error.code}`
          : error instanceof Error && error.name === 'TimeoutError'
            ? 'timeout'
            : error instanceof Error && error.message === 'Invalid stream sequence or conflicting replay'
              ? 'stream sequence'
              : 'unclassified'
    console.warn(
      route.name,
      attempt,
      reason,
      JSON.stringify({ prompts, started, firstTokens, deltas, interruptions, usageEvents: tokens.length, actions }),
    )
  } finally {
    await watcher.stop()
    await page.close()
  }
}

// Rotate the first route to distribute cache and connection effects across trials.
const samples = new Map(routes.map(route => [route, [] as number[][]]))
try {
  for (let i = 0; i < rounds; i++) {
    const offset = i % routes.length
    for (const route of [...routes.slice(offset), ...routes.slice(0, offset)]) {
      const row = await trial(route, i + 1)
      if (row) samples.get(route)?.push(row)
    }
  }
} finally {
  await browser.close()
}
console.log('route | model | passed | TTFT ms | first DSL ms | total ms | cached | uncached (p50/p95)')
for (const [route, rows] of samples) {
  const pairs = [0, 1, 2, 3, 4].map(i => {
    const sorted = rows.flatMap(row => row[i] ?? []).sort((a, b) => a - b)
    return [0.5, 0.95].map(p => sorted[Math.ceil(sorted.length * p) - 1]?.toFixed() ?? '—').join('/')
  })
  console.log([route.name, route.model, `${rows.length}/${rounds}`, ...pairs].join(' | '))
}
