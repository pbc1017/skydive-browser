import type { ConsoleMessage, Page, Request, Response } from 'playwright-core'
import { z } from 'zod'

const capacity = 200
const read = {
  limit: z.int().min(1).max(capacity).default(50),
  clear: z.boolean().default(false).describe('Clear this entire buffer after reading.'),
}
export const consoleOptions = { ...read, level: z.enum(['error', 'warn', 'all']).default('all') }
export const networkOptions = { ...read, failedOnly: z.boolean().default(false) }

interface ConsoleEntry {
  ts: number
  level: string
  text: string
}
interface NetworkEntry {
  ts: number
  method: string
  origin: string
  pathname: string
  status?: number
  resourceType: string
  failed: boolean
  errorText?: string
}

class Ring<T> {
  private entries: T[] = []
  private next = 0

  push(entry: T) {
    this.entries[this.next] = entry
    this.next = (this.next + 1) % capacity
  }

  read({ limit, clear }: { limit: number; clear: boolean }, matches: (entry: T) => boolean) {
    const result: T[] = []
    for (let i = 1; i <= this.entries.length && result.length < limit; i++) {
      const entry = this.entries[(this.next + capacity - i) % capacity]
      if (entry !== undefined && matches(entry)) result.push(entry)
    }
    if (clear) {
      this.entries.length = 0
      this.next = 0
    }
    return result.reverse()
  }
}

// Copy substrings: a V8 slice can otherwise retain a large, sensitive parent string.
function bounded(value: string, length: number) {
  return Buffer.from(value.slice(0, length)).toString()
}

function safeText(text: string) {
  // Console output and error messages can themselves quote URLs or header dumps.
  const prefix = text.slice(0, 500)
  if (
    /\b(?:authorization|cookies?|password|passwd|bearer|postData|body|payload)\b|비밀번호|\b(?:data|blob):|\/\/[^\s/]*@/i.test(
      prefix,
    )
  ) {
    return '[redacted]'
  }
  return bounded(prefix.split(/[?#]/, 1)[0] ?? '', 500)
}

function networkEntry(request: Request, status?: number): NetworkEntry | undefined {
  const url = URL.parse(request.url())
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) return
  const entry: NetworkEntry = {
    ts: Date.now(),
    method: bounded(request.method(), 32),
    resourceType: bounded(request.resourceType(), 32),
    origin: bounded(url.origin, 512),
    pathname: bounded(url.pathname, 1024),
    failed: status === undefined || status >= 400,
  }
  if (status !== undefined) entry.status = status
  else {
    // Browser failures can include arbitrary details. Keep only the Chromium code.
    const code = request.failure()?.errorText.match(/^(?:net::)?ERR_[A-Z0-9_]{1,80}\b/)?.[0]
    if (code) entry.errorText = bounded(code, 100)
  }
  return entry
}

export function collectDiagnostics(page: Page) {
  const logs = new Ring<ConsoleEntry>()
  const requests = new Ring<NetworkEntry>()
  function onConsole(message: ConsoleMessage) {
    const level = message.type()
    logs.push({ ts: Date.now(), level: level === 'warning' ? 'warn' : level, text: safeText(message.text()) })
  }
  function onError(error: Error) {
    logs.push({ ts: Date.now(), level: 'error', text: safeText(error.message) })
  }
  function onResponse(response: Response) {
    const entry = networkEntry(response.request(), response.status())
    if (entry) requests.push(entry)
  }
  function onFailure(request: Request) {
    const entry = networkEntry(request)
    if (entry) requests.push(entry)
  }
  page.on('console', onConsole)
  page.on('pageerror', onError)
  page.on('response', onResponse)
  page.on('requestfailed', onFailure)
  return {
    console(options: { level: string; limit: number; clear: boolean }) {
      return logs.read(options, entry => options.level === 'all' || entry.level === options.level)
    },
    network(options: { failedOnly: boolean; limit: number; clear: boolean }) {
      return requests.read(options, entry => !options.failedOnly || entry.failed)
    },
    dispose() {
      page.off('console', onConsole)
      page.off('pageerror', onError)
      page.off('response', onResponse)
      page.off('requestfailed', onFailure)
    },
  }
}
