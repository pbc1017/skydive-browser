import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { after, before, type TestContext, test } from 'node:test'
import { type Browser, chromium } from 'playwright-core'
import type { TabPage } from '../src/broker/cdp.ts'
import { parseLine } from '../src/engine/dsl-parser.ts'
import { liveProvider, ScriptedLiveSession } from '../src/engine/providers.ts'
import { StreamOperator } from '../src/engine/stream-operator.ts'
import { observe, TabRouter } from '../src/engine/tab-router.ts'
import { captureFrame } from '../src/engine/visual-peek.ts'
import { EpochWatcher } from '../src/guard/epoch-watcher.ts'
import { RefRegistry } from '../src/observation/ref-registry.ts'
import { SnapshotCache } from '../src/observation/snapshot-cache.ts'
import { defined } from './defined.ts'
import { form, serve } from './frame-fixture.ts'
import { responsesFixture } from './responses-fixture.ts'

let browser: Browser
before(async () => {
  browser = await chromium.launch({ args: ['--site-per-process'] })
})
after(async () => {
  await browser?.close()
})

async function fixture(t: TestContext, html: string, origin?: string, tabId = 'test') {
  const page = await browser.newPage()
  t.after(() => page.close())
  if (origin) await page.goto(origin)
  await page.setContent(html)
  const session = await page.context().newCDPSession(page)
  const tab: TabPage = { tabId, page, session }
  const watcher = new EpochWatcher(tab.tabId)
  const registry = new RefRegistry(tab.tabId)
  watcher.start(page)
  t.after(() => watcher.stop())
  const state = { tab, watcher, registry }
  const nodes = (await observe(state)).nodes
  const ref = (name: string) => {
    const node = nodes.find(n => n.name === name)
    assert.ok(node, `Missing ${name}`)
    return node.ref
  }
  const run = async (line: string) => {
    const router = new TabRouter(new Map([[tab.tabId, state]]), { agentId: 'test', assertOwner() {} })
    const command = parseLine(`t1@v1 ${line}`)
    assert.ok('tab' in command)
    const result = await router.enqueue(command)
    for (const frame of page.frames()) assert.equal(await frame.locator('[data-skydive-pin]').count(), 0)
    return result
  }
  return { page, run, ref, nodes, state }
}

test('initial canvas crop allows a delayed paint without claiming the source context', async t => {
  const { page, state } = await fixture(t, '<canvas aria-label="Chart"></canvas>')
  const snapshot = await observe(state)
  const backendNodeId = defined(snapshot.canvasId)
  await page.evaluate(() => {
    setTimeout(() => {
      document.querySelector('canvas')?.getContext('2d')?.fillRect(0, 0, 100, 100)
    }, 80)
  })
  const options = { ref: { backendNodeId }, visibleOnly: true }
  const initial = await captureFrame(state.tab, { ...options, waitForCanvas: true })
  await page.waitForFunction(() => document.querySelector('canvas')?.getContext('2d')?.getImageData(0, 0, 1, 1).data[3])
  assert.equal(initial.image, (await captureFrame(state.tab, options)).image)
})

test('goto observes post-DOMContentLoaded updates while an image still blocks load', async t => {
  const { page, run } = await fixture(t, '<main>Start</main>')
  const release = Promise.withResolvers<void>()
  await page.route('https://example.org/**', async route => {
    if (route.request().resourceType() === 'image') {
      await release.promise
      return route.abort()
    }
    await route.fulfill({
      contentType: 'text/html',
      body: `<img src="/slow"><main></main>
      <script>addEventListener('DOMContentLoaded', () => setTimeout(() => document.querySelector('main').textContent='Ready', 10))</script>`,
    })
  })
  const timer = setTimeout(release.resolve, 3000)
  try {
    assert.equal((await run('goto https://example.org/')).code, undefined)
    assert.deepEqual(await page.evaluate(() => [document.readyState, document.querySelector('main')?.textContent]), [
      'interactive',
      'Ready',
    ])
  } finally {
    clearTimeout(timer)
    release.resolve()
    await page.waitForLoadState()
  }
})

test('Chromium: wait_url observes a committed navigation and hides URL details on timeout', async t => {
  const origin = await serve(t, '<main>Ready</main>')
  const { page, run } = await fixture(t, '<main>Start</main>', origin)
  assert.equal((await run(`wait_url ${origin}`)).code, undefined)
  const timeout = await run('wait_url never-matches 200')
  assert.equal(timeout.code, 'URL_TIMEOUT')
  assert.doesNotMatch(JSON.stringify(timeout), /never-matches|127\.0\.0\.1/)
  const pending = run('wait_url */complete* 3000')
  await page.goto(`${origin}/complete?private#secret`)
  const result = await pending
  assert.equal(result.code, undefined)
  assert.equal(result.epoch, 2)
  assert.equal(result.effect, 'changed')
  assert.doesNotMatch(JSON.stringify(result), /private|secret/)
})

test('Chromium: immediate eval dialogs are reported with the triggering command', { timeout: 10000 }, async t => {
  const page = await browser.newPage()
  t.after(() => page.close())
  const tab = { tabId: 'A', page, session: await page.context().newCDPSession(page) }
  const state = { tab, watcher: new EpochWatcher('A'), registry: new RefRegistry('A') }
  const router = new TabRouter(new Map([['A', state]]), { agentId: 'test', assertOwner() {} })
  for (const line of ['dialog accept ""', 'eval prompt("Input", "default")', 'eval confirm("password: hidden")']) {
    const command = parseLine(`t1 ${line}`)
    assert.ok('tab' in command)
    router.enqueue(command)
  }
  const [, prompt, confirm] = await router.drain()
  assert.equal(prompt?.value, '')
  assert.deepEqual(prompt?.dialogs, [{ type: 'prompt', message: 'Input', handled: 'accepted' }])
  assert.equal(confirm?.value, false)
  assert.deepEqual(confirm?.dialogs, [{ type: 'confirm', message: '[redacted]', handled: 'dismissed' }])
})

