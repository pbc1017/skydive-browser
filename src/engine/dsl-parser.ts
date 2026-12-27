import { Script } from 'node:vm'
import { profilePattern } from '../types.ts'

export type FinishReason = 'completed' | 'length' | 'cancelled' | 'interrupted' | 'failed'
export interface StreamChunk {
  seq: number
  text: string
  eventId?: string
  commandId?: string
  finishReason?: FinishReason
}

export function finishReason(reason: unknown): FinishReason {
  switch (String(reason).toLowerCase()) {
    case 'stop':
    case 'completed':
    case 'end_turn':
      return 'completed'
    case 'length':
    case 'max_tokens':
    case 'max_output_tokens':
      return 'length'
    case 'cancelled':
    case 'canceled':
    case 'abort':
      return 'cancelled'
    case 'interrupted':
      return 'interrupted'
    default:
      return 'failed'
  }
}

// Sequence numbers are per response, starting at zero. Never concatenate
// fragments across a gap: a missing token can change the target or action.
export class StreamGuard {
  private sequences: string[] = []
  private events = new Map<string, string>()
  private ended = false
  hasGap = false
  accept({ seq, text, eventId, finishReason }: StreamChunk) {
    const signature = JSON.stringify([text, finishReason])
    const invalid = () => {
      this.hasGap = true
      throw new Error('Invalid stream sequence or conflicting replay')
    }
    if (this.hasGap || !Number.isSafeInteger(seq) || seq < 0 || seq > this.sequences.length) return invalid()
    if (seq < this.sequences.length) return this.sequences[seq] === signature ? false : invalid()
    this.sequences.push(signature)
    if (eventId !== undefined) {
      if (this.events.has(eventId)) return this.events.get(eventId) === signature ? false : invalid()
      this.events.set(eventId, signature)
    }
    if (this.ended) return invalid()
    this.ended = !!finishReason
    return true
  }
}

type Direction = 'up' | 'down' | 'left' | 'right'
export type ClickMode = 'left' | 'right' | 'double' | 'triple'
export type TabCommand = { tab: string; epoch?: number; shared?: boolean } & (
  | { action: 'close' }
  | { action: 'back' | 'forward' | 'reload' }
  | { action: 'click'; ref: string }
  | { action: 'hover'; ref: string }
  | { action: 'scroll'; ref?: string; direction: Direction; px: number }
  | { action: 'select'; ref: string; value: string }
  | { action: 'upload'; ref: string; path: string }
  | { action: 'click_xy'; x: number; y: number; button: ClickMode }
  | { action: 'hover_xy'; x: number; y: number }
  | { action: 'scroll_xy'; x: number; y: number; direction: Direction; px: number }
  | { action: 'peek_xy'; x: number; y: number; width: number; height: number }
  | { action: 'drag'; ref: string; to: string }
  | { action: 'drag_xy'; x1: number; y1: number; x2: number; y2: number }
  | { action: 'type'; ref: string; text: string }
  | { action: 'type_text'; text: string }
  | { action: 'press'; ref?: string; key: string }
  | { action: 'goto'; url: string }
  | { action: 'dialog'; accept: boolean; promptText?: string }
  | { action: 'wait_download'; ms: number }
  | { action: 'wait_url'; pattern: string; ms: number }
  | { action: 'wait'; selector: string }
  | { action: 'wait'; ms: number }
  | { action: 'snapshot'; query?: string }
  | { action: 'peek'; selector?: string; ref?: string }
  | { action: 'check_layout' }
  | { action: 'eval'; js: string }
)
export type Command = TabCommand | { action: 'open'; profile?: string; url: string }
export type Instruction = Command | { action: 'done'; summary: string }

function httpUrl(value: string) {
  const url = URL.parse(value)
  return /^https?:\/\/\S+$/i.test(value) && url && !url.username && !url.password
}

