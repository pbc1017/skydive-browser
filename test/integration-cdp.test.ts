import './isolate.ts'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { type CDPSession, chromium, type Frame } from 'playwright-core'
import { directForm, live, openTimes, parallel, safety } from '../bench/live.ts'
import { pipeline } from '../bench/stream-metrics.ts'
import { CdpBroker } from '../src/broker/cdp.ts'
import { ScriptedLiveSession } from '../src/engine/live-session.ts'
import { StreamOperator } from '../src/engine/stream-operator.ts'
import { observe } from '../src/engine/tab-router.ts'
import { EpochWatcher } from '../src/guard/epoch-watcher.ts'
import { readAx } from '../src/observation/ax-snapshot.ts'
import { RefRegistry } from '../src/observation/ref-registry.ts'
import { defined } from './defined.ts'
import { form, serve } from './frame-fixture.ts'

test('CDP — local background fixtures only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'skydive-cdp-'))
  const downloadsPath = join(dir, 'downloads')
  const context = await chromium
    .launchPersistentContext(dir, { downloadsPath, args: ['--remote-debugging-port=0', '--site-per-process'] })
    .catch(async error => {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
      throw error
    })
  t.after(async () => {
    try {
      await context.close()
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 })
    }
  })
  const [port, path] = (await readFile(join(dir, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/)
  assert.match(defined(port), /^\d+$/)
  assert.match(defined(path), /^\/devtools\/browser\//)
  process.env.SKYDIVE_BROWSER_CDP_URL = `ws://127.0.0.1:${port}${path}`
  const env = await live(undefined, () => new ScriptedLiveSession([['done verified']]))
  async function streamTab(t: TestContext, html: string) {
    const { tab, tabId, close } = await env.open('stream', '/rerender?manual')
    const watcher = new EpochWatcher(tabId)
    t.after(async () => {
      watcher.stop()
      await close()
    })
    await tab.page.setContent(html)
    watcher.start(tab.page)
    const state = { tab, watcher, registry: new RefRegistry(tabId) }
    const { nodes } = await observe(state)
    return { state, ref: (name: string) => defined(nodes.find(n => n.name === name)).ref }
  }
  try {
    await t.test('one cold and three warm opens', async () => {
      t.diagnostic(JSON.stringify(await openTimes(env)))
    })
    await t.test('HTTP: URL stream opens and closes a disposable target in one call', async () => {
      const agentId = 'url-stream'
      const result = await env.post<{ tabId: string; summary: string }>('/stream', {
        agentId,
        url: `${env.origin}/step1`,
        task: 'Check this page',
      })
      assert.equal(result.summary, 'verified')
      assert.ok(result.tabId)
      await assert.rejects(env.post(`/tabs/${result.tabId}/snapshot`, { agentId }), { status: 409 })
      assert.ok(!context.pages().some(page => page.url() === `${env.origin}/step1`))
    })
    await t.test('HTTP: cached snapshots skip frame walks and track both renderers', { timeout: 10000 }, async t => {
      const remote = (await serve(t, '<button>Remote</button>')).replace('127.0.0.1', 'localhost')
      const { tab, tabId, agentId, page, close } = await env.open('cache', '/rerender?manual')
      t.after(close)
      await page.setContent(`<section><button>Local</button></section><iframe src="${remote}/"></iframe>`)
      const snapshot = () => env.post<{ cacheHit: boolean; text: string }>(`/tabs/${tabId}/snapshot`, { agentId })
      await assert.rejects(env.post(`/tabs/${tabId}/snapshot`, { agentId, selector: 'button:has-text("Local")' }), {
        status: 400,
      })
      assert.match((await snapshot()).text, /Remote/)
      const walks = t.mock.method(defined(tab.frames), 'visible')
      assert.equal((await snapshot()).cacheHit, true)
      assert.equal(walks.mock.callCount(), 0)
      // Playwright evaluation and the observer use different CDP sessions.
      const modified = new Promise<void>(resolve => tab.session.once('DOM.attributeModified', () => resolve()))
      await page.evaluate(() => {
        document.querySelector('button')?.setAttribute('aria-label', 'Updated')
      })
      await modified
      const local = await snapshot()
      assert.equal(local.cacheHit, false)
      assert.match(local.text, /Updated/)
      assert.equal((await snapshot()).cacheHit, true)
      const child = defined(page.frame({ url: `${remote}/` }))
      const [target] = await defined(walks.mock.calls[0]?.result)
      const removed = new Promise<void>(resolve =>
        defined(target).session.once('DOM.childNodeRemoved', () => resolve()),
      )
      await child.evaluate(() => {
        document.querySelector('button')?.firstChild?.replaceWith('Changed')
      })
      await removed
      const updated = await snapshot()
      assert.equal(updated.cacheHit, false)
      assert.match(updated.text, /Changed/)
      assert.equal(walks.mock.callCount(), 2)
    })
    await t.test('HTTP: owned session evaluates once, filters fixture cookies and brings the tab forward', async () => {
      const { tabId, agentId, page, close } = await env.open('session', '/rerender?manual')
      const post = (op: string, input = {}) => env.post(`/tabs/${tabId}/${op}`, { agentId, ...input })
      try {
        const url = new URL(page.url())
        await context.addCookies([{ url: url.origin, name: 'fixture', value: 'one=two', httpOnly: true }])
        assert.deepEqual(await post('focus'), { ok: true })
        assert.deepEqual(
          await post('eval', {
            expression: 'Promise.resolve({ count: window.count = (window.count || 0) + 1, path: location.pathname })',
          }),
          { ok: true, value: { count: 1, path: url.pathname } },
        )
        assert.deepEqual(await post('eval', { expression: 'void 0' }), { ok: true, value: null })
        await assert.rejects(post('eval', { expression: 'throw new Error("fixture")' }), { status: 422 })
        await assert.rejects(post('eval', { expression: 'NaN' }), { status: 422 })
        await assert.rejects(post('eval', { expression: '() => 1' }), { status: 422 })
        const result = await post('cookies')
        assert.deepEqual(result, await post('cookies', { urls: [url.href] }))
        assert.partialDeepStrictEqual(result, {
          ok: true,
          cookies: [
            { name: 'fixture', value: 'one=two', domain: url.hostname, path: '/', httpOnly: true, secure: false },
          ],
        })
        assert.deepEqual(await post('cookies', { urls: ['https://example.org/'] }), { ok: true, cookies: [] })
      } finally {
        await Promise.all([context.clearCookies({ name: 'fixture' }), close()])
      }
    })
    await t.test('stream: first action and redirect precede the verification turn', async t => {
      t.diagnostic(JSON.stringify(await pipeline(env)))
    })
    await t.test('three agents: lease isolation, parallel forms', async () => {
      const tabs = await parallel(['A', 'B', 'C'].map(id => env.open(id)))
      try {
        assert.equal(new Set(tabs.map(t => t.tabId)).size, 3)
        await assert.rejects(env.post('/dsl', { agentId: 'A', tabIds: [defined(tabs[1]).tabId], dsl: 't1 snapshot' }), {
          status: 409,
        })
        const start = performance.now()
        const times = await parallel(tabs.map(tab => directForm(tab, tab.agentId)))
        const wall = performance.now() - start
        const sum = times.reduce((a, b) => a + b)
        t.diagnostic(`parallel ${wall.toFixed()}ms / sum ${sum.toFixed()}ms`)
        assert.ok(wall < sum * 0.7)
        assert.ok(wall < 3 * 2 * 350, 'Slower than serial HTTP delays alone')
      } finally {
        await parallel(tabs.map(tab => tab.close()))
      }
    })
    await t.test('detached refs and native modal interception', async () => {
      await safety(env)
    })
    await t.test('CDP: dialog choices survive batches but end with the lease', { timeout: 10000 }, async () => {
      const tab = await env.open('dialogs', '/rerender?manual')
      // The launching client must leave the dialog for the broker connection.
      const defer = () => {}
      context.on('dialog', defer)
      try {
        await tab.page.setContent(`<button onclick="this.dataset.answer=confirm('Ready?')">Ask</button>`)
        const click = `t1 click ${defined((await tab.verbose()).nodes[0]).ref}`
        await tab.dsl('t1 dialog accept')
        const run = await tab.dsl(click)
        assert.deepEqual(run.results[0]?.dialogs, [{ type: 'confirm', message: 'Ready?', handled: 'accepted' }])
        assert.equal(await tab.page.locator('button').getAttribute('data-answer'), 'true')
        await tab.dsl('t1 dialog accept')
        await env.post(`/tabs/${tab.tabId}/release`, { agentId: tab.agentId })
        assert.equal(tab.tab.events, undefined)
        await env.post(`/tabs/${tab.tabId}/claim`, { agentId: tab.agentId })
        const fresh = await tab.verbose()
        const next = await tab.dsl(`t1 click ${defined(fresh.nodes[0]).ref}`)
        assert.deepEqual(next.results[0]?.dialogs, [{ type: 'confirm', message: 'Ready?', handled: 'dismissed' }])
        assert.equal(await tab.page.locator('button').getAttribute('data-answer'), 'false')
      } finally {
        context.off('dialog', defer)
        await tab.close()
      }
    })
    await t.test(
      'CDP: attachment and download attribute keep the original save directory and file contents',
      { timeout: 20000 },
      async t => {
        const { state, ref } = await streamTab(
          t,
          `<a href="/report?private-query#private-fragment">Report</a>
        <a download="note.txt" href="data:text/plain,Downloaded%20note">Note</a>`,
        )
        const { tab } = state
        const session = new ScriptedLiveSession([
          [`t1 click ${ref('Report')}\nt1 wait_download`],
          [`t1 click ${ref('Note')}\nt1 wait 250\nt1 wait_download 1000`],
          ['done verified'],
        ])
        const run = await new StreamOperator(new Map([[tab.tabId, state]]), session).run('download', {
          agentId: 'stream',
          assertOwner: id => assert.equal(id, tab.tabId),
        })
        assert.equal(run.summary, 'verified')
        const waits = run.results.filter(r => r.action === 'wait_download')
        assert.equal(waits.length, 2)
        for (const [index, file, body] of [
          [0, 'report.txt', 'Downloaded report'],
          [1, 'note.txt', 'Downloaded note'],
        ] as const) {
          const result = defined(waits[index]).value as {
            suggestedFilename: string
            state: string
            path?: string
            url?: string
          }
          assert.equal(result.suggestedFilename, file)
          assert.equal(result.state, 'completed')
          assert.equal(result.url, index === 0 ? `${env.origin}/report` : undefined)
          assert.equal(dirname(defined(result.path)), downloadsPath)
          try {
            assert.equal(await readFile(defined(result.path), 'utf8'), body)
          } finally {
            await rm(defined(result.path), { force: true })
          }
          assert.ok(defined(session.observations[index + 1]).text.includes(`t1 download "${file}" -> completed`))
        }
        assert.deepEqual(
          run.results.flatMap(r => r.downloads ?? []),
          waits.map(r => r.value),
        )
        assert.doesNotMatch(JSON.stringify(run.results), /private-query|private-fragment|data:text/)
      },
    )
    await t.test(
      'CDP: a delayed attachment wakes only its tab and a wait consumes it once',
      { timeout: 10000 },
      async () => {
        const [source, other] = await parallel(['source', 'other'].map(id => env.open(id, '/rerender?manual')))
        assert.ok(source && other)
        try {
          await source.page.setContent(`<button onclick="setTimeout(()=>location.href='/report',100)">Export</button>`)
          const click = `t1 click ${defined((await source.verbose()).nodes[0]).ref}`
          const [download, idle] = await Promise.all([
            source.dsl(`${click}\nt1 wait_download 5000`),
            other.dsl('t1 wait_download 500'),
          ])
          const result = defined(download.results.at(-1)).value as {
            path: string
            suggestedFilename: string
            state: string
          }
          assert.equal(dirname(result.path), downloadsPath)
          try {
            assert.equal(result.suggestedFilename, 'report.txt')
            assert.equal(result.state, 'completed')
            assert.equal(await readFile(result.path, 'utf8'), 'Downloaded report')
            assert.equal(idle.results[0]?.code, 'DOWNLOAD_TIMEOUT')
            assert.equal((await source.dsl('t1 wait_download 500')).results[0]?.code, 'DOWNLOAD_TIMEOUT')
          } finally {
            await rm(result.path, { force: true })
          }
        } finally {
          await parallel([source.close(), other.close()])
        }
      },
    )
    await t.test('CDP: local and out-of-process forms, navigation, detach and close', { timeout: 15000 }, async t => {
      const other = await serve(t, form)
      const remote = other.replace('127.0.0.1', 'localhost')
      const tab = await env.open('frames', '/rerender?manual')
      const sessions = new Set<CDPSession>()
      const closed = () => new Promise<void>(resolve => defined([...sessions][0]).once('close', () => resolve()))
      let lastClose: Promise<void> | undefined
      try {
        const context = tab.page.context()
        const attach = context.newCDPSession.bind(context)
        let created = 0
        t.mock.method(context, 'newCDPSession', async (frame: Frame) => {
          const session = await attach(frame)
          created++
          sessions.add(session)
          session.once('close', () => sessions.delete(session))
          return session
        })
        await tab.page.setContent(`<iframe src="/step1"></iframe><iframe src="${other}/form"></iframe>
          <iframe src="${remote}/form?private-query#private-fragment"></iframe>`)
        const ax = await tab.verbose()
        const { targetInfos } = await tab.tab.session.send('Target.getTargets')
        assert.ok(targetInfos.some(t => t.type === 'iframe' && t.url.startsWith(remote)))
        assert.equal(sessions.size, 1)
        assert.doesNotMatch(JSON.stringify(ax), /private-query|private-fragment|fixture-only|•/)
        assert.equal(ax.nodes.filter(n => n.name === 'Name').length, 3)
        const field = (name: string, host: string) =>
          defined(ax.nodes.find(n => n.name === name && n.frameHint === host)).ref
        const remoteField = field('Name', 'localhost')
        const local = defined(tab.page.frame({ url: `${env.origin}/step1` }))
        const sameSite = defined(tab.page.frame({ url: `${other}/form` }))
        const child = defined(tab.page.frame({ url: url => url.origin === remote }))
        const localField = defined(
          ax.nodes.find(n => n.name === 'Name' && defined(tab.tab.frames).get(n.frameId)?.frame === local),
        )
        const run = await tab.dsl(`t1 type ${localField.ref} "Local"
          t1 type ${remoteField} "Remote"
          t1 select ${field('Color', 'localhost')} "Blue"
          t1 click ${field('Send', 'localhost')}`)
        assert.equal(run.status, 'done')
        assert.equal(await local.locator('input').inputValue(), 'Local')
        assert.equal(await sameSite.locator('[name=person]').inputValue(), '')
        assert.equal(await child.locator('form').getAttribute('data-answer'), 'Remote:Blue')
        assert.equal(created, 1)
        await Promise.all([closed(), child.goto(`${remote}/next`)])
        assert.equal(sessions.size, 0)
        assert.equal((await tab.dsl(`t1 type ${remoteField} "stale"`)).results[0]?.code, 'AMBIGUOUS_OR_MISSING')
        assert.equal(await child.locator('[name=person]').inputValue(), '')
        await Promise.all([
          closed(),
          tab.page
            .locator('iframe')
            .last()
            .evaluate(el => el.remove()),
        ])
        assert.equal(sessions.size, 0)
        await tab.page.setContent(`<iframe src="${remote}/form"></iframe>`)
        assert.match((await tab.snapshot()).text, /\[frame=localhost\]/)
        assert.equal(sessions.size, 1)
        lastClose = closed()
      } finally {
        await tab.close()
      }
      await lastClose
      assert.equal(sessions.size, 0)
    })
    await t.test('CDP: disconnect discards frame sessions while the tab survives', { timeout: 10000 }, async t => {
      const remote = (await serve(t, form)).replace('127.0.0.1', 'localhost')
      const tab = await env.open('disconnect', '/rerender?manual')
      try {
        await tab.page.setContent(`<iframe src="${remote}/form"></iframe>`)
        const broker = await CdpBroker.connect()
        try {
          const other = await broker.getPageByTargetId(tab.tabId)
          const { summaries } = await readAx(other)
          const key = defined(summaries.find(n => n.name === 'Name')).frameId
          const session = defined(other.frames?.get(key)).session
          assert.equal((await session.send('Target.getTargetInfo')).targetInfo.type, 'iframe')
          await broker.disconnect()
          assert.equal(defined(other.frames).get(key), undefined)
          await assert.rejects(session.send('Page.getFrameTree'))
          assert.match((await tab.snapshot()).text, /textbox "Name" \[frame=localhost\]/)
        } finally {
          await broker.disconnect()
        }
      } finally {
        await tab.close()
      }
    })
    await t.test('dialog controls: label activation, clipped list, and covered background checkbox', async () => {
      const tab = await env.open('ranges', '/rerender?manual')
      try {
        await tab.page.setContent(`<style>
          .hidden { position:absolute; opacity:0; width:1px; height:1px }
          [role=dialog] { position:fixed; inset:0; background:white; z-index:2 }
          #ranges { height:80px; overflow:auto }
        </style>
        <label><input type=checkbox class=hidden id=behind>Background</label>
        <div role=region aria-label="Chart">${'<button>Legend</button>'.repeat(220)}</div>
        <div role=dialog aria-modal=true>
          <label><input type=checkbox class=hidden id=quick><span>Last 1 hour</span></label>
          <input type=radio class=hidden id=radio><label for=radio><span>Today</span></label>
          <div id=ranges><div style="height:400px"></div><label><input type=checkbox id=week>This week</label></div>
        </div>`)
        const ax = await tab.verbose()
        assert.equal(ax.nodes.length, 150)
        for (const [name, id] of [
          ['Last 1 hour', 'quick'],
          ['Today', 'radio'],
          ['This week', 'week'],
          ['Background', 'behind'],
        ]) {
          const target = ax.nodes.find(n => n.name === name && ['checkbox', 'radio'].includes(n.role))
          assert.ok(target, `Missing ${name}`)
          const run = await tab.dsl(`t1@v${ax.epoch} click ${target.ref}`)
          assert.equal(run.results[0]?.code, id === 'behind' ? 'OCCLUDED_BY_OVERLAY' : undefined)
          assert.equal(await tab.page.locator(`#${id}`).isChecked(), id !== 'behind')
        }
        assert.ok(await tab.page.locator('#ranges').evaluate(el => el.scrollTop > 0))
      } finally {
        await tab.close()
      }
    })
    await t.test('search: async label hydration and duplicate destinations preserve the pinned link', async () => {
      const tab = await env.open('search', '/rerender?manual')
      try {
        await tab.page.setContent(`<div role=dialog aria-label="Search">
          <a href="/guide" onclick="document.body.dataset.preview='open'; return false">Guide • Edited:</a>
          <span>Another result</span></div>`)
        const initial = tab.page.url()
        const ax = await tab.verbose()
        const link = tab.page.locator('a')
        await link.evaluate(el => {
          el.textContent = 'Guide • CS'
        })
        const run = await tab.dsl(`t1@v${ax.epoch} click ${defined(ax.nodes[0]).ref}`)
        assert.equal(run.results[0]?.epoch, ax.epoch)
        assert.equal(await tab.page.locator('body').getAttribute('data-preview'), 'open')
        assert.equal(tab.page.url(), initial)
        const current = await tab.verbose()
        await link.evaluate(el => {
          document.body.dataset.preview = 'closed'
          const copy = el.cloneNode(true) as HTMLElement
          copy.onclick = () => {
            document.body.dataset.preview = 'wrong'
            return false
          }
          el.before(copy)
          el.textContent = 'Guide • Updated'
        })
        const again = await tab.dsl(`t1@v${current.epoch} click ${defined(current.nodes[0]).ref}`)
        assert.equal(again.status, 'done')
        assert.equal(await tab.page.locator('body').getAttribute('data-preview'), 'open')
        await tab.page.goto(`${env.origin}/canvas`)
        const stale = await tab.dsl(`t1@v${ax.epoch} click ${defined(ax.nodes[0]).ref}`)
        assert.equal(stale.results[0]?.code, 'STALE_EPOCH')
      } finally {
        await tab.close()
      }
    })
    await t.test('budgeted AX, repeated input and checkbox effect on a large local fixture', async () => {
      const tab = await env.open('effects', '/large-spa')
      try {
        const ax = await tab.verbose()
        assert.equal(ax.nodes.length, 150)
        assert.match(ax.text, /\+101 hidden/)
        const field = defined(ax.nodes.find(n => n.name === 'Filter'))
        const item = defined(ax.nodes.find(n => n.name === 'Item 001'))
        const type = `t1 type ${field.ref} "001"`
        const run = await tab.dsl(`${type}\n${type}\nt1 click ${item.ref}`)
        assert.deepEqual(
          run.results.map(r => r.effect),
          ['changed', 'unchanged', 'changed'],
        )
        assert.ok(await tab.page.getByRole('checkbox', { name: 'Item 001' }).isChecked())
      } finally {
        await tab.close()
      }
    })
    await t.test('stream: verify both tabs and distinguish visible titles from offscreen AX', async t => {
      const panels = await streamTab(
        t,
        `<button onclick="this.textContent='Last hour'">Range</button>
        <h2>Requests</h2><h2 style="position:absolute;top:2700px">Archived</h2>`,
      )
      const docs = await streamTab(
        t,
        `<input aria-label="Search"><h2>Introduction</h2>
        <h2 style="position:absolute;top:2800px">Appendix</h2>`,
      )
      const tabs = new Map([panels.state, docs.state].map(s => [s.tab.tabId, s]))
      const titles = `eval [...document.querySelectorAll('h2')].filter(el=>{const r=el.getBoundingClientRect();return el.checkVisibility()&&r.bottom>0&&r.top<innerHeight&&r.right>0&&r.left<innerWidth}).map(el=>el.innerText)`
      const session = new ScriptedLiveSession([
        [`t2 type ${docs.ref('Search')} "Guide"\nt1 click ${panels.ref('Range')}\ndone early`],
        [`t1 ${titles}\nt1 check_layout\nt2 ${titles}`],
        ['done verified'],
      ])
      const run = await new StreamOperator(tabs, session).run('Verify visible titles', {
        agentId: 'stream',
        assertOwner: id => assert.ok(tabs.has(id)),
      })
      assert.equal(run.summary, 'verified')
      assert.equal(run.metrics.turns, 3)
      const [initial, updated, measured] = session.observations
      assert.match(defined(initial).text, /Archived[\s\S]+Appendix/)
      assert.match(
        defined(updated).text,
        /Actions executed;[\s\S]+t1@v1[\s\S]+Last hour[\s\S]+t2@v1[\s\S]+value="Guide"/,
      )
      assert.match(
        defined(measured).text,
        /t1 eval -> \["Requests"\]\nt1 check_layout -> {"horizontalOverflow":0,.*\nt2 eval -> \["Introduction"\]/,
      )
      assert.doesNotMatch(defined(measured).text, /Archived|Appendix/)
    })
    await t.test('stream: background pane scrolls without native movement or animation frames', async t => {
      // Headless Chromium can keep background targets rendering. Force both
      // failure modes while still receiving trusted wheel input over CDP.
      const { state } = await streamTab(
        t,
        `<button>Top</button><div id="host"></div>
        <script>
          const root = host.attachShadow({mode:'open'})
          root.innerHTML = '<main style="position:fixed;top:calc(50% - 80px);left:10%;width:80%;height:160px;overflow:auto">' +
            '<div style="height:200px"><h2 style="margin:0">Before</h2></div>' +
            '<div style="height:200px"><div role="heading">Found</div><strong>Bold</strong>' +
            '<h3 aria-hidden="true">Hidden</h3></div><h2 style="margin:0;height:60px">After</h2></main>'
          window.wheels = 0
          root.querySelector('main').addEventListener('wheel', e => {
            if (e.isTrusted && e.cancelable) wheels++
            e.preventDefault()
          }, {passive:false})
          window.requestAnimationFrame = () => 0
          window.IntersectionObserver = class { observe() {} disconnect() {} }
        </script>`,
      )
      const { tab } = state
      const session = new ScriptedLiveSession([
        ['t1 scroll down 200'],
        ['t1 scroll down 200'],
        ['t1 scroll down 200'],
        ['done Found and After'],
      ])
      const run = await new StreamOperator(new Map([[tab.tabId, state]]), session).run('Find headings', {
        agentId: 'stream',
        assertOwner: id => assert.equal(id, tab.tabId),
      })
      assert.equal(await tab.page.evaluate('wheels'), 3)
      assert.equal(await tab.page.locator('main').evaluate(el => el.scrollTop), 300)
      assert.deepEqual(
        run.results.map(r => r.effect),
        ['changed', 'changed', 'unchanged'],
      )
      assert.deepEqual(
        run.results.map(r => r.value),
        [
          { scrolled: { x: 0, y: 200, maxScroll: 300 }, visibleHeadings: ['Found'] },
          { scrolled: { x: 0, y: 300, maxScroll: 300 }, visibleHeadings: ['After'] },
          { scrolled: { x: 0, y: 300, maxScroll: 300 }, visibleHeadings: ['After'] },
        ],
      )
      assert.match(defined(session.observations[1]).text, /"visibleHeadings":\["Found"\]/)
    })
    await t.test(
      'stream: OOPIF form, closed shadow input and precise canvas click with visual confirmation',
      async t => {
        const remote = (
          await serve(
            t,
            `<form onsubmit="event.preventDefault();if(this.person.value==='Ada')this.querySelector('button').textContent='Done'">
        <input aria-label="Name" name=person><button>Send</button></form>`,
          )
        ).replace('127.0.0.1', 'localhost')
        const { state, ref } = await streamTab(
          t,
          `<iframe src="${remote}/form"></iframe>
        <div id=host aria-hidden=true style="position:absolute;left:155px;top:190px"></div>
        <canvas id=art width=100 height=100 style="position:absolute;left:330px;top:210px"></canvas>
        <script>
          const root = host.attachShadow({mode:'closed'})
          root.innerHTML = '<input style="width:100px;height:25px">'
          const ctx = art.getContext('2d')
          function paint(color) { ctx.fillStyle=color; ctx.fillRect(56,46,9,9) }
          paint('red')
          art.onclick = e => {
            if (e.isTrusted && Math.abs(e.offsetX-60)<=4 && Math.abs(e.offsetY-50)<=4 &&
                root.querySelector('input').value==='Blue') paint('blue')
          }
        </script>`,
        )
        const { tab, watcher } = state
        const { targetInfos } = await tab.session.send('Target.getTargets')
        assert.ok(targetInfos.some(target => target.type === 'iframe' && target.url.startsWith(remote)))
        const crop = 't1 peek_xy 120 150 360 180'
        const session = new ScriptedLiveSession([
          [
            `t1 type ${ref('Name')} "Ada"\nt1 click ${ref('Send')}\nt1 eval document.querySelector('canvas').getBoundingClientRect().toJSON()\n${crop}`,
          ],
          [`t1 click_xy 185 205\nt1 type_text "Blue"\nt1 click_xy 390 260\n${crop}`],
          ['done verified'],
        ])
        const run = await new StreamOperator(new Map([[tab.tabId, state]]), session).run('Verify controls', {
          agentId: 'stream',
          assertOwner: id => assert.equal(id, tab.tabId),
        })
        assert.equal(run.summary, 'verified')
        assert.equal(run.metrics.commandsExecuted, 8)
        assert.equal(watcher.epoch, 1)
        assert.match(
          defined(session.observations[1]).text,
          /t1 eval -> {"x":330,"y":210,[\s\S]+button "Done" \[frame=localhost\]/,
        )
        const colors = await tab.page.evaluate(
          async images =>
            Promise.all(
              images.map(async src => {
                const img = new Image()
                img.src = src
                await img.decode()
                const ctx = document.createElement('canvas').getContext('2d')
                if (!ctx) throw new Error('Missing canvas context')
                // Convert the viewport target to image pixels using the crop's origin and dimensions.
                ctx.drawImage(img, (-(390 - 120) * img.width) / 360, (-(260 - 150) * img.height) / 180)
                const pixel = ctx.getImageData(0, 0, 1, 1).data
                return Number(pixel[0]) > 200 ? 'red' : Number(pixel[2]) > 200 ? 'blue' : 'unknown'
              }),
            ),
          session.observations.slice(1).map(o => defined(o.image)),
        )
        assert.deepEqual(colors, ['red', 'blue'])
        assert.equal(await tab.page.locator('[id^=skydive-grid-]').count(), 0)
      },
    )
    await t.test('peek: canvas, ref and viewport JPEG dimensions', async () => {
      const tab = await env.open('visual', '/canvas')
      try {
        const ax = await tab.snapshot()
        assert.equal(ax.hasCanvasOrEmptyInteractive, true)
        const ref = defined(/^(e\d+) button /m.exec(ax.text))[1]
        for (const target of ['#art', ref, '']) {
          const result = await tab.dsl(`t1@v${ax.epoch} peek ${target}`)
          assert.equal(result.status, 'done')
          const image = defined(result.results[0]?.imageCrop)
          assert.match(image, /^data:image\/jpeg;base64,\/9j\//)
          const [width, height] = await tab.page.evaluate(async src => {
            const img = new Image()
            img.src = src
            await img.decode()
            return [img.width, img.height] as const
          }, image)
          assert.ok(Math.max(width, height) <= 1280)
          if (target === '#art') assert.equal(width / height, 4)
        }
      } finally {
        await tab.close()
      }
    })
  } finally {
    await env.stop()
  }
})
