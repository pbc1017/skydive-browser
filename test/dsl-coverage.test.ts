import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs, { realpathSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import sharp from 'sharp'
import type { TabPage } from '../src/broker/cdp.ts'
import { LineParser, parseLine } from '../src/engine/dsl-parser.ts'
import { BeforeSendError, ScriptedLiveSession } from '../src/engine/live-session.ts'
import { StreamOperator } from '../src/engine/stream-operator.ts'
import { compactResults, type Observation, observe, type RouterOptions, TabRouter } from '../src/engine/tab-router.ts'
import { EpochWatcher } from '../src/guard/epoch-watcher.ts'
import { RefRegistry } from '../src/observation/ref-registry.ts'
import { defined } from './defined.ts'

function command(line: string) {
  const cmd = parseLine(`t1 ${line}`)
  assert.ok('tab' in cmd)
  return cmd
}

test('parser: epochs, JSON escapes, defaults, clamping and fractional CSS pixels', () => {
  const parser = new LineParser()
  assert.deepEqual([...parser.push('t1@v7 select e12 "a\\')], [])
  assert.deepEqual(
    [...parser.push('"b"\nt1@v7 upload e1 "/a b"\n')],
    [
      { tab: 't1', epoch: 7, action: 'select', ref: 'e12', value: 'a"b' },
      { tab: 't1', epoch: 7, action: 'upload', ref: 'e1', path: '/a b' },
    ],
  )
  const base = { tab: 't1', epoch: undefined }
  assert.deepEqual(command('dialog accept'), { ...base, action: 'dialog', accept: true })
  assert.deepEqual(command('dialog dismiss'), { ...base, action: 'dialog', accept: false })
  assert.deepEqual(parseLine('t1@v3 dialog accept "A\\n\\"da"'), {
    ...base,
    epoch: 3,
    action: 'dialog',
    accept: true,
    promptText: 'A\n"da',
  })
  assert.deepEqual(command('wait_download'), { ...base, action: 'wait_download', ms: 10000 })
  for (const ms of [500, 30000])
    assert.deepEqual(command(`wait_download ${ms}`), { ...base, action: 'wait_download', ms })
  for (const action of ['back', 'forward', 'reload']) assert.deepEqual(command(action), { ...base, action })
  assert.deepEqual(parseLine('t1@v3 hover e9'), { ...base, epoch: 3, action: 'hover', ref: 'e9' })
  assert.deepEqual(command('scroll up'), { ...base, action: 'scroll', direction: 'up', ref: undefined, px: 500 })
  assert.deepEqual(parseLine('t1@v3 scroll e9 right 1'), {
    ...base,
    epoch: 3,
    action: 'scroll',
    ref: 'e9',
    direction: 'right',
    px: 50,
  })
  assert.deepEqual(command('click_xy 0 5.5'), { ...base, action: 'click_xy', x: 0, y: 5.5, button: 'left' })
  assert.deepEqual(parseLine('t1@v3 type_text "a\\n\\"b"'), { ...base, epoch: 3, action: 'type_text', text: 'a\n"b' })
  assert.deepEqual(command('hover_xy .5 12'), { ...base, action: 'hover_xy', x: 0.5, y: 12 })
  assert.deepEqual(command('scroll_xy 20 30 down'), {
    ...base,
    action: 'scroll_xy',
    x: 20,
    y: 30,
    direction: 'down',
    px: 500,
  })
  assert.deepEqual(command('peek_xy 21 5.5 30 16'), {
    ...base,
    action: 'peek_xy',
    x: 21,
    y: 5.5,
    width: 30,
    height: 16,
  })
  assert.deepEqual(command('drag e1 e2'), { ...base, action: 'drag', ref: 'e1', to: 'e2' })
  assert.deepEqual(command('drag_xy 0 .5 2 3'), { ...base, action: 'drag_xy', x1: 0, y1: 0.5, x2: 2, y2: 3 })
  for (const ms of [50, 500, 10000]) assert.deepEqual(command(`wait ${ms}`), { ...base, action: 'wait', ms })
  for (const selector of ['#id123', 'main > div:nth-child(2)', '[data-id="500"]']) {
    assert.deepEqual(command(`wait ${selector}`), { ...base, action: 'wait', selector })
  }
})

test('parser: reject malformed commands before dispatch', () => {
  for (const bad of [
    'back 1',
    'forward now',
    'reload force',
    'wait 49',
    'wait 10001',
    'wait 55.1',
    'wait -1',
    'dialog',
    'dialog ok',
    'dialog dismiss "no"',
    'dialog accept null',
    'dialog accept "bad\\z"',
    'dialog accept "x" "y"',
    'wait_download 499',
    'wait_download 30001',
    'wait_download 500.0',
    'wait_download +500',
    'wait_download CSS',
    'hover e0',
    'scroll e1',
    'scroll north',
    'scroll up 1px',
    'scroll left -1',
    'select e1 not-json',
    'upload e1 null',
    'upload e1 "bad\\z"',
    'click_xy -1 0',
    'click_xy NaN 2',
    'click_xy 2 Infinity',
    'type_text',
    'type_text e1 "abc"',
    'type_text null',
    'type_text "bad\\z"',
    'type_text "a" "b"',
    'hover_xy -1 2',
    'hover_xy 1 2 3',
    'scroll_xy 1 Infinity down',
    'scroll_xy 1 2 down -1',
    'scroll_xy 1 2 north',
    'peek_xy 0 0 16 15.9',
    'peek_xy 0 0 0 16',
    'peek_xy 0 0 16 NaN',
    'peek_xy 1 2 30 30 1',
    'click_xy 2 1 quadruple',
    'drag e1',
    'drag e0 e1',
    'drag_xy 1 2 3',
    'drag_xy 0 0 1 2 3',
  ]) {
    assert.throws(() => command(bad), SyntaxError, bad)
  }
})

class Control {
  isConnected = true
  type = ''
  role = 'button'
  name = 'Item'
  left = 10
  top = 10
  scrolls = 0
  clicks = 0
  events: [string, boolean][] = []
  scrollIntoView() {
    this.top = 10
    this.scrolls++
  }
  click() {
    this.clicks++
  }
  pin = ''
  setAttribute(_key: string, value: string) {
    this.pin = value
  }
  getAttribute() {
    return this.pin
  }
  removeAttribute() {
    this.pin = ''
  }
}
class HTMLInputElement extends Control {
  override type = 'file'
}
class HTMLSelectElement extends Control {
  override role = 'combobox'
  selectedIndex = 0
  options = [
    ['r', 'Red', 'Rose'],
    ['b', 'Blue', 'Ocean'],
    ['a', 'Same', 'One'],
    ['c', 'Same', 'Two'],
  ].map(([value, label, textContent], index) => ({ value, label, textContent, index, matches: () => false }))
}

async function fixture(first = new Control(), second = new Control()) {
  second.left = 110
  second.name = 'Destination'
  const controls = [first, second]
  const watcher = new EpochWatcher('A')
  const registry = new RefRegistry('A')
  type Params = Record<string, unknown> & { arguments?: { value: unknown }[] }
  const mouse: Params[] = [],
    files: unknown[] = [],
    screenshots: Params[] = []
  const history: unknown[] = [],
    selectors: string[] = []
  const hooks = {
    url: 'https://example.org/',
    onMouse: (_event: Params) => {},
    onNavigation: () => {},
  }
  const globals = {
    HTMLInputElement,
    HTMLSelectElement,
    HTMLButtonElement: Control,
    HTMLLabelElement: class {},
    Event,
    innerWidth: 800,
    innerHeight: 600,
  }
  const navigate = (method: string) => async (options: unknown) => {
    history.push([method, options])
    hooks.onNavigation()
  }
  const page = Object.assign(new EventEmitter(), {
    url: () => hooks.url,
    isClosed: () => false,
    waitForLoadState: async () => {},
    goBack: navigate('goBack'),
    goForward: navigate('goForward'),
    reload: navigate('reload'),
    waitForSelector: async (selector: string) => {
      selectors.push(selector)
    },
    evaluate: async (fn: unknown) => (typeof fn === 'string' ? false : 2),
    evaluateHandle: async () => ({
      evaluate: async () => ({
        moved: false,
        alternatives: [],
        scrolled: { x: 0, y: 0, maxScroll: 0 },
        visibleHeadings: [],
      }),
      dispose: async () => {},
    }),
    locator(selector: string) {
      const el = defined(controls.find(c => selector.startsWith(`[data-skydive-pin="${c.pin}"]`)))
      const ready = () => {
        if (el.top > 600) el.scrollIntoView()
      }
      return {
        click() {
          ready()
          el.click()
        },
        scrollIntoViewIfNeeded: ready,
        hover() {
          ready()
          mouse.push({ type: 'mouseMoved', x: el.left + 20, y: el.top + 10 })
        },
        boundingBox: () => ({ x: el.left, y: el.top, width: 40, height: 20 }),
        selectOption(text: string) {
          if (!(el instanceof HTMLSelectElement)) throw new Error('Element is not a <select> element')
          const index = el.options.findIndex(o => o.value === text || o.label === text)
          if (index < 0) throw Object.assign(new Error('option missing'), { name: 'TimeoutError' })
          el.selectedIndex = index
          el.events.push(['input', true], ['change', true])
        },
        setInputFiles(file: string) {
          files.push({ backendNodeId: controls.indexOf(el) + 1, files: [file] })
        },
      }
    },
  })
  const session = Object.assign(new EventEmitter(), {
    async send(method: string, params: Params = {}) {
      const el = controls[Number(params.objectId) - 1]
      switch (method) {
        case 'Page.getFrameTree':
          return { frameTree: { frame: { id: 'main', url: hooks.url } } }
        case 'Page.getLayoutMetrics':
          return { cssVisualViewport: { pageX: 5, pageY: 80, clientWidth: 800, clientHeight: 600 } }
        case 'DOM.getDocument':
          return { root: { documentURL: hooks.url, nodeId: 1 } }
        case 'DOM.querySelectorAll':
          return { nodeIds: [1] }
        case 'DOM.describeNode':
          return { node: { backendNodeId: Number(params.objectId ?? params.nodeId) } }
        case 'DOM.getBoxModel':
          return { model: { border: [10, 10, 50, 10, 50, 30, 10, 30] } }
        case 'Page.captureScreenshot':
          screenshots.push(params)
          return {
            data: (
              await sharp({ create: { width: 80, height: 60, channels: 3, background: 'white' } })
                .jpeg()
                .toBuffer()
            ).toString('base64'),
          }
        case 'Accessibility.getFullAXTree':
          return {
            nodes: controls.map((c, i) => ({
              nodeId: String(i + 1),
              backendDOMNodeId: i + 1,
              frameId: 'main',
              role: { value: c.role },
              name: { value: c.name },
              value: c instanceof HTMLSelectElement ? { value: c.selectedIndex } : undefined,
            })),
          }
        case 'DOM.resolveNode':
          return { object: { objectId: String(params.backendNodeId) } }
        case 'Runtime.releaseObject':
          return {}
        case 'Runtime.callFunctionOn': {
          const args = params.arguments?.map(a => a.value)
          const value = runInNewContext(`(${params.functionDeclaration}).apply(el, args)`, { ...globals, el, args })
          return { result: value instanceof Control ? { objectId: params.objectId } : { value } }
        }
        case 'Input.dispatchMouseEvent':
          mouse.push(params)
          hooks.onMouse(params)
          return {}
        default:
          throw Error(`Unexpected ${method}`)
      }
    },
  })
  const tab = { tabId: 'A', page, session } as unknown as TabPage
  const state: Observation = { tab, watcher, registry }
  await observe(state)
  const router = (opts: Partial<RouterOptions> = {}) =>
    new TabRouter(new Map([['A', state]]), { agentId: 'test', assertOwner: id => assert.equal(id, 'A'), ...opts })
  const run = (line: string, opts?: Partial<RouterOptions>) => router(opts).enqueue(command(line))
  return { run, router, state, first, second, hooks, history, selectors, mouse, files, screenshots, page }
}

for (const [action, method] of [
  ['back', 'goBack'],
  ['forward', 'goForward'],
  ['reload', 'reload'],
] as const) {
  test(`${action}: DOMContentLoaded, commit check, epoch barrier and pending queue`, async () => {
    const { router, state, history, hooks, selectors } = await fixture()
    const queue = router()
    hooks.onNavigation = () => {
      assert.ok(queue.expectedEpoch({ tabId: 'A', epoch: 2, reason: 'framenavigated' }))
      state.watcher.checkpoint(1)
    }
    queue.enqueue(command(action))
    queue.enqueue(command('wait #old'))
    const [result, pending] = await queue.drain()
    assert.equal(result?.epoch, 2)
    assert.equal(pending?.code, 'DROPPED')
    assert.deepEqual(selectors, [])
    assert.deepEqual(history, [
      [method, { waitUntil: 'domcontentloaded', timeout: 8000, signal: defined(state.tab.events).navigationSignal }],
    ])
    hooks.onNavigation = () => {
      hooks.url = 'about:blank'
    }
    await assert.rejects(router().enqueue(command(action)), /UNCOMMITTED_NAVIGATION/)
  })
}

test('wait: timer is distinct from CSS wait, bounded and interruptible', async () => {
  const { router, run, selectors } = await fixture()
  const start = performance.now()
  await run('wait 50')
  assert.ok(performance.now() - start >= 45)
  await run('wait .item:nth-child(3)')
  assert.deepEqual(selectors, ['.item:nth-child(3)'])
  const queue = router()
  const job = queue.enqueue(command('wait 10000'))
  await new Promise(resolve => setImmediate(resolve))
  queue.dropAll()
  assert.equal((await job).code, 'DROPPED')
})

test('hover and targeted scroll resolve clipped refs; wheel deltas use CSS pixels', async () => {
  const { run, first, mouse, state } = await fixture()
  first.top = 700
  await run('hover e1')
  first.top = 700
  await run('scroll e1 up 20')
  await run('scroll e2 left 120')
  await run('scroll down')
  await run('scroll right 9000')
  assert.equal(first.scrolls, 2)
  assert.equal(state.watcher.epoch, 1)
  assert.deepEqual(mouse, [
    { type: 'mouseMoved', x: 30, y: 20 },
    { type: 'mouseWheel', x: 30, y: 20, deltaX: 0, deltaY: -50 },
    { type: 'mouseWheel', x: 130, y: 20, deltaX: -120, deltaY: 0 },
    { type: 'mouseWheel', x: 400, y: 300, deltaX: 0, deltaY: 500 },
    { type: 'mouseWheel', x: 400, y: 300, deltaX: 5000, deltaY: 0 },
  ])
})

test('select: native value or label matching, missing option and wrong element', async () => {
  const select = new HTMLSelectElement()
  const { run, state } = await fixture(select)
  for (const [text, index] of [
    ['b', 1],
    ['Red', 0],
    ['Blue', 1],
    ['r', 0],
  ] as const) {
    assert.equal((await run(`select e1 "${text}"`)).effect, 'changed')
    assert.equal(select.selectedIndex, index)
    assert.deepEqual(select.events.splice(0), [
      ['input', true],
      ['change', true],
    ])
  }
  assert.equal(state.watcher.epoch, 1)
  for (const line of ['select e1 "blue"', 'select e1 "absent"']) {
    assert.equal((await run(line)).code, 'AMBIGUOUS_OR_MISSING')
  }
  assert.equal((await run('select e2 "Blue"')).code, 'CUSTOM_DROPDOWN')
  assert.deepEqual(select.events, [])
})

for (const mode of ['left', 'right', 'double', 'triple']) {
  test(`click_xy ${mode}: real mouse event order, button state and click count`, async () => {
    const { run, mouse } = await fixture()
    const result = await run(`click_xy 12.25 20 ${mode}`)
    assert.equal(result.epoch, 1)
    const button = mode === 'right' ? 'right' : 'left'
    const expected: object[] = [{ type: 'mouseMoved', x: 12.25, y: 20 }]
    for (const clickCount of mode === 'triple' ? [1, 2, 3] : mode === 'double' ? [1, 2] : [1]) {
      expected.push(
        { type: 'mousePressed', x: 12.25, y: 20, button, buttons: mode === 'right' ? 2 : 1, clickCount },
        { type: 'mouseReleased', x: 12.25, y: 20, button, buttons: 0, clickCount },
      )
    }
    assert.deepEqual(mouse, expected)
  })
}

test('coordinates: bounds on both axes and both endpoints', async () => {
  const { run, router, mouse } = await fixture()
  for (const line of [
    'click_xy 801 0',
    'click_xy 0 600.1',
    'drag_xy 900 0 1 2',
    'drag_xy 1 2 3 900',
    'hover_xy 0 601',
    'scroll_xy 800.1 0 left',
  ]) {
    assert.equal((await run(line)).code, 'OUT_OF_BOUNDS')
  }
  for (const x of [NaN, Infinity, -1]) {
    assert.equal(
      (await router().enqueue({ tab: 't1', action: 'click_xy', x, y: 0, button: 'left' })).code,
      'OUT_OF_BOUNDS',
    )
  }
  assert.deepEqual(mouse, [])
  assert.equal((await run('click_xy 800 600')).code, undefined)
})

test('hover_xy and scroll_xy keep fractional coordinates and clamp both wheel axes', async () => {
  const { run, mouse } = await fixture()
  await run('hover_xy 800 600')
  await run('scroll_xy 12.5 0 up 1')
  await run('scroll_xy 10 33.5 right 9000')
  await run('scroll_xy 0 0 down')
  assert.deepEqual(mouse, [
    { type: 'mouseMoved', x: 800, y: 600 },
    { type: 'mouseWheel', x: 12.5, y: 0, deltaX: 0, deltaY: -50 },
    { type: 'mouseWheel', x: 10, y: 33.5, deltaX: 5000, deltaY: 0 },
    { type: 'mouseWheel', x: 0, y: 0, deltaX: 0, deltaY: 500 },
  ])
})

test('drag_xy: eight interpolated moves with left held, then release', async () => {
  const { run, mouse } = await fixture()
  assert.equal((await run('drag_xy 30 20 130 20')).epoch, 1)
  assert.deepEqual(
    mouse.map(e => e.type),
    ['mouseMoved', 'mousePressed', ...Array(8).fill('mouseMoved'), 'mouseReleased'],
  )
  for (const [i, e] of mouse.slice(2, 10).entries()) {
    assert.deepEqual([e.x, e.y, e.button, e.buttons], [30 + (i + 1) * 12.5, 20, 'left', 1])
  }
  assert.equal(mouse.at(-1)?.buttons, 0)
  assert.equal(mouse.at(-1)?.x, 130)
})

test('drag_xy: release on mid-gesture epoch change', async () => {
  const { run, state, mouse, hooks } = await fixture()
  hooks.onMouse = () => {
    if (mouse.length === 4) state.watcher.checkpoint(1)
  }
  assert.equal((await run('drag_xy 10 20 120 20')).code, 'STALE_EPOCH')
  assert.equal(mouse.length, 5)
  assert.equal(mouse.at(-1)?.type, 'mouseReleased')
})

test('click_xy: navigation drops pending same-tab commands', async () => {
  const { router, state, hooks } = await fixture()
  hooks.onMouse = e => {
    if (e.type === 'mouseReleased') state.watcher.checkpoint(1)
  }
  const queue = router()
  queue.enqueue(command('click_xy 30 20'))
  queue.enqueue(command('click_xy 130 20'))
  assert.deepEqual(
    (await queue.drain()).map(r => r.code),
    [undefined, 'DROPPED'],
  )
})

test('upload: pass only the canonical path to a native file input', async () => {
  const { run, files } = await fixture(new HTMLInputElement())
  const path = resolve('package.json')
  const line = `upload e1 ${JSON.stringify(path)}`
  assert.equal((await run(line)).code, undefined)
  assert.deepEqual(files, [{ backendNodeId: 1, files: [realpathSync(path)] }])
  assert.equal((await run(`upload e2 ${JSON.stringify(path)}`)).code, 'AMBIGUOUS_OR_MISSING')
  assert.equal(files.length, 1)
})

test('upload: reject a real symlink to a disposable .env fixture before attaching any file', async t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'skydive-upload-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const secret = join(dir, '.env.test')
  fs.mkdirSync(secret)
  fs.writeFileSync(join(secret, 'report.txt'), 'fixture')
  // Directory junctions need no Developer Mode or elevated privileges on Windows.
  fs.symlinkSync(secret, join(dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  const link = join(dir, 'alias', 'report.txt')
  const { run, files } = await fixture(new HTMLInputElement())
  assert.equal((await run(`upload e1 ${JSON.stringify(link)}`)).code, 'INVALID_UPLOAD_PATH')
  assert.deepEqual(files, [])
})

test('upload: reject relative paths, directories, devices, secret names and symlink destinations', async t => {
  const { run, files } = await fixture(new HTMLInputElement())
  const denied = async (path: string) => {
    assert.equal((await run(`upload e1 ${JSON.stringify(path)}`)).code, 'INVALID_UPLOAD_PATH')
  }
  for (const path of ['package.json', process.cwd(), resolve('missing-test-file')]) await denied(path)
  if (process.platform !== 'win32') await denied('/dev/null')
  // Simulate both sides of a symlink without touching any secret location.
  const paths = [
    '.ssh/key',
    '.aws/x',
    '.gnupg/x',
    '.config/skydive-browser/config',
    '.config\\skydive-browser\\env',
    'dir\\.ssh\\key',
    '.config/opencode/x',
    '.gemini/x',
    '.codex/x',
    '.env',
    '.env.local',
    '.envrc',
    '.env_backup',
    'prod.env',
    'etc/shadow',
  ].map(name => `/fake/${name}`)
  let canonical = ''
  const mock = t.mock.method(fs, 'realpathSync', () => canonical)
  const stat = t.mock.method(fs, 'statSync', () => {
    throw Error('unexpected stat')
  })
  syncBuiltinESMExports()
  try {
    for (const path of paths) {
      canonical = path
      await denied(path)
      await denied('/fake/link')
    }
    assert.equal(mock.mock.callCount(), paths.length)
    assert.equal(stat.mock.callCount(), 0)
    assert.deepEqual(files, [])
  } finally {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  }
})

test('peek: full and cropped JPEG metadata stays in viewport CSS pixels after page scroll and DPR scaling', async () => {
  const { run, screenshots } = await fixture()
  const viewport = { width: 800, height: 600 }
  for (const line of ['peek', 'peek canvas', 'peek e1']) {
    const result = await run(line)
    const clip = line === 'peek' ? { x: 0, y: 0, ...viewport } : { x: 10, y: 10, width: 40, height: 20 }
    assert.deepEqual(defined(compactResults([result], ['A'])[0]).value, { viewport, clip })
    assert.match(defined(result.imageCrop), /^data:image\/jpeg;base64,/)
    assert.equal(screenshots.at(-1)?.quality, line === 'peek' ? 65 : 80)
    assert.deepEqual(screenshots.at(-1)?.clip, { ...clip, x: clip.x + 5, y: clip.y + 80, scale: 0.5 })
  }
})

test('peek_xy clips before capture, uses page offsets and rejects undersized visible regions', async () => {
  const { run, screenshots } = await fixture()
  for (const line of ['peek_xy 801 30 60 60', 'peek_xy 785 20 20 20', 'peek_xy 10 600 16 16']) {
    assert.equal((await run(line)).code, 'INVALID_PEEK_TARGET')
  }
  assert.equal(screenshots.length, 0)
  const result = await run('peek_xy 750 580 100 200')
  assert.deepEqual(result.value, {
    viewport: { width: 800, height: 600 },
    clip: { x: 750, y: 580, width: 50, height: 20 },
  })
  assert.deepEqual(screenshots[0]?.clip, { x: 755, y: 660, width: 50, height: 20, scale: 1 })
  assert.equal(screenshots[0]?.captureBeyondViewport, true)
  assert.equal(screenshots[0]?.quality, 90)
})

test('live peek and peek_xy stop the batch and send the matching coordinate header with the next image', async () => {
  for (const [line, clip] of [
    ['peek e1', '10,10,40,20'],
    ['peek_xy 100 200 300 200', '100,200,300,200'],
  ]) {
    const { state, mouse } = await fixture()
    const live = new ScriptedLiveSession([[`t1 ${line}\nt1 click_xy 10 20\ndone early`], ['done inspected']])
    const result = await new StreamOperator(new Map([['A', state]]), live).run('inspect', {
      agentId: 'test',
      assertOwner() {},
    })
    assert.equal(result.summary, 'inspected')
    assert.deepEqual(mouse, [])
    assert.equal(defined(live.observations[0]).image, undefined)
    assert.equal(defined(live.observations[1]).text.split('\n').at(-1), `[PEEK t1 viewport=800x600 clip=${clip}]`)
    assert.match(defined(defined(live.observations[1]).image), /^data:image\/jpeg;base64,\/9j\//)
  }
})

test('reconnect blocks replay of focused typing and coordinate actions, but allows a fresh crop', async () => {
  const { state, page, mouse, screenshots } = await fixture()
  const typed: string[] = []
  Object.assign(page, {
    keyboard: {
      type(text: string) {
        typed.push(text)
      },
    },
  })
  class Disconnect extends ScriptedLiveSession {
    override async generate() {
      if (this.stats.prompts === 2) throw new BeforeSendError()
      await super.generate()
    }
    async reconnect() {
      this.pending = []
      this.failure = undefined
    }
  }
  const actions = ['type_text "abc"', 'hover_xy 10 20', 'scroll_xy 30 40 right']
  const peek = 't1 peek_xy 10 10 30 30'
  const first = [...actions.map(a => `t1 ${a}`), peek].join('\n')
  const live = new Disconnect([
    [first],
    [`t1@v1 ${actions[0]}`],
    [peek],
    [`t1@v1 ${actions[1]}`],
    [`t1@v1 ${actions[2]}`],
    ['done ok'],
  ])
  const result = await new StreamOperator(new Map([['A', state]]), live).run('inspect', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(result.summary, 'ok')
  assert.deepEqual(typed, ['abc'])
  assert.equal(mouse.length, 2)
  assert.equal(screenshots.length, 2)
  assert.deepEqual(
    result.results.filter(r => r.code === 'LOOP_BLOCKED').map(r => r.action),
    ['type_text', 'hover_xy', 'scroll_xy'],
  )
})

test('ref and coordinate actions reject stale epochs before dispatch', async () => {
  const { router, state, mouse, files } = await fixture()
  state.watcher.checkpoint(1)
  for (const line of [
    'hover e1',
    'scroll e1 down',
    'select e1 "b"',
    'drag e1 e2',
    'upload e1 "/fake"',
    'type_text "abc"',
    'hover_xy 0 0',
    'scroll_xy 0 0 up',
    'peek_xy 0 0 16 16',
  ]) {
    assert.equal((await router().enqueue({ ...command(line), epoch: 1 })).code, 'STALE_EPOCH')
  }
  assert.deepEqual([mouse, files], [[], []])
})

test('click, click_xy and eval dismiss and report dialogs once; close removes listeners', async () => {
  for (const [action, type] of [
    ['click e1', 'alert'],
    ['click_xy 30 20', 'confirm'],
    ['eval prompt()', 'prompt'],
  ] as const) {
    const { run, page, first, hooks } = await fixture()
    let dismissed = 0
    function dialog() {
      const dismiss = async () => {
        dismissed++
      }
      // Playwright only supplies the default dismissal when no listener
      // consumes the event. A passive listener would leave this modal open.
      if (!page.emit('dialog', { type: () => type, message: () => 'password: hidden', dismiss })) void dismiss()
      assert.equal(dismissed, 1)
    }
    first.click = dialog
    hooks.onMouse = event => {
      if (event.type === 'mouseReleased') dialog()
    }
    page.evaluate = async () => {
      dialog()
      return false
    }
    const result = await run(action)
    assert.equal(result.code, undefined)
    assert.deepEqual(defined(compactResults([result], ['A'])[0]).dialogs, [
      { type, message: '[redacted]', handled: 'dismissed' },
    ])
    assert.equal(dismissed, 1)
    assert.equal((await run('wait #ok')).dialogs, undefined)
    assert.equal(page.listenerCount('dialog'), 1)
    page.emit('close')
    assert.equal(page.listenerCount('dialog'), 0)
    assert.equal(page.listenerCount('download'), 0)
  }
})

test('wait_url: compact timeout drops dependents and cancellation interrupts the native wait', async () => {
  const { router, page } = await fixture()
  Object.assign(page, {
    async waitForURL() {
      throw Object.assign(new Error('https://example.org/?private'), { name: 'TimeoutError' })
    },
  })
  const queue = router()
  queue.enqueue(command('wait_url private 200'))
  queue.enqueue(command('check_layout'))
  const result = compactResults(await queue.drain(), ['A'])
  assert.deepEqual(
    result.map(r => r.code),
    ['URL_TIMEOUT', 'DROPPED'],
  )
  assert.doesNotMatch(JSON.stringify(result), /example|private/)
  const started = Promise.withResolvers<void>()
  Object.assign(page, {
    async waitForURL(_: unknown, { signal }: { signal: AbortSignal }) {
      started.resolve()
      await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  const next = router()
  const pending = next.enqueue(command('wait_url complete'))
  await started.promise
  next.dropAll()
  assert.equal((await pending).code, 'DROPPED')
})

test('download wait selects the latest active file, ignores unrelated progress and supports cancellation', async () => {
  const { router, state, run } = await fixture()
  const events = defined(state.tab.events)
  for (const guid of ['a', 'b'])
    events.begin({ guid, suggestedFilename: guid, url: 'https://example.org/x?private#part' })
  const job = run('wait_download')
  await new Promise(resolve => setImmediate(resolve))
  for (const guid of ['unrelated', 'a', 'b']) events.progress({ guid, state: 'canceled' })
  const result = await job
  assert.deepEqual(result.value, { suggestedFilename: 'b', url: 'https://example.org/x', state: 'canceled' })
  assert.deepEqual(
    result.downloads?.map(d => d.suggestedFilename),
    ['a', 'b'],
  )
  const queue = router()
  const pending = queue.enqueue(command('wait_download'))
  await new Promise(resolve => setImmediate(resolve))
  queue.dropAll()
  assert.equal((await pending).code, 'DROPPED')
})

test('a download finishing during summary generation is reported before accepting done', async () => {
  const { state } = await fixture()
  const events = defined(state.tab.events)
  class LateDownload extends ScriptedLiveSession {
    protected override async generate() {
      if (this.observations.length === 1) {
        events.begin({ guid: 'file', suggestedFilename: 'late.csv', url: 'https://example.org/export?private' })
        events.progress({ guid: 'file', state: 'completed' })
      }
      await super.generate()
    }
  }
  const live = new LateDownload([['t1 click e1'], ['done early'], ['done verified']])
  const run = await new StreamOperator(new Map([['A', state]]), live).run('export', {
    agentId: 'test',
    assertOwner() {},
  })
  assert.equal(run.summary, 'verified')
  assert.match(defined(live.observations[2]).text, /t1 download "late.csv" -> completed/)
  assert.deepEqual(run.results[0]?.downloads, [
    { suggestedFilename: 'late.csv', url: 'https://example.org/export', state: 'completed' },
  ])
})
