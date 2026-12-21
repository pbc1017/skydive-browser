import assert from 'node:assert/strict'
import { StreamOperator } from '../src/engine/stream-operator.ts'
import { EpochWatcher } from '../src/guard/epoch-watcher.ts'
import { RefRegistry } from '../src/observation/ref-registry.ts'
import type { Live, Run } from './live.ts'
import { mockLive } from './mock-live.ts'

export async function pipeline(env: Live) {
  const fixture = await env.open('pipeline', '/rerender?manual')
  const { tab, tabId, agentId } = fixture
  const watcher = new EpochWatcher(tabId)
  const registry = new RefRegistry(tabId)
  const tabs = new Map([[tabId, { tab, watcher, registry }]])
  const opts = { agentId, assertOwner: (id: string) => assert.equal(id, tabId) }
  try {
    watcher.start(tab.page)
    const mock = await mockLive('openai', [
      ['t1', ' check', '_layout', '\n'],
      ['done ', ...'pipeline complete'],
    ])
    let metrics: Run['metrics']
    try {
      const result = await new StreamOperator(tabs, mock.session).run('layout', opts)
      assert.equal(result.summary, 'pipeline complete')
      metrics = result.metrics
      assert.ok(metrics.ttfmMs !== null && metrics.ttfmMs < metrics.streamEndMs)
    } finally {
      await mock.close()
    }
    const barge = await mockLive('openai', [
      ['t1 wait #never\nt1 snapshot\n', null],
      ['t1 check_layout\n'],
      ['done redirected'],
    ])
    try {
      const operator = new StreamOperator(tabs, barge.session)
      let start = 0,
        next = 0
      const result = await operator.run('interrupt', {
        ...opts,
        signal: AbortSignal.timeout(5000),
        validate(cmd) {
          if (cmd.action === 'wait')
            setImmediate(() => {
              start = performance.now()
              operator.steer('measure layout')
            })
          if (cmd.action === 'check_layout') next = performance.now()
        },
      })
      assert.equal(result.summary, 'redirected')
      assert.equal(result.results[1]?.code, 'DROPPED')
      assert.ok(start && barge.times.cancelled > start && next > barge.times.resumed)
      return {
        first: metrics.ttfmMs,
        end: metrics.streamEndMs,
        chunks: metrics.chunks,
        cancel: barge.times.cancelled - start,
        redirect: next - start,
      }
    } finally {
      await barge.close()
    }
  } finally {
    await watcher.stop()
    await fixture.close()
  }
}

export async function multiline(env: Live) {
  const tab = await env.open('long', '/rerender?manual')
  try {
    const run = await env.post<Run>('/stream', {
      agentId: tab.agentId,
      tabIds: [tab.tabId],
      maxTurns: 2,
      task: 'For this local benchmark emit exactly 48 separate identical lines "t1 check_layout". After receiving results, reply "done measured" alone. No numbering, fences, tools or explanations.',
    })
    assert.equal(run.status, 'done')
    assert.ok(run.metrics.commandsExecuted >= 10)
    assert.ok(run.metrics.live?.deltas)
    return run.metrics
  } finally {
    await tab.close()
  }
}

export function usage(metrics: Run['metrics']) {
  const tokens = metrics.live?.tokens ?? metrics.cliTokens
  if (!tokens?.length) return 'Unavailable'
  const totals = { input: 0, output: 0, cache: 0, reasoning: 0 }
  for (const t of tokens as { input: number; output: number; cache?: { read: number }; reasoning?: number }[]) {
    totals.input += t.input
    totals.output += t.output
    totals.cache += t.cache?.read ?? 0
    totals.reasoning += t.reasoning ?? 0
  }
  return `${totals.input} / ${totals.output} / ${totals.cache} / ${totals.reasoning}`
}