function scrollArgs(arg: string) {
  const parts = /^(up|down|left|right)(?:\s+(\d+))?$/.exec(arg)
  if (parts) return { direction: parts[1] as Direction, px: Math.max(50, Math.min(5000, Number(parts[2] ?? 500))) }
}

export function urlMatcher(pattern: string): (url: URL) => boolean {
  const literal = /^\/((?:\\\/|[^/])+)\/([gimsuy]*)$/.exec(pattern)
  if (literal?.[1]) {
    const regex = new RegExp(literal[1], literal[2])
    return url => {
      regex.lastIndex = 0
      return regex.test(url.href)
    }
  }
  if (pattern.includes('*')) {
    const source = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replaceAll('*', '.*')
      .replaceAll('?', '.')
    const glob = new RegExp(`^${source}$`)
    return url => glob.test(url.href)
  }
  return url => url.href.includes(pattern)
}

export function parseLine(line: string): Instruction {
  const done = /^done(?:\s+(.*))?$/.exec(line)
  if (done) return { action: 'done', summary: done[1] ?? '' }
  const open = /^open\s+(?:(\S+)\s+)?(\S+)$/.exec(line)
  if (open?.[2] && (!open[1] || profilePattern.test(open[1])) && httpUrl(open[2])) {
    return { action: 'open', ...(open[1] && { profile: open[1] }), url: open[2] }
  }
  const match = /^([\w-]+)(?:@v([1-9]\d*))?\s+(\w+)(?:\s+(.+))?$/.exec(line)
  const [, tab, version, action, arg = ''] = match ?? []
  if (!tab) throw new SyntaxError('Expected <tab>[@vN] <command>')
  const base = { tab, epoch: version ? Number(version) : undefined }
  if (version && !Number.isSafeInteger(base.epoch)) throw new SyntaxError('Invalid epoch')
  switch (action) {
    case 'back':
    case 'forward':
    case 'reload':
    case 'close':
      if (!arg) return { ...base, action }
      break
    case 'hover':
    case 'click':
      if (/^e[1-9]\d*$/.test(arg)) return { ...base, action, ref: arg }
      break
    case 'scroll': {
      const ref = /^(e[1-9]\d*)\s+/.exec(arg)
      const scroll = scrollArgs(arg.slice(ref?.[0].length ?? 0))
      if (scroll) return { ...base, action, ref: ref?.[1], ...scroll }
      break
    }
    case 'drag': {
      const parts = /^(e[1-9]\d*)\s+(e[1-9]\d*)$/.exec(arg)
      if (parts?.[1] && parts[2]) return { ...base, action, ref: parts[1], to: parts[2] }
      break
    }
    case 'dblclick_xy':
    case 'click_xy':
    case 'hover_xy':
    case 'scroll_xy':
    case 'drag_xy':
    case 'peek_xy': {
      const coords = arg.split(/\s+/)
      const rest = coords.splice(action === 'drag_xy' || action === 'peek_xy' ? 4 : 2)
      if (!coords.every(s => /^(?:\d+\.?\d*|\.\d+)$/.test(s) && Number.isFinite(Number(s)))) break
      const [x, y, x2, y2] = coords.map(Number)
      if (x === undefined || y === undefined) break
      if (action === 'scroll_xy') {
        const scroll = scrollArgs(rest.join(' '))
        if (scroll) return { ...base, action, x, y, ...scroll }
        break
      }
      if (action === 'click_xy') {
        const button = rest[0] ?? 'left'
        if (rest.length <= 1 && /^(left|right|double|triple)$/.test(button)) {
          return { ...base, action, x, y, button: button as ClickMode }
        }
        break
      }
      if (rest.length) break
      if (action === 'dblclick_xy') return { ...base, action: 'click_xy', x, y, button: 'double' }
      if (action === 'hover_xy') return { ...base, action, x, y }
      if (x2 === undefined || y2 === undefined) break
      if (action === 'drag_xy') return { ...base, action, x1: x, y1: y, x2, y2 }
      if (x2 >= 16 && y2 >= 16) return { ...base, action, x, y, width: x2, height: y2 }
      break
    }
    case 'type_text':
      if (/^".*"$/.test(arg)) return { ...base, action, text: JSON.parse(arg) }
      break
    case 'upload':
    case 'select':
    case 'type': {
      const parts = /^(e[1-9]\d*)\s+(".*")$/.exec(arg)
      if (!parts?.[1] || !parts[2]) break
      const ref = parts[1]
      const value: string = JSON.parse(parts[2])
      if (action === 'upload') return { ...base, action, ref, path: value }
      if (action === 'select') return { ...base, action, ref, value }
      return { ...base, action, ref, text: value }
    }
    case 'press': {
      const keys = /^(?:(e[1-9]\d*)\s+)?(\S+)$/.exec(arg)
      if (keys?.[2])
        return {
          ...base,
          action,
          ref: keys[1],
          key: keys[2],
          shared: /(?:Control|Meta|ControlOrMeta)\+[cvx]$/i.test(keys[2]),
        }
      break
    }
    case 'goto':
      if (httpUrl(arg)) return { ...base, action, url: arg }
      break
    case 'dialog': {
      if (arg === 'dismiss' || arg === 'accept') return { ...base, action, accept: arg === 'accept' }
      const prompt = /^accept\s+(".*")$/.exec(arg)
      if (prompt?.[1]) return { ...base, action, accept: true, promptText: JSON.parse(prompt[1]) }
      break
    }
    case 'wait_url': {
      const parts = /^("(?:[^"\\]|\\.)*"|[^\s"]+)(?:\s+(\d+))?$/.exec(arg)
      if (!parts?.[1]) break
      const pattern: string = parts[1].startsWith('"') ? JSON.parse(parts[1]) : parts[1]
      const ms = Number(parts[2] ?? 10000)
      if (!pattern.trim() || ms < 50 || ms > 30000) break
      urlMatcher(pattern) // Validate regex syntax before dispatching the batch.
      return { ...base, action, pattern, ms }
    }
    case 'wait_download': {
      const ms = arg ? Number(arg) : 10000
      if (/^\d*$/.test(arg) && ms >= 500 && ms <= 30000) return { ...base, action, ms }
      break
    }
    case 'wait':
      if (/^\d+$/.test(arg)) {
        const ms = Number(arg)
        if (ms >= 50 && ms <= 10000) return { ...base, action, ms }
      } else if (arg && !/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(arg)) return { ...base, action, selector: arg }
      break
    case 'snapshot':
      return { ...base, action, query: arg.replace(/^-q\s+/, '') || undefined }
    case 'peek':
      return /^e[1-9]\d*$/.test(arg) ? { ...base, action, ref: arg } : { ...base, action, selector: arg || undefined }
    case 'check_layout':
      if (!arg) return { ...base, action }
      break
    case 'eval':
      if (arg) return { ...base, action, js: arg, shared: /clipboard/i.test(arg) }
      break
  }
  throw new SyntaxError(`Invalid DSL command: ${action}`)
}

