import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  finishReason,
  LineParser,
  ModelLines,
  parseLine,
  StreamGuard,
  urlMatcher,
} from '../../src/engine/dsl-parser.ts'
import { defined } from '../defined.ts'

test('Responses output truncation maps to length', () => {
  assert.equal(finishReason('max_output_tokens'), 'length')
})

test('short commands bind to the observed alias and epoch, never the active tab', () => {
  const parser = new ModelLines()
  parser.binding = 't3@v7'
  assert.equal(parser.push('c e1'), undefined)
  assert.deepEqual(
    [...defined(parser.push('2\nf e3 "hello"\ncxy 412 280\n'))],
    ['click e12', 'type e3 "hello"', 'click_xy 412 280'].map(line => parseLine(`t3@v7 ${line}`)),
  )
  assert.throws(() => [...defined(parser.push('c e0\n'))], SyntaxError)
  assert.throws(() => [...defined(new ModelLines().push('c e1\n'))], SyntaxError)
})

test('LineParser: incomplete fragments, escaped strings, CRLF, aliases, terminal done and real target IDs', () => {
  const parser = new LineParser()
  assert.deepEqual([...parser.push('t1@v3 type e12 "hello\\')], [])
  assert.deepEqual(
    [...parser.push('"\\nworld"\r\nt2 press e3 Enter\nA09F press Esc')],
    [
      { tab: 't1', epoch: 3, action: 'type', ref: 'e12', text: 'hello"\nworld' },
      { tab: 't2', epoch: undefined, action: 'press', ref: 'e3', key: 'Enter', shared: false },
    ],
  )
  assert.deepEqual(
    [...parser.push('ape\n')],
    [{ tab: 'A09F', epoch: undefined, action: 'press', ref: undefined, key: 'Escape', shared: false }],
  )
  assert.deepEqual([...parser.push('done all set\nt1 click e1\n')], [{ action: 'done', summary: 'all set' }])
  const commands = [
    'goto https://example.com',
    'wait main > button',
    'snapshot -q X',
    'check_layout',
    'eval 1 + 2',
    'click e1',
  ]
  for (const command of commands) assert.equal(parseLine(`t1 ${command}`).action, command.split(' ')[0])
  assert.deepEqual(parseLine('t1@v2 dblclick_xy 1 2'), parseLine('t1@v2 click_xy 1 2 double'))
  for (const line of [
    't1 dblclick_xy 1 2 right',
    't1 dblclick_xy -1 2',
    't1 click',
    't1@v0 snapshot',
    't1 type e2 abc',
    't1 goto javascript:alert(1)',
    't1 press e2 Enter more',
  ]) {
    assert.throws(() => parseLine(line), SyntaxError)
  }
})

test('wait_url: quoted patterns, anchored globs, repeatable regex and substring matching', () => {
  const base = { tab: 't1', action: 'wait_url', epoch: 2 }
  assert.deepEqual(parseLine('t1@v2 wait_url /callback'), { ...base, pattern: '/callback', ms: 10000 })
  assert.deepEqual(parseLine('t1@v2 wait_url "a \\"b\\"" 50'), { ...base, pattern: 'a "b"', ms: 50 })
  const url = new URL('https://example.org/callback/v1+ok?key=1')
  for (const pattern of ['/callback', 'https://*.org/callback/v?+ok*', '/CALLBACK\\/v\\d/ig']) {
    assert.deepEqual(parseLine(`t1@v2 wait_url ${pattern} 30000`), { ...base, pattern, ms: 30000 })
    const matches = urlMatcher(pattern)
    assert.ok(matches(url))
    assert.ok(matches(url))
    assert.ok(!matches(new URL('https://example.org/other')))
  }
  assert.ok(!urlMatcher('example.org/*')(url))
  assert.ok(!urlMatcher('https://example.org/*')(new URL('https://exampleXorg/test')))
  assert.ok(!urlMatcher('*/v?+ok')(url))
})

