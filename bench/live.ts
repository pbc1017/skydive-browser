import assert from 'node:assert/strict'
import { once } from 'node:events'
import { CdpBroker } from '../src/broker/cdp.ts'
import { createDaemon } from '../src/daemon.ts'
import type { OpenCodeServer } from '../src/engine/opencode-server.ts'
import type { StreamOperator } from '../src/engine/stream-operator.ts'
import type { AxSnapshot, TabLease } from '../src/types.ts'
import { fixtureServer } from './fixture-server.ts'

export type Run = Awaited<ReturnType<StreamOperator['run']>>
export interface Meter {
  bytes: number
}
export type Live = Awaited<ReturnType<typeof live>>

// Wait for every worker even if a sibling fails, before closing any fixtures.
export async function parallel<T>(jobs: Promise<T>[]) {
  const settled = await Promise.allSettled(jobs)
  return settled.map(r => {
    if (r.status === 'rejected') throw r.reason
    return r.value
  })
}

export async function live(openCode?: OpenCodeServer, factory?: Parameters<typeof createDaemon>[3]) {
  const profile = process.env.SKYDIVE_BROWSER_TEST_PROFILE
  const adapter = await CdpBroker.connect()
  const fixture = await fixtureServer()
  const created = new Set<string>()
  const opened = new Set<string>()
  const daemon = createDaemon(
    adapter,
    undefined,
    cmd => {
      assert.ok(
        ['click', 'type', 'select', 'snapshot', 'wait', 'check_layout', 'peek', 'dialog', 'wait_download'].includes(
          cmd.action,
        ),
        'Fixture-only commands',
      )
    },
    factory,
    openCode,
  )
  daemon.server.listen(0, '127.0.0.1')
  await once(daemon.server, 'listening')
  const addr = daemon.server.address()
  assert.ok(addr && typeof addr === 'object')
  const base = `http://127.0.0.1:${addr.port}`

  async function post<T>(path: string, body: object, meter?: Meter, signal = AbortSignal.timeout(120000)): Promise<T> {
    const payload = JSON.stringify(body)
    const response = await fetch(base + path, {
      method: 'POST',
      body: payload,
      headers: { 'content-type': 'application/json' },
      signal,
    })
    const text = await response.text()
    if (meter) meter.bytes += Buffer.byteLength(payload) + Buffer.byteLength(text)
    if (!response.ok) {
      const { error, code } = JSON.parse(text)
      throw Object.assign(new Error(`HTTP ${response.status}: ${error}`), { status: response.status, code })
    }
    return JSON.parse(text)
  }
  async function close(tabId: string) {
    assert.ok(created.has(tabId))
    await adapter.closeTab(tabId)
    created.delete(tabId)
  }
  async function open(agentId: string, path = '/step1') {
    const url = new URL(path, fixture.base)
    assert.equal(url.origin, fixture.base)
    const { tabId } = await post<TabLease>('/tabs/open', { agentId, profile, url: url.href, ttlMs: 300000 })
    created.add(tabId)
    opened.add(tabId)
    const tab = await adapter.getPageByTargetId(tabId)
    const { page } = tab
    await page.waitForURL(url.href, { timeout: 5000 })
    // The public tab list omits query strings and fragments.
    assert.ok((await adapter.listTabs(profile)).some(t => t.tabId === tabId && t.url === url.origin + url.pathname))
    return {
      tabId,
      agentId,
      page,
      tab,
      close: () => close(tabId),
      snapshot: (opts = {}, meter?: Meter) =>
        post<Pick<AxSnapshot, 'epoch' | 'text' | 'hasCanvasOrEmptyInteractive'>>(
          `/tabs/${tabId}/snapshot`,
          { agentId, ...opts },
          meter,
        ),
      verbose: () => post<AxSnapshot>(`/tabs/${tabId}/snapshot`, { agentId, verbose: true }),
      dsl: (dsl: string, meter?: Meter) =>
        post<Pick<Run, 'status' | 'results'>>('/dsl', { agentId, tabIds: [tabId], dsl }, meter),
      async verify(name: string) {
        assert.equal(new URL(page.url()).origin, fixture.base)
        assert.equal(new URL(page.url()).pathname, '/done')
        assert.equal(await page.locator('#done').textContent({ timeout: 2000 }), `Completed ${name}`)
      },
    }
  }
  async function stop() {
    try {
      await parallel([...created].map(close))
    } finally {
      try {
        await daemon.stop()
        assert.ok(!(await adapter.listTabs(profile)).some(t => opened.has(t.tabId)), 'Fixture tab remained open')
      } finally {
        try {
          await adapter.disconnect()
        } finally {
          await fixture.close()
        }
      }
    }
  }
  return { open, stop, post, base, origin: fixture.base, prepare: () => adapter.profiles() }
}