test('native dialogs: one-shot answers, page state and next-turn feedback', { timeout: 10000 }, async t => {
  const { page, state, ref } = await fixture(
    t,
    `<script>window.answers = []</script>
    <button onclick="answers.push(confirm('Delete draft?'))">Delete</button>
    <button onclick="answers.push(prompt('Name?'));alert('Saved')">Name</button>`,
  )
  const del = `t1 click ${ref('Delete')}`
  const live = new ScriptedLiveSession([
    [del],
    [`t1 dialog accept\n${del}`],
    [`t1 dialog accept "Ada"\nt1 click ${ref('Name')}`],
    [`t1 dialog dismiss\n${del}`],
    ['done verified'],
  ])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('dialogs', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(run.summary, 'verified')
  assert.deepEqual(await page.evaluate('answers'), [false, true, 'Ada', false])
  assert.deepEqual(
    run.results.filter(r => r.action === 'click').map(r => r.dialogs),
    [
      [{ type: 'confirm', message: 'Delete draft?', handled: 'dismissed' }],
      [{ type: 'confirm', message: 'Delete draft?', handled: 'accepted' }],
      [
        { type: 'prompt', message: 'Name?', handled: 'accepted' },
        { type: 'alert', message: 'Saved', handled: 'dismissed' },
      ],
      [{ type: 'confirm', message: 'Delete draft?', handled: 'dismissed' }],
    ],
  )
  assert.match(
    defined(live.observations[1]).text,
    /t1 dialog confirm "Delete draft\?" -> dismissed \(arm with: t1 dialog accept\)/,
  )
  assert.match(defined(live.observations[2]).text, /t1 dialog confirm "Delete draft\?" -> accepted/)
  assert.match(
    defined(live.observations[3]).text,
    /t1 dialog prompt "Name\?" -> accepted\nt1 dialog alert "Saved" -> dismissed/,
  )
  assert.doesNotMatch(defined(live.observations[3]).text, /Ada/)
})

test('a one-shot beforeunload answer allows navigation and does not survive session detach', {
  timeout: 10000,
}, async t => {
  const origin = await serve(t, '<button>Next</button>')
  const { page, run, ref, state } = await fixture(
    t,
    `<button onclick="window.onbeforeunload=()=>true">Edit</button>
    <a href="/next">Leave</a>`,
    origin,
  )
  await run(`click ${ref('Edit')}`)
  const stay = await run('reload')
  assert.equal(stay.code, 'NAVIGATION_CANCELED')
  assert.equal(stay.dialogs?.[0]?.type, 'beforeunload')
  assert.equal(stay.dialogs?.[0]?.handled, 'dismissed')
  assert.equal(page.url(), `${origin}/`)
  const canceled = await run(`goto ${origin}/next`)
  assert.equal(canceled.code, 'NAVIGATION_CANCELED')
  assert.equal(canceled.dialogs?.[0]?.handled, 'dismissed')
  await run('dialog accept')
  const leave = await run(`click ${ref('Leave')}`)
  assert.equal(page.url(), `${origin}/next`)
  assert.equal(leave.dialogs?.[0]?.type, 'beforeunload')
  assert.equal(leave.dialogs?.[0]?.handled, 'accepted')
  await state.tab.session.detach()
  assert.equal(state.tab.events, undefined)
})

test('single-frame observations and effect verification each use just one AX request', async t => {
  const { state, run, ref } = await fixture(t, '<input aria-label="Name">')
  const send = t.mock.method(state.tab.session, 'send')
  await observe(state)
  assert.deepEqual(
    send.mock.calls.map(c => c.arguments),
    [['Accessibility.getFullAXTree']],
  )
  assert.equal((await run(`type ${ref('Name')} "fast"`)).effect, 'changed')
  assert.equal(send.mock.calls.filter(c => c.arguments[0] === 'Accessibility.getFullAXTree').length, 2)
  assert.equal(
    send.mock.calls.some(c => c.arguments[0] === 'Page.getFrameTree'),
    false,
  )
})

test('single-tab compact click executes once and the next generation observes its effect', async t => {
  const { state, page, ref } = await fixture(t, `<button onclick="this.textContent='Accepted'">Accept</button>`)
  const cache = new SnapshotCache(state.tab)
  t.after(cache.dispose)
  const live = new ScriptedLiveSession([[`c ${ref('Accept')}\n`], ['done verified']])
  const run = await new StreamOperator(new Map([[state.tab.tabId, { ...state, cache }]]), live).run('accept', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(await page.locator('button').textContent(), 'Accepted')
  assert.equal(run.metrics.commandsExecuted, 1)
  assert.match(defined(live.observations[1]).text, /Accepted/)
  assert.equal(run.results[0]?.effect, 'changed')
})

test('same-origin form actions, frame budget, masked values and closed-frame refs', async t => {
  const origin = await serve(t, form)
  const { page, ref, nodes, run, state } = await fixture(
    t,
    `
    <div role=dialog><button>Top</button></div>${'<button>Background</button>'.repeat(200)}
    <iframe src="/child?private-query#private-fragment"></iframe>`,
    origin,
  )
  const child = defined(page.frames()[1])
  assert.equal(nodes.length, 150)
  assert.equal(nodes[0]?.name, 'Top')
  const snapshot = await observe(state)
  assert.match(snapshot.text, /textbox "Name" \[frame=127.0.0.1\]/)
  assert.doesNotMatch(JSON.stringify(snapshot), /private-query|private-fragment|fixture-only|•/)
  assert.equal((await run(`type ${ref('Name')} "Sam"`)).effect, 'changed')
  assert.equal((await run(`type ${ref('Name')} "Sam"`)).effect, 'unchanged')
  for (const name of ['Agree', 'Option']) assert.equal((await run(`click ${ref(name)}`)).effect, 'changed')
  assert.equal(await child.locator('input:checked').count(), 2)
  assert.equal((await run(`select ${ref('Color')} "Blue"`)).effect, 'changed')
  assert.equal((await run(`click ${ref('Send')}`)).code, undefined)
  assert.equal(await child.locator('form').getAttribute('data-answer'), 'Sam:Blue')
  await page.locator('iframe').evaluate(el => el.remove())
  assert.equal((await run(`click ${ref('Send')}`)).code, 'AMBIGUOUS_OR_MISSING')
})

test('drag into an out-of-process frame presses and releases at the pinned viewport centers', async t => {
  const origin = await serve(t, '')
  const remote = (
    await serve(
      t,
      `<button style="position:absolute;inset:0"
    onmouseup="this.dataset.end=[event.isTrusted,event.clientX,event.clientY]">To</button>`,
    )
  ).replace('127.0.0.1', 'localhost')
  const { page, run, ref, state } = await fixture(
    t,
    `
    <style>button, iframe {position:absolute; border:0; width:100px; height:40px}</style>
    <button style="left:20px;top:40px" onmousedown="this.dataset.start=event.isTrusted">From</button>
    <iframe style="left:320px;top:200px" src="${remote}/drop"></iframe>`,
    origin,
  )
  const send = t.mock.method(state.tab.session, 'send')
  assert.equal((await run(`drag ${ref('From')} ${ref('To')}`)).code, undefined)
  const events = send.mock.calls
    .filter(c => c.arguments[0] === 'Input.dispatchMouseEvent')
    .map(c => c.arguments[1] as { type: string; x: number; y: number })
  assert.deepEqual(
    events.map(e => e.type),
    ['mouseMoved', 'mousePressed', ...Array(8).fill('mouseMoved'), 'mouseReleased'],
  )
  assert.deepEqual(
    [defined(events[1]).x, defined(events[1]).y, defined(events.at(-1)).x, defined(events.at(-1)).y],
    [70, 60, 370, 220],
  )
  assert.equal(await page.locator('button').getAttribute('data-start'), 'true')
  assert.equal(await defined(page.frames()[1]).locator('button').getAttribute('data-end'), 'true,50,20')
})

test('different port and same site: duplicate frame URLs and hidden owners', async t => {
  const [origin, other] = await Promise.all([serve(t, ''), serve(t, '<input aria-label="Field">')])
  assert.notEqual(origin, other)
  const { page, nodes, run, state } = await fixture(
    t,
    `
    <iframe hidden src="${other}/form"></iframe><iframe width=0 height=0 src="${other}/form"></iframe>
    <iframe src="${other}/form"></iframe><iframe src="${other}/form"></iframe>`,
    origin,
  )
  assert.equal(nodes.length, 2)
  assert.notEqual(defined(nodes[0]).frameId, defined(nodes[1]).frameId)
  for (const [i, n] of nodes.entries()) {
    assert.ok(state.tab.session === defined(state.tab.frames).get(n.frameId)?.session)
    assert.equal((await run(`type ${n.ref} "item${i}"`)).code, undefined)
  }
  assert.deepEqual(
    await Promise.all(
      page
        .frames()
        .slice(1)
        .map(f => f.locator('input').inputValue()),
    ),
    ['', '', 'item0', 'item1'],
  )
})

test('frame discovery bounds AX requests and skips empty blank and hidden subtrees', async t => {
  const { nodes, state } = await fixture(
    t,
    `<iframe></iframe>
    <iframe style="opacity:0" srcdoc="<iframe srcdoc='&lt;button&gt;Hidden&lt;/button&gt;'></iframe>"></iframe>
    ${'<iframe srcdoc="<button>Visible</button>"></iframe>'.repeat(35)}`,
  )
  assert.equal(nodes.length, 32)
  assert.ok(nodes.every(n => n.name === 'Visible'))
  const send = t.mock.method(state.tab.session, 'send')
  const next = await observe(state)
  assert.deepEqual(next.nodes, nodes)
  assert.equal(send.mock.calls.filter(c => c.arguments[0] === 'Accessibility.getFullAXTree').length, nodes.length + 1)
  assert.ok(!send.mock.calls.some(c => c.arguments[0] === 'Page.getFrameTree'))
})

test('nested widget: native contenteditable fill, press, hover, upload and drag', async t => {
  const { page, run, ref, state } = await fixture(
    t,
    `<iframe width=600 height=300 srcdoc="<iframe width=500 height=240></iframe>"
    onload="const inner=this.contentDocument.querySelector('iframe');inner.contentDocument.body.innerHTML=document.querySelector('template').innerHTML"></iframe>
    <template><div contenteditable=true aria-label="Note"></div><input type=file aria-label="File">
      <button draggable=true ondragstart="event.dataTransfer.setData('text/plain','x')">From</button>
      <button style="margin-left:100px" ondragover="event.preventDefault()" ondrop="this.dataset.drop=1"
        onmouseenter="this.dataset.hover=1">To</button></template>`,
  )
  const inner = defined(page.frames()[2])
  assert.equal((await run(`type ${ref('Note')} "Edited"`)).effect, 'changed')
  assert.equal((await run(`press ${ref('Note')} End`)).code, undefined)
  assert.equal(await inner.locator('[contenteditable]').textContent(), 'Edited')
  assert.match((await observe(state)).text, /textbox "Note".*value="Edited"/)
  assert.equal((await run(`hover ${ref('To')}`)).code, undefined)
  assert.equal(await inner.locator('[data-hover]').count(), 1)
  assert.equal((await run(`upload ${ref('File')} ${JSON.stringify(resolve('package.json'))}`)).code, undefined)
  assert.equal(await inner.locator('input').evaluate(el => (el as HTMLInputElement).files?.[0]?.name), 'package.json')
  assert.equal((await run(`drag ${ref('From')} ${ref('To')}`)).code, undefined)
  assert.equal(await inner.locator('[data-drop]').count(), 1)
})

test('OOPIF form and nested local editor: targeting, viewport clip, wheel and session lifetime', {
  timeout: 15000,
}, async t => {
  const origin = await serve(t, '')
  const remote = (
    await serve(
      t,
      `${form}
    <iframe srcdoc='<div contenteditable=true aria-label=Editor></div>'></iframe>
    <div style="height:1200px"></div>`,
    )
  ).replace('127.0.0.1', 'localhost')
  const { page, run, ref, state, nodes } = await fixture(
    t,
    `<input aria-label="Parent"><iframe style="display:block;margin:50px" width=600 height=300 src="${remote}/form?private-query"></iframe>`,
    origin,
  )
  const child = defined(page.frames()[1])
  const entry = defined(nodes.find(n => n.name === 'Name'))
  const cache = defined(state.tab.frames)
  const target = defined(cache.get(entry.frameId))
  assert.ok(target.session !== state.tab.session)
  const { targetInfo } = await target.session.send('Target.getTargetInfo')
  assert.equal(targetInfo.type, 'iframe')
  assert.equal(targetInfo.targetId, target.id)
  assert.equal(cache.get(defined(nodes.find(n => n.name === 'Editor')).frameId)?.session, target.session)
  const snapshot = await observe(state)
  assert.match(snapshot.text, /textbox "Name" \[frame=localhost\]/)
  assert.doesNotMatch(JSON.stringify(snapshot), /fixture-only|•|private-query/)
  assert.equal((await run(`type ${ref('Editor')} "Inside"`)).effect, 'changed')
  assert.equal(await defined(page.frames()[2]).locator('div').textContent(), 'Inside')
  assert.equal((await run(`type ${ref('Name')} "Lee"`)).effect, 'changed')
  assert.equal((await run(`select ${ref('Color')} "Blue"`)).effect, 'changed')
  assert.equal((await run(`click ${ref('Send')}`)).code, undefined)
  assert.equal(await child.locator('form').getAttribute('data-answer'), 'Lee:Blue')
  assert.equal(await page.locator('input').inputValue(), '')
  const peek = await run(`peek ${ref('Name')}`)
  assert.match(defined(peek.imageCrop), /^data:image\/jpeg;base64,\/9j\//)
  assert.deepEqual((peek.value as { clip: unknown }).clip, await child.locator('[name=person]').boundingBox())
  assert.equal((await run(`scroll ${ref('Name')} down 120`)).code, undefined)
  await child.waitForFunction(() => scrollY > 0, undefined, { timeout: 2000 })
  assert.equal(cache.get(entry.frameId), target)
  const closed = new Promise<void>(resolve => target.session.once('close', () => resolve()))
  await page.close()
  await closed
  assert.equal(cache.get(entry.frameId), undefined)
})

test('embedded ARIA widget: renderer swaps retire refs even when the frame survives', { timeout: 15000 }, async t => {
  const widget = `<div role=radio tabindex=0 aria-checked=false onclick="this.setAttribute('aria-checked','true')">Choice</div>`
  const origin = await serve(t, widget)
  const remote = (await serve(t, widget)).replace('127.0.0.1', 'localhost')
  const { page, run, ref, state } = await fixture(t, `<iframe src="${remote}/widget"></iframe>`, origin)
  const child = defined(page.frames()[1])
  const first = ref('Choice')
  assert.equal((await run(`click ${first}`)).effect, 'changed')
  assert.match((await observe(state)).text, /radio "Choice" \[frame=localhost\] \[checked=true\]/)
  let previous = first
  for (const url of [origin, remote]) {
    await page.locator('iframe').evaluate(
      (el, src) =>
        new Promise<void>(resolve => {
          el.addEventListener('load', () => resolve(), { once: true })
          el.setAttribute('src', src)
        }),
      `${url}/widget`,
    )
    const { nodes } = await observe(state)
    const next = defined(nodes.find(n => n.name === 'Choice'))
    assert.notEqual(next.ref, previous)
    assert.equal((await run(`click ${previous}`)).code, 'AMBIGUOUS_OR_MISSING')
    assert.equal(await child.getByRole('radio').isChecked(), false)
    assert.equal((await run(`click ${next.ref}`)).effect, 'changed')
    assert.equal(await child.getByRole('radio').isChecked(), true)
    previous = next.ref
  }
})

test('auto: Terra dispatches a complete line in Chromium while the Responses SSE stream is still open', async t => {
  const { page, state, ref } = await fixture(t, `<button onclick="this.dataset.clicked=event.isTrusted">Save</button>`)
  const live = liveProvider('auto', undefined, undefined, { OPENAI_API_KEY: 'fixture', PATH: '' })
  const body = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>()
  const send = async (event: object) => (await body.promise).enqueue(Buffer.from(`data: ${JSON.stringify(event)}\n\n`))
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    const request = JSON.parse(String(init.body))
    assert.equal(request.model, 'gpt-6.1-terra')
    assert.deepEqual(request.reasoning, { effort: 'none' })
    assert.equal(request.stream, true)
    if (request.previous_response_id === 'one') {
      assert.match(JSON.stringify(request.input), /Actions executed;/)
      return new Response(
        'data: {"type":"response.output_text.delta","delta":"done saved","sequence_number":1}\n\n' +
          'data: {"type":"response.completed","response":{"id":"two"}}\n\n',
      )
    }
    return new Response(
      new ReadableStream({
        start(controller) {
          body.resolve(controller)
        },
      }),
    )
  })
  const run = new StreamOperator(new Map([['test', state]]), live).run('Save', {
    agentId: 'test',
    assertOwner() {},
    signal: AbortSignal.timeout(5000),
  })
  await send({ type: 'response.output_text.delta', delta: 't1 cli', sequence_number: 1 })
  await send({ type: 'response.output_text.delta', delta: `ck ${ref('Save')}\n`, sequence_number: 2 })
  await page.locator('[data-clicked=true]').waitFor({ timeout: 4000 })
  await send({ type: 'response.output_text.delta', delta: 'done early', sequence_number: 3 })
  await send({ type: 'response.completed', response: { id: 'one' } })
  const result = await run
  assert.equal(result.summary, 'saved')
  assert.equal(result.metrics.turns, 2)
  assert.equal(result.metrics.invalidDslTurns, 0)
  assert.equal(result.metrics.commandsExecuted, 1)
})

test('a wide fixed header receives one trusted ref click and restores the viewport', async t => {
  const { page, run, ref } = await fixture(
    t,
    `<header style="position:fixed;left:0;top:0;width:1900px;height:60px">
      <a style="position:absolute;left:1600px" href="#offer"
        onclick="this.textContent += ':' + event.isTrusted">Offer</a>
    </header>`,
  )
  assert.equal(await page.evaluate(() => innerWidth), 1280)
  assert.equal((await page.locator('a').boundingBox())?.x, 1600)
  assert.equal((await run(`click ${ref('Offer')}`)).code, undefined)
  assert.equal(await page.locator('a').textContent(), 'Offer:true')
  assert.equal(await page.evaluate(() => location.hash), '#offer')
  assert.equal(await page.evaluate(() => innerWidth), 1280)
})

test('expanding for a fixed link preserves overlay interception and restores on failure', async t => {
  const { page, run, ref } = await fixture(
    t,
    `<a style="position:fixed;left:1600px" href="#blocked">Covered</a>
    <div style="position:fixed;inset:0;z-index:5"></div>`,
  )
  assert.equal((await run(`click ${ref('Covered')}`)).code, 'OCCLUDED_BY_OVERLAY')
  assert.deepEqual(await page.evaluate(() => [innerWidth, location.hash]), [1280, ''])
})

test('disabled and unreachable refs stay unclicked and trigger visual fallback', async t => {
  const { page, state, ref } = await fixture(
    t,
    `<button disabled style="position:fixed;left:1600px">Disabled</button>
    <a style="position:fixed;left:10000px" href="#parked">Parked</a>
    <script>document.addEventListener('click', () => document.body.dataset.clicked = 'yes')</script>`,
  )
  const live = new ScriptedLiveSession([
    [`t1 click ${ref('Disabled')}`],
    [`t1 click ${ref('Parked')}`],
    ['done checked'],
  ])
  const result = await new StreamOperator(new Map([['test', state]]), live).run('inspect', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.deepEqual(
    result.results.map(r => r.code),
    ['ACTION_TIMEOUT', 'OUT_OF_BOUNDS'],
  )
  assert.match(defined(live.observations[2]).text, /\[VISUAL FALLBACK t1\]/)
  assert.equal(await page.locator('body').getAttribute('data-clicked'), null)
})

test('trusted clicks reach the signed shadow node and associated labels of clipped toggles', async t => {
  const { page, run, ref } = await fixture(
    t,
    `
    <style>.tiny { position:absolute; opacity:0; width:1px; height:1px }</style>
    <button>Item</button><div id=host></div>
    <div role=dialog>
      <label><input type=checkbox class=tiny><span>Quick</span></label>
      <input type=radio id=r class=tiny><label for=r>Range</label>
      <div id=list style="height:60px;overflow:auto"><div style="height:500px"></div>
        <label><input type=checkbox>Later</label></div>
    </div>
    <script>
      host.attachShadow({mode:'open'}).innerHTML='<button aria-label="Shadow">Item</button>'
      document.addEventListener('click', e => document.body.dataset.trusted = String(e.isTrusted))
      host.addEventListener('click', () => document.body.dataset.shadow = 'yes')
    </script>`,
  )
  for (const name of ['Quick', 'Range', 'Later', 'Shadow']) {
    const result = await run(`click ${ref(name)}`)
    assert.equal(result.code, undefined, name)
    assert.equal(await page.locator('body').getAttribute('data-trusted'), 'true')
  }
  assert.equal(await page.locator('input:checked').count(), 3)
  assert.equal(await page.locator('body').getAttribute('data-shadow'), 'yes')
  assert.ok(await page.locator('#list').evaluate(el => el.scrollTop > 0))
})

test('scaled overview maps the decoded circle center to the exact CSS click point', async t => {
  const { page, run } = await fixture(
    t,
    `<button style="position:fixed;left:810px;top:410px;width:60px;height:60px;border:0;border-radius:50%;background:red"
    onclick="this.textContent=event.clientX+','+event.clientY"></button>`,
  )
  await page.setViewportSize({ width: 1280, height: 800 })
  const result = await run('peek')
  const clip = { x: 0, y: 0, width: 1280, height: 800 }
  assert.deepEqual(result.value, { viewport: page.viewportSize(), clip, imageScale: 0.75 })
  const center = await page.evaluate(
    async ({ image, clip }) => {
      const img = new Image()
      img.src = image
      await img.decode()
      const { width, height } = img
      const ctx = new OffscreenCanvas(width, height).getContext('2d')
      if (!ctx) throw new Error('Missing canvas context')
      ctx.drawImage(img, 0, 0)
      const data = ctx.getImageData(0, 0, width, height).data
      let x = 0,
        y = 0,
        count = 0
      for (let i = 0; i < width * height; i++) {
        if (Number(data[4 * i]) > 200 && Number(data[4 * i + 1]) < 60) {
          x += (i % width) + 0.5
          y += Math.floor(i / width) + 0.5
          count++
        }
      }
      return {
        width,
        height,
        x: Math.round(((x / count) * clip.width) / width),
        y: Math.round(((y / count) * clip.height) / height),
      }
    },
    { image: defined(result.imageCrop), clip },
  )
  assert.deepEqual(center, { width: 960, height: 600, x: 840, y: 440 })
  assert.equal((await run(`click_xy ${center.x} ${center.y}`)).code, undefined)
  assert.equal(await page.locator('button').textContent(), '840,440')
})

test('peek rulers align to viewport CSS pixels after scrolling and leave no DOM or epoch changes', async t => {
  const { page, state, run } = await fixture(
    t,
    '<body style="height:2000px;background:white"><script>scrollTo(0,735)</script>',
  )
  const { session } = state.tab
  await session.send('Emulation.setDeviceMetricsOverride', {
    ...defined(page.viewportSize()),
    deviceScaleFactor: 2,
    mobile: false,
  })
  assert.deepEqual(await page.evaluate(() => [devicePixelRatio, scrollY]), [2, 735])
  const original = await page.content()
  for (const [command, x, y, scale] of [
    ['peek', 0, 0, 0.75],
    ['peek_xy 137 83 240 190', 137, 83, 2],
  ] as const) {
    const result = await run(command)
    const pixels = await page.evaluate(
      async ({ image, x, y, scale }) => {
        const img = new Image()
        img.src = image
        await img.decode()
        const canvas = document.createElement('canvas')
        canvas.width = img.width
        canvas.height = img.height
        const ctx = canvas.getContext('2d')
        if (!ctx) throw new Error('Missing canvas context')
        ctx.drawImage(img, 0, 0)
        const ink = (left: number, top: number, w = 1, h = 1) => {
          const data = ctx.getImageData(
            (left - x) * scale,
            (top - y) * scale,
            Math.ceil(w * scale),
            Math.ceil(h * scale),
          ).data
          return data.filter((v, i) => i % 4 === 0 && v < 210).length
        }
        return {
          vertical: ink(200, 130),
          horizontal: ink(230, 200),
          clear: ink(230, 130),
          half: ink(250, 130),
          topLabel: ink(204, y + 2, 22, 13),
          leftLabel: ink(x + 4, 185, 22, 13),
        }
      },
      { image: defined(result.imageCrop), x, y, scale },
    )
    assert.ok(pixels.vertical && pixels.horizontal && !pixels.clear, JSON.stringify(pixels))
    assert.equal(!!pixels.half, scale === 2)
    assert.ok(pixels.topLabel > 20 && pixels.leftLabel > 20, JSON.stringify(pixels))
    assert.equal(await page.content(), original)
    assert.equal(state.watcher.epoch, 1)
  }
  const send = session.send.bind(session)
  t.mock.method(session, 'send', async (method: string) => {
    if (method !== 'Page.captureScreenshot') return send(method as 'Page.getLayoutMetrics')
    const overlay = page.locator('[id^=skydive-grid-]')
    assert.equal(await overlay.count(), 0)
    throw new Error('capture failed')
  })
  await assert.rejects(run('peek'), /capture failed/)
  assert.equal(await page.content(), original)
  assert.equal(state.watcher.epoch, 1)
})

async function assertRuledViewport(page: TabPage['page'], observation: { image?: string; text: string }) {
  const { width, height } = defined(page.viewportSize())
  assert.ok(observation.text.includes(`[PEEK t1 viewport=${width}x${height} clip=0,0,${width},${height}]`))
  assert.match(defined(observation.image), /^data:image\/jpeg;base64,\/9j\//)
  const grid = await page.evaluate(async image => {
    const img = new Image()
    img.src = image
    await img.decode()
    const ctx = document.createElement('canvas').getContext('2d')
    if (!ctx) throw new Error('Missing canvas context')
    ctx.drawImage(img, 0, 0)
    return [200, 230].map(
      x => ctx.getImageData((x * img.width) / innerWidth, (130 * img.height) / innerHeight, 1, 1).data[0],
    )
  }, defined(observation.image))
  assert.ok(defined(grid[0]) < 210 && defined(grid[1]) > 240)
  assert.equal(await page.locator('[id^=skydive-grid-]').count(), 0)
}

test('no AX controls: turn one automatically shows a ruled viewport for a closed shadow div without canvas', async t => {
  const { page, state } = await fixture(
    t,
    `<div id=host></div><script>
    const root = host.attachShadow({mode:'closed'})
    root.innerHTML = '<div style="width:100px;height:50px;background:red">Start</div>'
    root.firstChild.onclick = () => host.dataset.clicked = 'yes'
  </script>`,
  )
  const ax = await observe(state)
  assert.equal(ax.interactive, 0)
  assert.equal(ax.hasCanvas, false)
  const live = new ScriptedLiveSession([['t1 click_xy 30 25'], ['t1 check_layout'], ['done verified']])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('start', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(run.summary, 'verified')
  assert.equal(await page.locator('#host').getAttribute('data-clicked'), 'yes')
  await assertRuledViewport(page, defined(live.observations[0]))
  assert.equal(live.observations.filter(o => o.image).length, 1)
})

test('AX changes reset stalls; unchanged hover and click escalate on the following turn', async t => {
  const { page, state, ref } = await fixture(t, '<button>Item</button><input aria-label="Name">')
  const live = new ScriptedLiveSession([
    ['t1 click e999'],
    [`t1 type ${ref('Name')} "new"`],
    [`t1 hover ${ref('Item')}`],
    [`t1 click ${ref('Item')}`],
    ['done verified'],
  ])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('inspect', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.deepEqual(
    run.results.map(r => r.code ?? r.effect),
    ['AMBIGUOUS_OR_MISSING', 'changed', 'unchanged', 'unchanged'],
  )
  assert.deepEqual(
    live.observations.map(o => !!o.image),
    [false, false, false, false, true],
  )
  assert.match(
    defined(live.observations[4]).text,
    /\[VISUAL FALLBACK t1\] AX interaction stalled; inspect the ruled screenshot and use click_xy\/type_text\/drag_xy\/scroll_xy\/peek_xy\./,
  )
  await assertRuledViewport(page, defined(live.observations[4]))
})

test('two failed refs trigger a ruled screenshot before the empty-turn limit', async t => {
  const { page, state } = await fixture(t, '<button>Item</button>')
  const live = new ScriptedLiveSession([['t1 click e999'], ['t1 select e998 "x"'], ['done verified']])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('inspect', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(run.summary, 'verified')
  assert.deepEqual(
    run.results.map(r => r.code),
    ['AMBIGUOUS_OR_MISSING', 'AMBIGUOUS_OR_MISSING'],
  )
  assert.match(defined(live.observations[2]).text, /\[VISUAL FALLBACK t1\]/)
  await assertRuledViewport(page, defined(live.observations[2]))
})

test('reload resets AX stalls and a new document at the same URL gets its own visual check', async t => {
  const origin = await serve(t, '<button>Item</button>')
  const { state } = await fixture(t, '<button>Item</button>', origin)
  const live = new ScriptedLiveSession([
    ['t1 click e999'],
    ['t1 reload'],
    ['t1 click e999'],
    ['t1 eval document.body.innerHTML = "<div>First</div>"'],
    ['t1 reload'],
    ['t1 eval document.body.innerHTML = "<div>Second</div>"'],
    ['done verified'],
  ])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('inspect', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(run.summary, 'verified')
  assert.deepEqual(
    live.observations.map(o => !!o.image),
    [false, false, false, false, true, false, true],
  )
  for (const o of live.observations) assert.doesNotMatch(o.text, /\[VISUAL FALLBACK/)
})

test('streamed eval keeps declarations, semicolons and method chains in one browser evaluation', async t => {
  const { state } = await fixture(t, '<button>One</button><button>Two</button>')
  const live = new ScriptedLiveSession([
    [
      't1 eval const items = [...document.querySelectorAll("button")];\n',
      'items.map(el => el.innerText)\n  .join(";");\nt1 eval 2 + 3;\nThese are the results.',
    ],
    ['done checked'],
  ])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('inspect', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(run.metrics.invalidDslTurns, 0)
  assert.deepEqual(
    run.results.map(r => r.value),
    ['One;Two', 5],
  )
})

test('scroll past a tall table in a nested pane and re-check headings without replaying eval', async t => {
  const { page, state } = await fixture(
    t,
    `<button>Top</button><main style="height:480px;overflow:auto">
    <table style="height:1600px"><tr><td>Data</td></tr></table>
    <h2>Results</h2><div style="height:400px"></div><h2>Later</h2></main>`,
  )
  const live = new ScriptedLiveSession([
    [
      't1 eval (() => {\n  const titles = [...document.querySelectorAll("h2")];\n',
      '  return titles.filter(h => h.getBoundingClientRect().top < innerHeight).map(h => h.innerText);\n})();\n',
    ],
    ['t1 scroll down 700'],
    ['t1 scroll_xy 200 250 down 700'],
    ['done Results'],
  ])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('find visible headings', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(run.metrics.invalidDslTurns, 0)
  const maxScroll = await page.locator('main').evaluate(el => el.scrollHeight - el.clientHeight)
  assert.deepEqual(
    run.results.map(r => r.value),
    [
      [],
      { scrolled: { x: 0, y: 700, maxScroll }, visibleHeadings: [] },
      { scrolled: { x: 0, y: 1400, maxScroll }, visibleHeadings: ['Results'] },
    ],
  )
  assert.match(defined(live.observations[0]).text, /scroll down and re-check/)
  assert.match(defined(live.observations[1]).text, /eval -> \[\]/)
  assert.match(defined(live.observations[3]).text, /visibleHeadings":\["Results"\]/)
  assert.equal(await page.evaluate(() => scrollY), 0)
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 1400)
})

test('scroll_xy waits for delayed wheel movement without adding a fallback delta', async t => {
  const { page, run } = await fixture(
    t,
    `<main id="pane" style="height:120px;overflow:auto"><div style="height:900px"></div></main>
    <script>
      pane.addEventListener('wheel', event => {
        event.preventDefault()
        setTimeout(() => pane.scrollTop += 75, 100)
      }, {passive:false})
    </script>`,
  )
  const result = await run('scroll_xy 100 50 down 200')
  assert.equal(result.effect, 'changed')
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 75)
})

test('scroll_xy respects wheel handler movement and falls back only with horizontal room', async t => {
  const { page, run } = await fixture(
    t,
    `<main id="pane" style="width:250px;height:120px;overflow:auto">
    <div style="width:750px;height:80px"></div></main>
    <script>
      let first = true
      pane.addEventListener('wheel', event => {
        event.preventDefault()
        if (first) pane.scrollLeft = 75
        first = false
      }, {passive:false})
    </script>`,
  )
  for (const [direction, x, effect] of [
    ['right', 75, 'changed'],
    ['right', 175, 'changed'],
    ['left', 75, 'changed'],
    ['left', 0, 'changed'],
    ['left', 0, 'unchanged'],
  ] as const) {
    const result = await run(`scroll_xy 100 50 ${direction} 100`)
    assert.equal(result.effect, effect)
    assert.equal(result.value, undefined)
    assert.equal(await page.locator('main').evaluate(el => el.scrollLeft), x)
  }
})

test('a wheel that moves the window does not also scroll the pane', async t => {
  const { page, state } = await fixture(
    t,
    `<!doctype html><body style="margin:0;height:200vh">
    <main style="position:fixed;inset:0;overflow:auto"><button>Top</button><div style="height:200vh"></div></main>
    <script>
      document.querySelector('main').addEventListener('wheel', event => {
        event.preventDefault()
        window.scrollBy(0, 80)
      }, {passive:false})
    </script>`,
  )
  const live = new ScriptedLiveSession([['t1 scroll down 200'], ['done checked']])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('scroll', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(await page.locator('main').evaluate(el => el.scrollTop), 0)
  assert.equal(run.results[0]?.effect, 'changed')
  assert.deepEqual(run.results[0]?.value, {
    scrolled: { x: 0, y: 80, maxScroll: defined(page.viewportSize()).height },
    visibleHeadings: [],
  })
})

test('closed shadow input and button work by viewport crop, focus typing and trusted clicks', async t => {
  const { page, run } = await fixture(
    t,
    `<div id="host"></div>
    <script>
      const root = host.attachShadow({mode:'closed'})
      root.innerHTML = '<input style="position:absolute;left:20px;top:20px;width:150px;height:30px">' +
        '<button style="position:absolute;left:200px;top:20px;height:30px">Save</button>'
      root.querySelector('button').onclick = e => {
        if (e.isTrusted) host.dataset.saved = root.querySelector('input').value
      }
    </script>`,
  )
  assert.equal(await page.locator('input').count(), 0)
  const crop = await run('peek_xy 10 10 260 60')
  assert.match(defined(crop.imageCrop), /^data:image\/jpeg;base64,\/9j\//)
  assert.deepEqual(crop.value, { viewport: page.viewportSize(), clip: { x: 10, y: 10, width: 260, height: 60 } })
  for (const line of ['click_xy 50 35', 'type_text "secret-free"', 'click_xy 215 35']) {
    assert.equal((await run(line)).code, undefined)
  }
  assert.equal(await page.locator('#host').getAttribute('data-saved'), 'secret-free')
})

test('type_text inserts at the caret in textareas and contenteditable, including Unicode', async t => {
  const { page, run } = await fixture(t, '<textarea>ab</textarea><div contenteditable>ab</div>')
  for (const selector of ['textarea', 'div']) {
    await page.locator(selector).focus()
    await run('press Home')
    await run('press ArrowRight')
    assert.equal((await run('type_text "λ🙂"')).code, undefined)
    assert.equal(
      await page.locator(selector).evaluate(el => (el instanceof HTMLTextAreaElement ? el.value : el.textContent)),
      'aλ🙂b',
    )
  }
})

test('DOM: a matching definition is available on demand without sending pixels or changing the baseline', async t => {
  const { state } = await fixture(
    t,
    `<button>Search</button><a href="#"></a><dl><dt>Example</dt><dd>Read <b>this</b> entry.</dd></dl>`,
  )
  const live = new ScriptedLiveSession([['t1 snapshot Example'], ['done verified']])
  await new StreamOperator(new Map([['test', state]]), live).run('read', { agentId: 'test', assertOwner() {} })
  assert.equal(live.observations.length, 2)
  assert.ok(live.observations.every(o => !o.image))
  assert.doesNotMatch(defined(live.observations[0]).text, /Read this entry/)
  assert.match(defined(live.observations[1]).text, /Example: Read this entry\..*\n.*\(no change\)/s)
})

test('a named iframe button and its changed paragraph complete in two text observations', async t => {
  // document.write inherits the writer's URL in Page.getFrameTree, while
  // Playwright can still report about:blank alongside unrelated blank frames.
  const { state, ref } = await fixture(
    t,
    `<iframe width=700 height=500></iframe><iframe hidden></iframe><iframe hidden></iframe>
    <script>
      const doc=document.querySelector('iframe').contentDocument
      doc.open();doc.write('<p>Before</p><button onclick="document.querySelector(\\'p\\').textContent=\\'After\\'">Change</button>');doc.close()
    </script>`,
    await serve(t, ''),
  )
  const live = new ScriptedLiveSession([[`t1 click ${ref('Change')}`], ['done After']])
  const result = await new StreamOperator(new Map([['test', state]]), live).run('Click Change', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(result.metrics.commandsExecuted, 1)
  assert.equal(live.observations.length, 2)
  assert.match(defined(live.observations[1]).text, /paragraph "After"/)
  assert.ok(live.observations.every(o => !o.image))
})

test('Large cross-origin and SVG panels get a first frame beside named AX controls', async t => {
  const child = (await serve(t, '<button>Go</button>')).replace('127.0.0.1', 'localhost')
  const origin = await serve(t, '')
  for (const panel of [
    `<iframe width=700 height=500 src="${child}"></iframe>`,
    `<svg width="700" height="500"><path d="M0 0 L40 40"/></svg>`,
  ]) {
    const { state } = await fixture(t, `<button>Menu</button>${panel}`, origin)
    const live = new ScriptedLiveSession([['done verified']])
    await new StreamOperator(new Map([['test', state]]), live).run('inspect', { agentId: 'test', assertOwner() {} })
    assert.match(defined(live.observations[0]).text, /button "Menu".*\[PEEK t1 viewport=/s)
    assert.match(defined(live.observations[0]?.image), /^data:image\/jpeg;/)
  }
})

test('Canvas with controls: one frame per changed coordinate batch, identical pixels suppressed', async t => {
  const { state } = await fixture(
    t,
    `<canvas width=240 height=180></canvas><button>Menu</button>
    <script>
      const canvas=document.querySelector('canvas'), ctx=canvas.getContext('2d')
      canvas.onmousemove=e=>{ctx.fillStyle=e.buttons?'red':'blue';ctx.fillRect(e.offsetX,e.offsetY,8,8)}
      canvas.onclick=()=>{ctx.fillStyle='green';ctx.fillRect(0,0,20,20)}
      canvas.ondblclick=()=>{ctx.fillStyle='orange';ctx.fillRect(0,0,20,20)}
    </script>`,
  )
  const live = new ScriptedLiveSession(
    ['hover_xy 60 60', 'hover_xy 60 60', 'click_xy 60 60', 'dblclick_xy 60 60', 'drag_xy 60 60 120 120']
      .map(cmd => [`t1 ${cmd}`])
      .concat([['done verified']]),
  )
  const run = await new StreamOperator(new Map([['test', state]]), live).run('draw', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.ok(run.results.every(r => !r.code))
  assert.deepEqual(
    live.observations.map(o => !!o.image),
    [true, true, false, true, true, true],
  )
  assert.equal(new Set(live.observations.map(o => o.image)).size, 6)
})

test('Responses WS: nested cross-origin editor and canvas share one stream with one ruled JPEG per visual turn', async t => {
  const origin = await serve(t, '')
  const child = (
    await serve(t, `<iframe srcdoc='<input aria-label=Editor><input type=file aria-label=File>'></iframe>`)
  ).replace('127.0.0.1', 'localhost')
  const form = await fixture(t, `<iframe src="${child}"></iframe>`, origin)
  const art = await fixture(
    t,
    `<canvas aria-label="Chart" width="300" height="200" ondblclick="this.dataset.ok=1;this.style.background='red'"></canvas>`,
    undefined,
    'art',
  )
  const tabs = new Map([form.state, art.state].map(state => [state.tab.tabId, state]))
  const mock = await responsesFixture(t, (_request, _send, id) => {
    if (id !== 'r1') return 'done verified'
    return [
      `t1 type ${form.ref('Editor')} "Edited"`,
      't2 hover_xy 30 30',
      `t1 upload ${form.ref('File')} ${JSON.stringify(resolve('package.json'))}`,
      't2 click_xy 32 32',
      't2 dblclick_xy 40 40',
      't2 drag_xy 45 45 70 70',
      't2 scroll_xy 80 80 down 100',
    ].join('\n')
  })
  const run = await new StreamOperator(tabs, mock.ws).run('edit', { agentId: 'test', assertOwner() {} })
  assert.equal(run.summary, 'verified')
  assert.equal(run.metrics.commandsExecuted, 7)
  assert.ok(run.results.every(r => !r.code))
  const inner = defined(form.page.frames()[2])
  assert.equal(await inner.locator('[aria-label=Editor]').inputValue(), 'Edited')
  assert.equal(
    await inner.locator('[type=file]').evaluate(el => (el as HTMLInputElement).files?.[0]?.name),
    'package.json',
  )
  assert.equal(await art.page.locator('canvas').getAttribute('data-ok'), '1')
  const wire = JSON.stringify(mock.requests)
  assert.match(wire.match(/PEEK t2 [^\]]+/)?.[0] ?? '', /viewport=.*clip=8,8,300,200/)
  assert.deepEqual(
    mock.requests.map(r => JSON.stringify(r).match(/data:image\/jpeg;base64,\/9j\//g)?.length),
    [1, 1],
  )
  assert.doesNotMatch(wire, /PEEK t1 viewport=/)
  assert.match(JSON.stringify(mock.requests[1]), /~ e\d+ textbox.*Edited/)
})

test('WebGL canvas: zoomed scrolled crop and trusted pointer, wheel, drag and keyboard events', async t => {
  const { page, run } = await fixture(
    t,
    `
    <body style="height:2000px"><canvas id="art" tabindex=0 width=300 height=200
      style="position:absolute;left:100px;top:900px"></canvas>
    <script>
      const gl = art.getContext('webgl', {preserveDrawingBuffer:true})
      gl.clearColor(0,0,1,1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      gl.enable(gl.SCISSOR_TEST)
      gl.scissor(0,0,100,200)
      gl.clearColor(0,1,0,1)
      gl.clear(gl.COLOR_BUFFER_BIT)
      window.events = []
      for (const type of ['mousemove','mousedown','mouseup','click','wheel','keydown','keypress','keyup']) {
        art.addEventListener(type, e => {
          if (e.type === 'wheel') e.preventDefault()
          if (e.isTrusted) events.push(e.key ? [type,e.key] : [type,e.clientX,e.clientY,
            ...(type === 'wheel' ? [e.deltaX,e.deltaY] : [e.buttons,e.detail])])
        })
      }
      scrollTo(0,800)
    </script>`,
  )
  const crop = await run('peek_xy 150 120 100 60')
  assert.deepEqual(crop.value, { viewport: page.viewportSize(), clip: { x: 150, y: 120, width: 100, height: 60 } })
  const pixels = await page.evaluate(async src => {
    const img = new Image()
    img.src = src
    await img.decode()
    const ctx = document.createElement('canvas').getContext('2d')
    if (!ctx) throw new Error('Missing canvas context')
    ctx.drawImage(img, 0, 0)
    return [
      img.width,
      img.height,
      Number(ctx.getImageData(80, 80, 1, 1).data[1]) > 240,
      Number(ctx.getImageData(120, 80, 1, 1).data[2]) > 240,
    ]
  }, defined(crop.imageCrop))
  assert.deepEqual(pixels, [200, 120, true, true])
  const events = () => page.evaluate('events.splice(0)')
  await run('hover_xy 141 158')
  assert.deepEqual(await events(), [['mousemove', 141, 158, 0, 0]])
  for (const [mode, counts] of [
    ['', [1]],
    [' triple', [1, 2, 3]],
  ] as const) {
    await run(`click_xy 170 160${mode}`)
    assert.deepEqual(await events(), [
      ['mousemove', 170, 160, 0, 0],
      ...counts.flatMap(n => [
        ['mousedown', 170, 160, 1, n],
        ['mouseup', 170, 160, 0, n],
        ['click', 170, 160, 0, n],
      ]),
    ])
  }
  await run('type_text "ab"')
  assert.deepEqual(
    await events(),
    ['a', 'b'].flatMap(key => [
      ['keydown', key],
      ['keypress', key],
      ['keyup', key],
    ]),
  )
  await run('scroll_xy 243 155 left 125')
  await page.waitForFunction('events.length', undefined, { timeout: 2000 })
  assert.deepEqual(await events(), [['wheel', 243, 155, -125, 0]])
  await run('drag_xy 160 140 240 220')
  assert.deepEqual(await events(), [
    ['mousemove', 160, 140, 0, 0],
    ['mousedown', 160, 140, 1, 1],
    ...Array.from({ length: 8 }, (_, i) => ['mousemove', 170 + 10 * i, 150 + 10 * i, 1, 0]),
    ['mouseup', 240, 220, 0, 1],
    ['click', 240, 220, 0, 1],
  ])
})

test('eval awaits expressions and async scripts once, retaining JSON results and the byte cap', async t => {
  const { run } = await fixture(t, '<main></main>')
  assert.equal((await run('eval await Promise.resolve("ok")')).value, 'ok')
  assert.equal((await run('eval await (async () => 42)();')).value, 42)
  assert.equal((await run('eval Promise.resolve(await Promise.resolve(10))')).value, 10)
  assert.equal((await run('eval (await Promise.resolve(21)) * 2')).value, 42)
  assert.deepEqual((await run('eval const a = await Promise.resolve(3); ({a})')).value, { a: 3 })
  assert.equal((await run('eval await Promise.resolve(1); Promise.resolve(42)')).value, 42)
  assert.deepEqual((await run('eval (async () => ({a: await Promise.resolve(7)}))()')).value, { a: 7 })
  assert.equal((await run('eval await Promise.resolve("x".repeat(16383))')).code, 'EVAL_RESULT_TOO_LARGE')
  await assert.rejects(run('eval await Promise.reject(new Error("rejected"))'), /rejected/)
  await assert.rejects(
    run('eval window.attempts = (window.attempts || 0) + 1; throw new SyntaxError("await")'),
    /SyntaxError/,
  )
  assert.equal((await run('eval window.attempts')).value, 1)
})

test('native fill, press, hover, select by label or value and file input use the pinned node', async t => {
  const { page, run, ref } = await fixture(
    t,
    `
    <input aria-label="Text"><div role=textbox contenteditable aria-label="Editor"></div>
    <select aria-label="Color"><option value="r">Red</option><option value="b">Blue</option>
    <option value="a">Same</option><option value="c">Same</option></select>
    <input type=file aria-label="File"><button onmouseenter="this.dataset.entered='yes'">Menu</button>`,
  )
  for (const field of ['Text', 'Editor']) {
    const line = `type ${ref(field)} "Sample"`
    assert.equal((await run(line)).effect, 'changed')
    assert.equal((await run(line)).effect, 'unchanged')
  }
  assert.equal((await run(`press ${ref('Text')} End`)).code, undefined)
  assert.equal(await page.locator('input:first-child').evaluate(el => el === document.activeElement), true)
  assert.equal((await run(`hover ${ref('Menu')}`)).code, undefined)
  assert.equal(await page.locator('button').getAttribute('data-entered'), 'yes')
  const select = `select ${ref('Color')}`
  for (const text of ['Blue', 'r']) assert.equal((await run(`${select} "${text}"`)).effect, 'changed')
  const upload = `upload ${ref('File')} ${JSON.stringify(resolve('package.json'))}`
  assert.equal((await run(upload)).code, undefined)
  assert.equal(
    await page.locator('[type=file]').evaluate(el => (el as HTMLInputElement).files?.[0]?.name),
    'package.json',
  )
})

test('cloning a pinned button during a retry never transfers the click', async t => {
  const { page, ref, run } = await fixture(
    t,
    `
    <button disabled onclick="document.body.dataset.clicked='yes'">Original</button>
    <script>
      const button = document.querySelector('button')
      new MutationObserver(() => {
        const copy = button.cloneNode(true)
        copy.disabled = false
        button.replaceWith(copy)
      }).observe(button, { attributes: true, attributeFilter: ['data-skydive-pin'] })
    </script>`,
  )
  const result = await run(`click ${ref('Original')}`)
  assert.equal(result.code, 'AMBIGUOUS_OR_MISSING')
  assert.match(defined(result.hint), /candidate: e\d+.*do not repeat/)
  assert.equal(await page.locator('body').getAttribute('data-clicked'), null)
})

test('retired refs recover only matching landmarks and distinguish stale alternatives', async t => {
  const { page, state, ref, run } = await fixture(
    t,
    '<main><button>Save</button></main><nav><button>Save</button></nav>',
  )
  const old = ref('Save')
  await page.locator('main').evaluate(el => {
    el.innerHTML = '<button>Save</button><button>Save</button>'
  })
  const current = await observe(state)
  const ids = current.nodes.filter(n => n.name === 'Save' && n.landmark === 'main').map(n => n.ref)
  assert.equal(ids.length, 2)
  assert.equal(state.registry.get(old), undefined)
  const missing = await run(`click ${old}`)
  assert.ok(missing.hint?.includes(`multiple candidates: ${ids.join(', ')}.`))
  const command = parseLine(`t1@v99 click ${old}`)
  assert.ok('tab' in command)
  const router = new TabRouter(new Map([['test', state]]), { agentId: 'test', assertOwner() {} })
  const stale = await router.enqueue(command)
  assert.equal(stale.code, 'STALE_EPOCH')
  assert.equal(stale.hint, missing.hint)
})

test('custom dropdown and invalid peek targets explain the next DSL action', async t => {
  const { run, ref } = await fixture(t, '<button role=combobox aria-label=Color></button><div hidden></div>')
  const result = await run(`select ${ref('Color')} "Blue"`)
  assert.equal(result.code, 'CUSTOM_DROPDOWN')
  assert.match(defined(result.hint), /click.*click.*option/)
  for (const cmd of ['peek .absent', 'peek [hidden]', 'peek_xy 9999 0 32 32']) {
    const failure = await run(cmd)
    assert.equal(failure.code, 'INVALID_PEEK_TARGET')
    assert.match(defined(failure.hint), /peek for the full viewport.*peek_xy 0 0 320 240/)
  }
})

test('stationary wheel suggests a reachable inner pane and leaves it untouched', async t => {
  const { page, state, run } = await fixture(
    t,
    '<aside style="height:180px;width:240px;overflow:auto"><div style="height:900px"></div></aside>',
  )
  const live = new ScriptedLiveSession([['t1 scroll down 180'], ['done checked']])
  await new StreamOperator(new Map([['test', state]]), live).run('inspect', { agentId: 'test', assertOwner() {} })
  const command = defined(defined(live.observations[1]).text.match(/scroll_xy \d+ \d+ down 180/)?.[0])
  assert.equal(await page.locator('aside').evaluate(el => el.scrollTop), 0)
  assert.equal((await run(command)).effect, 'changed')
  assert.equal(await page.locator('aside').evaluate(el => el.scrollTop), 180)
})

test('blocked clicks distinguish sticky navigation, loading masks and consent banners', async t => {
  await Promise.all(
    [
      ['sticky_header', '<header style="position:fixed;top:0;width:100%;height:80px"></header>'],
      ['loading_mask', '<section style="position:fixed;inset:0"><div role=progressbar></div></section>'],
      ['banner_overlay', '<div class=cookie-consent style="position:fixed;inset:0"></div>'],
      ['no_box', '', 'display:none'],
      ['not_visible', '', 'visibility:hidden'],
    ].map(async ([reason, html, style]) => {
      const { run, ref, page } = await fixture(t, `<button>Covered</button>${html}`)
      if (style) await page.locator('button').evaluate((el, style) => el.setAttribute('style', style), style)
      const result = await run(`click ${ref('Covered')}`)
      assert.equal(result.code, 'OCCLUDED_BY_OVERLAY')
      assert.ok(result.hint?.startsWith(`${reason}:`), result.hint)
    }),
  )
})

test('dragTo pins both endpoints and releases both pins', async t => {
  const { page, run, ref } = await fixture(
    t,
    `
    <button draggable=true ondragstart="event.dataTransfer.setData('text/plain','item')">Source</button>
    <button style="margin-left:200px" ondragover="event.preventDefault()" ondrop="this.dataset.drop='yes'">Destination</button>`,
  )
  assert.equal((await run(`drag ${ref('Source')} ${ref('Destination')}`)).code, undefined)
  assert.equal(await page.locator('[data-drop=yes]').count(), 1)
})

test('real modal intercepts clicks on a button and a hidden checkbox label', async t => {
  const { page, ref, state } = await fixture(
    t,
    `
    <main><button>Background</button><label><input type=checkbox style="opacity:0;width:1px">Toggle</label>
    </main>
    <div role=dialog aria-modal=true style="position:fixed;inset:0;background:white;z-index:5">Overlay</div>
    <script>for (const type of ['click','input','change','pointerdown'])
      document.querySelector('main').addEventListener(type, () => document.body.dataset.misclick='yes')</script>`,
  )
  const live = new ScriptedLiveSession([
    [`t1 click ${ref('Background')}`],
    [`t1 click ${ref('Toggle')}`],
    ['done checked'],
  ])
  const run = await new StreamOperator(new Map([[state.tab.tabId, state]]), live).run('inspect', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.deepEqual(
    run.results.map(r => r.code),
    ['OCCLUDED_BY_OVERLAY', 'OCCLUDED_BY_OVERLAY'],
  )
  assert.match(defined(live.observations[2]).text, /\[VISUAL FALLBACK t1\]/)
  assert.match(defined(live.observations[1]).text, /OCCLUDED_BY_OVERLAY: modal_dialog/)
  await assertRuledViewport(page, defined(live.observations[2]))
  assert.equal(await page.locator('[data-skydive-pin]').count(), 0)
  assert.equal(await page.locator('body').getAttribute('data-misclick'), null)
})

test('Chromium password AX values stay masked without hiding ordinary textboxes', async t => {
  const { state, nodes } = await fixture(
    t,
    `<input type=password aria-label="Login" value="fixture-only">
    <input aria-label="Password hint" value="normal text">`,
  )
  assert.equal(nodes.find(n => n.name === 'Login')?.value, undefined)
  assert.equal(nodes.find(n => n.name === 'Password hint')?.value, 'normal text')
  assert.doesNotMatch(JSON.stringify(await observe(state)), /fixture-only|•/)
})

test('opening a dialog during a streamed wait preserves the queued click', async t => {
  const { page, state, ref } = await fixture(
    t,
    `<button onclick="setTimeout(() => {
    document.querySelector('dialog').show()
    document.querySelector('#target').textContent = 'Hydrated'
  }, 20)">Start</button><button id=target onclick="this.dataset.clicked=1">Pending</button><dialog>Ready</dialog>`,
  )
  const live = new ScriptedLiveSession([
    [`t1 click ${ref('Start')}\nt1 wait dialog[open]\nt1 click ${ref('Pending')}\n`],
    ['done clicked'],
  ])
  const result = await new StreamOperator(new Map([['test', state]]), live).run('click', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(result.metrics.replanAborts, 0)
  assert.equal(result.metrics.commandsExecuted, 3)
  assert.equal(state.watcher.epoch, 1)
  assert.equal(await page.locator('#target').getAttribute('data-clicked'), '1')
})

test('dialog, dropdown, toast and async label updates preserve refs until the top URL changes', async t => {
  const { state, page, ref, run } = await fixture(t, '<button onclick="this.dataset.clicked=1">Delete</button>')
  await page.evaluate(async () => {
    document.body.insertAdjacentHTML(
      'beforeend',
      '<dialog open></dialog><div role=menu></div><div role=status>Saved</div>',
    )
    await new Promise(resolve => setTimeout(resolve, 10))
    const button = document.querySelector('button')
    if (!button) throw new Error('Missing button')
    button.textContent = 'Confirm'
  })
  const button = ref('Delete')
  assert.equal((await observe(state)).nodes.find(n => n.name === 'Confirm')?.ref, button)
  assert.equal((await run(`click ${button}`)).code, undefined)
  assert.equal(await page.locator('button').getAttribute('data-clicked'), '1')
  await page.goto('about:blank#next')
  assert.equal(state.watcher.epoch, 2)
  assert.equal((await run(`click ${button}`)).code, 'STALE_EPOCH')
})