test('wait_url distinguishes path substrings from regex literals', () => {
  for (const path of ['/oauth/callback', '/app/home', '/login/done', '/ok/z', '//']) {
    parseLine(`t1 wait_url ${path} 5000`)
    const matches = urlMatcher(path)
    assert.ok(matches(new URL(`https://example.org/prefix${path}/next`)))
    assert.ok(!matches(new URL('about:blank')))
  }
  const matches = urlMatcher('/callback$/i')
  assert.ok(matches(new URL('https://example.org/oauth/CALLBACK')))
  assert.ok(!matches(new URL('https://example.org/oauth/callback/next')))
})

test('wait_url treats path separators and query delimiters literally outside regex and glob patterns', () => {
  for (const [pattern, match, miss] of [
    ['/oauth/callback/', '/oauth/callback/next', '/oauth/callback'],
    ['/auth/id', '/auth/id/123', '/auth/other'],
    ['/callback?code=', '/callback?code=123', '/callbackXcode=123'],
    ['/complete$/i', '/COMPLETE', '/complete/next'],
  ] as const) {
    parseLine(`t1 wait_url ${pattern}`)
    const matches = urlMatcher(pattern)
    assert.ok(matches(new URL(match, 'https://example.org')), pattern)
    assert.ok(!matches(new URL(miss, 'https://example.org')), pattern)
  }
})

test('wait_url rejects malformed arguments and regex literals before dispatch', () => {
  for (const input of [
    '',
    ' ""',
    ' "  "',
    ' "open',
    ' a b',
    ' a 200 extra',
    ' a 49',
    ' a 30001',
    ' a 50.5',
    ' a -50',
    ' /[unclosed/i',
    ' /[/i',
    ' /ok/ii',
    ' "/(/"',
  ])
    assert.throws(() => parseLine(`t1 wait_url${input}`), SyntaxError, input)
})

test('StreamGuard: duplicate/replayed IDs ignored, gaps fail closed, identical text with fresh IDs allowed', () => {
  const guard = new StreamGuard()
  const accept = (seq: number) => guard.accept({ seq, text: 'a' })
  assert.deepEqual([0, 0, 1, 0, 1, 2].map(accept), [true, false, true, false, false, true])
  assert.throws(() => accept(4))
  assert.equal(guard.hasGap, true)
  assert.throws(() => accept(-1))
})

test('StreamGuard: event replay, sequence collision, and pending tail disposal', () => {
  const guard = new StreamGuard()
  const event = { seq: 0, eventId: 'chunk', text: 't1 click e1\n' }
  assert.ok(guard.accept(event))
  assert.equal(guard.accept(event), false)
  assert.equal(guard.accept({ ...event, seq: 1 }), false)
  assert.ok(guard.accept({ ...event, seq: 2, eventId: 'next' }))
  assert.throws(() => guard.accept({ ...event, text: 't1 click e2\n' }), /conflicting/)
  assert.equal(guard.hasGap, true)
  const parser = new LineParser()
  assert.deepEqual([...parser.push('t1 click e1')], [])
  parser.discardPending()
  assert.deepEqual([...parser.finish()], [])
})

test('model completion accepts case, colon and multiline variants across chunk boundaries', () => {
  for (const [input, summary] of [
    ['Done: checked', 'checked'],
    ['done:checked', 'checked'],
    ['DONE checked', 'checked'],
    ['  DoNe  :  checked', 'checked'],
    ['done\nline1\nline2', 'line1\nline2'],
  ] as const) {
    const parser = new ModelLines()
    const commands = [...input].flatMap(char => [...(parser.push(char) ?? [])])
    assert.deepEqual([...commands, ...parser.finish()], [{ action: 'done', summary }])
  }
  const parser = new ModelLines()
  assert.deepEqual(
    [...defined(parser.push('t1 eval const n = 1;\nDone: checked\n'))],
    [parseLine('t1 eval const n = 1;')],
  )
  assert.deepEqual([...parser.finish()], [{ action: 'done', summary: 'checked' }])
  assert.throws(() => [...defined(new ModelLines().push('doneLater\n'))], SyntaxError)
  assert.throws(() => parseLine('Done: checked'), SyntaxError)
})