export class LineParser {
  private buffer = ''
  private ended = false;

  *push(text: string): Generator<Instruction> {
    this.buffer += text
    while (true) {
      const end = this.buffer.indexOf('\n')
      if (end < 0) break
      const line = this.buffer.slice(0, end).trim()
      this.buffer = this.buffer.slice(end + 1)
      if (!line || this.ended) continue
      const command = parseLine(line)
      this.ended = command.action === 'done'
      yield command
    }
    if (this.buffer.length > 65536) throw new SyntaxError('DSL line too long')
  }

  finish() {
    return this.push('\n')
  }
  discardPending() {
    this.buffer = ''
  }
}

// Only model responses allow fences, wrapped JS and summary continuations.
// Direct batches keep the strict one-command-per-line grammar above.
export class ModelLines {
  binding?: string
  readonly implicit = new WeakSet<Instruction>()
  private tail = ''
  private fenced = false
  private content = false
  private commentary = false
  private summary?: string
  private pendingEval?: Extract<TabCommand, { action: 'eval' }>
  private incomplete = false
  private continuations = 0

  push(text: string) {
    const end = text.lastIndexOf('\n') + 1
    const lines = end ? this.tail + text.slice(0, end) : ''
    this.tail = end ? text.slice(end) : this.tail + text
    if (this.tail.length > 65536) throw new SyntaxError('DSL line too long')
    if (lines) return this.parse(lines)
  }