export type FixtureTab = Awaited<ReturnType<Live['open']>>

export async function openTimes(env: Live) {
  await env.prepare()
  const times: number[] = []
  for (let i = 0; i < 4; i++) {
    const start = performance.now()
    const tab = await env.open('timing', '/rerender?manual')
    try {
      times.push(performance.now() - start)
    } finally {
      await tab.close()
    }
  }
  const [cold, ...warm] = times
  assert.ok(cold !== undefined)
  return { cold, warm }
}

export async function directForm(tab: FixtureTab, name: string, meter?: Meter) {
  const start = performance.now()
  for (const [label, value] of [
    ['Name', name],
    ['Code', '1234'],
  ] as const) {
    const ax = await tab.snapshot({}, meter)
    assert.ok(!('nodes' in ax))
    const input = new RegExp(`^(e\\d+) textbox "${label}"`, 'm').exec(ax.text)?.[1]
    const submit = /^(e\d+) button /m.exec(ax.text)?.[1]
    assert.ok(input && submit, `Missing form: ${label}`)
    const prefix = `t1@v${ax.epoch}`
    const run = await tab.dsl(`${prefix} type ${input} "${value}"\n${prefix} click ${submit}`, meter)
    assert.equal(run.status, 'done')
    const last = run.results.at(-1)
    assert.ok(last && last.epoch > ax.epoch)
  }
  const done = await tab.snapshot({}, meter)
  assert.ok(done.text.includes(`"Completed ${name}"`))
  await tab.verify(name)
  return performance.now() - start
}

export const formTask = `Complete the form in t1 using only type and click, one command per line.
When Name is visible, type exactly "Stream" in Name and click Next.
When Code is visible, type exactly "1234" in Code and click Finish.
Only when the disabled button "Completed Stream" is visible at /done, output: done verified`

export async function safety(env: Live) {
  const rerender = await env.open('rerender', '/rerender?manual')
  try {
    const ax = await rerender.verbose()
    const button = ax.nodes.find(n => n.name === 'Apply')
    assert.ok(button)
    await rerender.page.getByRole('button', { name: 'Refresh' }).click()
    assert.equal(await rerender.page.locator('body').getAttribute('data-replaced'), 'yes')
    const result = await env.post<Run>('/dsl', {
      agentId: rerender.agentId,
      verbose: true,
      tabIds: [rerender.tabId],
      dsl: `t1@v${ax.epoch} click ${button.ref}`,
    })
    assert.equal(result.results[0]?.code, 'AMBIGUOUS_OR_MISSING')
    assert.equal(result.results[0]?.epoch, ax.epoch)
    const current = await rerender.verbose()
    const replacement = current.nodes.find(n => n.name === 'Apply')
    assert.ok(replacement)
    assert.notEqual(replacement.ref, button.ref)
    assert.equal((await rerender.dsl(`t1 click ${replacement.ref}`)).status, 'done')
    assert.equal(await rerender.page.locator('body').getAttribute('data-clicks'), '1')
  } finally {
    await rerender.close()
  }
  const modal = await env.open('modal', '/modal?manual')
  try {
    const ax = await modal.verbose()
    const background = ax.nodes.find(n => n.name === 'Background')
    assert.ok(background)
    await modal.page.getByRole('button', { name: 'Show dialog' }).click()
    await modal.page.waitForSelector('[role=dialog]', { timeout: 5000 })
    assert.ok(
      await modal.page.getByRole('button', { name: 'Background' }).evaluate(el => {
        const r = el.getBoundingClientRect()
        return (
          document.body.dataset.clicks === '0' &&
          !!document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('[role=dialog]')
        )
      }),
      'Expected the modal to cover the untouched button',
    )
    const hit = await modal.dsl(`t1@v${ax.epoch} click ${background.ref}\nt1 snapshot`)
    assert.equal(hit.results[0]?.epoch, ax.epoch)
    assert.equal(hit.results[0]?.code, 'OCCLUDED_BY_OVERLAY')
    assert.equal(hit.results[1]?.code, 'DROPPED')
    const clicks = await modal.page.locator('body').getAttribute('data-clicks')
    assert.equal(clicks, '0')
  } finally {
    await modal.close()
  }
}