  private *parse(lines: string): Generator<Instruction> {
    for (const raw of lines.split('\n')) {
      if (raw.length > 65536) throw new SyntaxError('DSL line too long')
      let line = raw.trim()
      if (!line || this.commentary) continue
      if (/^```[\w-]*$/.test(line)) {
        this.fenced = true
        continue
      }
      if (this.summary !== undefined) {
        if (this.summary.length < 4000) this.summary = [this.summary, line].filter(Boolean).join('\n').slice(0, 4000)
        continue
      }
      const done = /^done(?:\s*:|\s|$)/i.exec(line)
      const short = /^(c|f|cxy)(?=\s|$)/.exec(line)
      if (short && this.binding) {
        const action = short[1] === 'c' ? 'click' : short[1] === 'f' ? 'type' : 'click_xy'
        line = `${this.binding} ${action}${line.slice(short[0].length)}`
      }
      const boundary = !!done || /^(?:t\d+(?:@v\d+)?|open)(?:\s|$)/.test(line)
      if (this.pendingEval) {
        // Wait for a wrapped expression, a chained method, or the value after
        // a declaration. A DSL boundary must never be swallowed as JS.
        if (boundary || !(this.incomplete || line.startsWith('.') || endsInDeclaration(this.pendingEval.js)))
          yield* this.flushEval()
      }
      let command: Instruction
      if (this.pendingEval) {
        command = this.pendingEval
        command.js += `\n${raw.replace(/\r$/, '')}`
        if (command.js.length > 65536 || ++this.continuations > 256) throw new SyntaxError('Eval too long')
        command.shared = /clipboard/i.test(command.js)
      } else {
        try {
          command = done ? { action: 'done', summary: line.slice(done[0].length).trimStart() } : parseLine(line)
          if (short && this.binding) this.implicit.add(command)
        } catch (error) {
          // A prose suffix ends the batch. Never resume executing lines after it.
          if (!this.content || boundary || !(error instanceof SyntaxError)) throw error
          this.commentary = true
          continue
        }
      }
      this.content = true
      if (command.action === 'done') {
        this.summary = command.summary.slice(0, 4000)
        continue
      }
      if (command.action === 'eval') {
        // Compile only. Dispatch a wrapped expression once, never its partial prefix.
        this.pendingEval = command
        this.incomplete = false
        try {
          new Script(`(async () => {\n${command.js}\n})`)
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          this.incomplete = true
        }
        // Explicitly terminated statements need no lookahead.
        if (!this.incomplete && line.endsWith(';') && !endsInDeclaration(command.js)) yield* this.flushEval()
        continue
      }
      yield command
    }
  }

  private *flushEval(): Generator<Instruction> {
    if (this.incomplete) throw new SyntaxError('Incomplete eval')
    if (this.pendingEval) yield this.pendingEval
    this.pendingEval = undefined
    this.continuations = 0
  }

  *finish(): Generator<Instruction> {
    yield* this.parse(this.tail)
    yield* this.flushEval()
    if (this.fenced && !this.content) throw new SyntaxError('Empty DSL fence')
    if (this.summary !== undefined) yield { action: 'done', summary: this.summary.toWellFormed() }
  }

  discardPending() {
    this.tail = ''
    this.pendingEval = undefined
    this.incomplete = false
    this.continuations = 0
    this.summary = undefined
  }
}

function endsInDeclaration(js: string) {
  return /(?:^|\n)\s*(?:const|let|var)\s+[^\n;]+;?\s*$/.test(js)
}
