import { setTimeout as delay } from 'node:timers/promises'
import WebSocket from 'ws'
import { type FinishReason, finishReason, type StreamChunk } from './dsl-parser.ts'
import { OpenCodeServer } from './opencode-server.ts'
import { sseFrames } from './sse.ts'

export const DEFAULT_OPENCODE_MODEL = 'openai/gpt-6.1-terra'
export const DEFAULT_REALTIME_MODEL = 'gpt-realtime-2.1-mini'
export const DEFAULT_RESPONSES_MODEL = 'gpt-6.1-terra'

export function openCodeModel(env = process.env) {
  return env.SKYDIVE_BROWSER_OPENCODE_MODEL?.trim() || DEFAULT_OPENCODE_MODEL
}

export interface LiveSession {
  stageObservation?(id: string, text: string, image?: string): void
  discardObservation?(id: string): void
  readonly lastSendAt?: number
  // Message-based sessions supply the system prompt and retain only completed pairs.
  readonly usesMessageHistory?: boolean
  readonly supportsSteer?: boolean
  // Start setup while tabs and AX are being prepared. connect() joins it.
  prepare?(): void
  connect(): Promise<void>
  reconnect?(error?: unknown): Promise<void>
  pushObservation(delta: string, imageCrop?: string): Promise<void>
  pushSteer(instruction: string): Promise<void>
  streamResponse(signal?: AbortSignal): AsyncIterable<StreamChunk>
  cancel(): Promise<void>
  close(): Promise<void>
  readonly stats?: LiveStats
}

export interface LiveStats {
  started: number
  deltas: number
  interruptions: number
  firstTokens: number
  prompts: number
  tokens: unknown[]
  cost: number
}

async function bounded<T>(work: Promise<T>, ms: number, label: string) {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

class Turn {
  queue: Omit<StreamChunk, 'seq'>[] = []
  wake = Promise.withResolvers<void>()
  terminal = Promise.withResolvers<void>()
  ended = false
  reason: FinishReason = 'interrupted'
  stepReason?: FinishReason
  error?: unknown
  cancelled = false
  cancelling?: Promise<void>
  finish(reason: FinishReason, error?: unknown) {
    if (this.ended) return
    this.reason = reason
    this.error = error
    this.ended = true
    this.terminal.resolve()
    this.wake.resolve()
  }
}

// One consumer per response. A cancelled turn owns the wire until its terminal
// event arrives, so late tokens can never become commands in the next turn.
export abstract class DuplexSession implements LiveSession {
  readonly stats: LiveStats = {
    started: 0,
    deltas: 0,
    interruptions: 0,
    firstTokens: 0,
    prompts: 0,
    tokens: [],
    cost: 0,
  }
  protected turn?: Turn
  protected failure?: Error
  protected pending: { text: string; image?: string }[] = []
  abstract connect(): Promise<void>
  abstract close(): Promise<void>
  protected abstract generate(): Promise<void>
  protected abstract interrupt(): Promise<void>

  async pushObservation(text: string, image?: string) {
    this.pending.push({ text, image })
  }
  async pushSteer(instruction: string) {
    await this.pushObservation(`[STEER] ${instruction}`)
  }

  protected delta(text: string, counted = true, eventId?: string) {
    const t = this.turn
    if (!t || t.ended || t.cancelling || !text) return
    if (counted) this.stats.deltas++
    t.queue.push({ text, ...(eventId && { eventId }) })
    t.wake.resolve()
  }
  protected finish(reason: FinishReason = 'completed') {
    if (reason === 'interrupted' || reason === 'cancelled') this.stats.interruptions++
    this.turn?.finish(this.turn.cancelled ? 'cancelled' : reason)
  }
  protected fail(error: unknown) {
    this.failure ??= error instanceof Error ? error : new Error(String(error))
    this.turn?.finish('failed', this.failure)
  }
  async cancel() {
    this.pending = []
    const t = this.turn
    if (!t) return
    t.cancelled = true
    t.queue.length = 0
    if (t.ended) {
      if (!t.error) t.reason = 'cancelled'
      return
    }
    t.cancelling ??= bounded(Promise.all([this.interrupt(), t.terminal.promise]), 5000, 'Interrupt').then(
      () => {},
      error => this.fail(error),
    )
    await t.cancelling
    if (this.failure) throw this.failure
  }
  async *streamResponse(signal?: AbortSignal) {
    signal?.throwIfAborted()
    if (this.failure) throw this.failure
    if (this.turn) throw new Error('Response already active')
    const t = new Turn()
    this.turn = t
    const stop = () => {
      if (!t.cancelling && !t.ended) void this.cancel().catch(() => {})
    }
    signal?.addEventListener('abort', stop, { once: true })
    const timer = setTimeout(() => {
      if (t.ended || t.cancelling) return
      this.fail(new LiveError('timeout'))
      void this.interrupt().catch(() => {})
    }, 90_000)
    try {
      this.stats.prompts++
      let seq = 0
      void this.generate().catch(error => {
        if (this.turn === t && !t.ended) this.fail(error)
      })
      while (true) {
        if (t.error) {
          yield { seq, text: '', finishReason: 'failed' as const }
          throw t.error
        }
        const chunk = t.queue.shift()
        if (chunk) yield { ...chunk, seq: seq++ }
        else if (t.ended) {
          yield { seq, text: '', finishReason: t.reason }
          break
        } else {
          await t.wake.promise
          t.wake = Promise.withResolvers<void>()
        }
      }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      if (!t.ended) await this.cancel()
      await t.cancelling
      this.turn = undefined
    }
  }
}

export class OpenCodeServeLiveSession extends DuplexSession {
  private server: OpenCodeServer
  private owned: boolean
  private api!: Awaited<ReturnType<OpenCodeServer['connect']>>
  private submitted?: Promise<Response>
  private lifetime = new AbortController()
  private model: string
  private seen = new Set<string>()
  private eventIds = new Map<string, string>()
  sessionID = ''

  constructor(model = openCodeModel(), server?: OpenCodeServer) {
    super()
    this.model = model
    this.owned = !server
    this.server = server ?? new OpenCodeServer()
  }

  async connect(signal?: AbortSignal) {
    if (this.sessionID) return
    try {
      this.api = await this.server.connect()
      const lifetime = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
      lifetime.throwIfAborted()
      const [providerID, ...name] = this.model.split('/')
      const response = await this.api(
        '/session',
        {
          title: 'Skydive Browser',
          model: { providerID, id: name.join('/') },
          permissions: [{ action: '*', resource: '*', effect: 'deny' }],
        },
        AbortSignal.any([lifetime, AbortSignal.timeout(15000)]),
      )
      this.sessionID = (await response.json()).data.id
      if (!this.sessionID) throw new Error('Missing OpenCode session ID')
      lifetime.throwIfAborted()
      const events = await bounded(this.api('/event', undefined, this.lifetime.signal), 15000, 'OpenCode events')
      void this.listen(events, lifetime).catch(error => {
        if (!lifetime.aborted) this.fail(error)
      })
    } catch (error) {
      await this.close()
      throw error
    }
  }

  async reconnect() {
    await this.close()
    this.sessionID = ''
    this.lifetime = new AbortController()
    this.failure = undefined
    this.seen.clear()
    this.eventIds.clear()
    await this.connect()
  }
  private async listen(response: Response, signal: AbortSignal) {
    let buffer = ''
    if (!response.body) throw new Error('Missing OpenCode event stream')
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      if (signal.aborted) return
      buffer += chunk
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const payload = frame
          .split(/\r?\n/)
          .filter(s => s.startsWith('data:'))
          .map(s => s.slice(5))
          .join('\n')
        if (!payload) continue
        const event = JSON.parse(payload)
        const { type, data } = event.payload ?? event
        if ((data?.sessionID ?? event.sessionID) !== this.sessionID) continue
        const eventId = event.id ?? event.payload?.id ?? /^id: *(.+)$/m.exec(frame)?.[1]
        if (eventId) {
          const signature = JSON.stringify([type, data.delta, data.text])
          if (this.eventIds.has(eventId)) {
            if (this.eventIds.get(eventId) !== signature) throw new Error('Conflicting OpenCode event')
            continue
          }
          this.eventIds.set(eventId, signature)
        }
        const part = `${data.assistantMessageID}:${data.ordinal}`
        switch (type) {
          case 'session.execution.started':
            this.stats.started++
            break
          case 'session.step.first-token':
            this.stats.firstTokens++
            break
          // The ordinal identifies the text part. Multiple tokens may be
          // coalesced into one data.delta; short responses can be a single event.
          case 'session.text.delta':
            this.seen.add(part)
            this.delta(data.delta)
            break
          case 'session.text.ended':
            if (!this.seen.has(part) && data.text) this.delta(data.text, false)
            this.seen.delete(part)
            break
          case 'session.step.ended':
            if (this.turn && (data.finishReason ?? data.reason)) {
              this.turn.stepReason = finishReason(data.finishReason ?? data.reason)
            }
            this.stats.tokens.push(data.tokens)
            this.stats.cost += data.cost ?? 0
            break
          case 'session.execution.succeeded':
            this.finish(data.finishReason ? finishReason(data.finishReason) : this.turn?.stepReason)
            break
          case 'session.execution.interrupted':
            this.finish('interrupted')
            break
          case 'session.execution.failed': {
            const { type, status } = data.error ?? {}
            const detail = [type, status].filter(Boolean).join(', ')
            this.fail(new Error(`OpenCode execution failed${detail ? ` (${detail})` : ''}`))
            break
          }
        }
      }
    }
    throw new Error('OpenCode event stream closed')
  }
  protected async generate() {
    const input = this.pending.splice(0)
    const files = input.flatMap(p => (p.image ? [{ uri: p.image }] : []))
    this.submitted = this.api(`/session/${this.sessionID}/prompt`, {
      text: input.map(p => p.text).join('\n'),
      files: files.length ? files : undefined,
    })
    await (await this.submitted).json()
  }
  protected async interrupt() {
    // Wait for the server to accept the prompt before interrupting it.
    await this.submitted
    const response = await this.api(`/session/${this.sessionID}/interrupt`, {})
    await response.json()
  }
  async close() {
    await this.cancel().catch(() => {})
    this.lifetime.abort()
    this.turn?.finish('cancelled')
    if (this.owned) await this.server.close()
  }
}

interface SocketOptions {
  url?: string
  model?: string
  apiKey?: string
}

export class LiveError extends Error {
  readonly code: 'authentication' | 'quota' | 'connection' | 'response_failed' | 'unexpected_modality' | 'timeout'
  constructor(code: LiveError['code']) {
    super(code)
    this.code = code
  }
}

// Only connection establishment failures prove that no HTTP body was sent.
export async function fetchStream(url: string, init: RequestInit) {
  try {
    return await fetch(url, init)
  } catch (error) {
    const code = error instanceof Error ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined
    if (init.signal?.aborted || !code || !['ECONNREFUSED', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code))
      throw error
    return fetch(url, init)
  }
}

export class BeforeSendError extends LiveError {
  constructor() {
    super('connection')
  }
}

export function providerError(code: unknown, fallback: LiveError['code'] = 'connection') {
  if (['401', '403', 'invalid_api_key', 'authentication_error'].includes(String(code)))
    return new LiveError('authentication')
  if (['429', 'insufficient_quota', 'rate_limit_exceeded', 'rate_limit_error'].includes(String(code)))
    return new LiveError('quota')
  return new LiveError(fallback)
}

export abstract class SocketSession<Message> extends DuplexSession {
  protected options: SocketOptions
  protected ready = Promise.withResolvers<void>()
  private ws?: WebSocket
  constructor(options: SocketOptions = {}) {
    super()
    this.options = options
  }
  protected abstract setup(): void
  protected abstract receive(message: Message): void
  protected retryRequest(_message: Message) {
    return false
  }
  protected socketError(_type: string, code: unknown): Error {
    return providerError(code)
  }
  protected send(message: object) {
    if (this.ws?.readyState !== WebSocket.OPEN) throw new BeforeSendError()
    this.ws.send(JSON.stringify(message))
  }
  protected async open(url: string, headers: Record<string, string>, setupTimeoutMs = 15_000) {
    if (this.ws) return this.ready.promise
    let ws: WebSocket
    try {
      ws = new WebSocket(url, { headers, handshakeTimeout: Math.min(10_000, setupTimeoutMs) })
      this.ws = ws
    } catch {
      throw providerError(undefined)
    }
    const fail = (error: unknown) => {
      if (this.ws !== ws) return
      this.ready.reject(error)
      this.fail(error)
    }
    ws.on('error', error =>
      fail(
        error.message === 'Opening handshake has timed out'
          ? new LiveError('timeout')
          : providerError(/^Unexpected server response: (\d+)$/.exec(error.message)?.[1]),
      ),
    )
    ws.on('close', () => fail(providerError(undefined)))
    ws.on('open', () => {
      if (this.ws !== ws) return
      try {
        this.setup()
      } catch (error) {
        fail(error)
      }
    })
    ws.on('message', raw => {
      if (this.ws !== ws) return
      try {
        const message = JSON.parse(raw.toString())
        if (this.retryRequest(message)) return
        if (message.error)
          return fail(this.socketError(message.type, message.error.code ?? message.error.status ?? message.error.type))
        this.receive(message)
      } catch (error) {
        fail(error instanceof LiveError ? error : providerError(undefined))
      }
    })
    // Bound the entire setup, including DNS and warmup. All callers joining
    // prepare() must observe the same timeout before the socket is terminated.
    const timer = setTimeout(() => fail(new LiveError('timeout')), setupTimeoutMs)
    try {
      await this.ready.promise
    } catch (error) {
      await this.close()
      throw error
    } finally {
      clearTimeout(timer)
    }
  }
  async reconnect() {
    await this.close()
    this.ready = Promise.withResolvers<void>()
    this.pending = []
    this.failure = undefined
    await this.connect()
  }
  async close() {
    const ws = this.ws
    this.ws = undefined
    if (ws) this.ready.reject(new Error('Session closed during setup'))
    this.turn?.finish('cancelled')
    ws?.terminate()
  }
}

type RealtimeError = { code?: unknown; status?: unknown; type?: unknown }
type StatusDetails = { reason?: string; error?: RealtimeError }
interface RealtimeMessage {
  type: string
  session?: { type?: string; output_modalities?: string[]; modalities?: string[] }
  event_id?: string
  response_id?: string
  response?: { id?: string; status?: string; usage?: unknown; status_details?: StatusDetails; error?: RealtimeError }
  status_details?: StatusDetails
  delta?: string
}

export class OpenAIRealtimeLiveSession extends SocketSession<RealtimeMessage> {
  lastSendAt?: number
  private responseID?: string
  private retired = new Set<string>()
  private ga = false
  async connect() {
    const key = this.options.apiKey ?? process.env.OPENAI_API_KEY
    if (!key) throw new Error('Missing OPENAI_API_KEY')
    const model = encodeURIComponent(this.options.model ?? process.env.OPENAI_REALTIME_MODEL ?? DEFAULT_REALTIME_MODEL)
    await this.open(this.options.url ?? `wss://api.openai.com/v1/realtime?model=${model}`, {
      Authorization: `Bearer ${key}`,
    })
  }
  protected setup() {
    // GA renamed modalities and response.text.delta. Use the server's
    // session.created envelope to select the matching session.update.
  }
  protected receive(m: RealtimeMessage) {
    if (m.type === 'session.created') {
      this.ga = m.session?.type === 'realtime'
      const output = this.ga ? { type: 'realtime', output_modalities: ['text'] } : { modalities: ['text'] }
      this.send({
        type: 'session.update',
        session: {
          ...output,
          instructions:
            'You generate browser DSL. Output only the requested executable lines, with no commentary, greetings, Markdown or blank lines. Each new observation updates the current task. Use only the latest visible refs.',
        },
      })
    }
    if (m.type === 'session.updated') {
      const output = m.session?.output_modalities ?? m.session?.modalities
      if (output && (output.length !== 1 || output[0] !== 'text')) {
        return this.ready.reject(new LiveError('unexpected_modality'))
      }
      this.ready.resolve()
    }
    const id = m.response_id ?? m.response?.id
    if (id && this.retired.has(id)) return
    if (m.type === 'response.created') {
      if (!m.response) throw new LiveError('connection')
      this.responseID = m.response.id
      this.stats.started++
    }
    if (m.response_id && this.responseID && m.response_id !== this.responseID) return
    if (m.type === 'response.text.delta' || m.type === 'response.output_text.delta') {
      if (typeof m.delta !== 'string') throw new LiveError('connection')
      this.delta(m.delta, true, m.event_id)
    }
    if (m.type === 'response.done' || m.type === 'response.failed') {
      if (this.responseID && m.response?.id && m.response.id !== this.responseID) return
      if (this.responseID) this.retired.add(this.responseID)
      if (m.response?.usage) this.stats.tokens.push(m.response.usage)
      if (m.type === 'response.failed' || m.response?.status === 'failed') {
        const detail = m.response?.status_details ?? m.status_details
        const error = detail?.error ?? m.response?.error
        return this.fail(
          providerError(error?.code ?? error?.status ?? error?.type ?? detail?.reason, 'response_failed'),
        )
      }
      this.finish(
        finishReason(m.response?.status === 'incomplete' ? m.response.status_details?.reason : m.response?.status),
      )
    }
  }
  override async pushObservation(text: string, image?: string) {
    this.item(text, image)
  }
  stageObservation(id: string, text: string, image?: string) {
    this.item(text, image, id)
  }
  discardObservation(id: string) {
    this.send({ type: 'conversation.item.delete', item_id: id })
  }
  private item(text: string, image?: string, id?: string) {
    this.send({
      type: 'conversation.item.create',
      item: {
        id,
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text }, ...(image ? [{ type: 'input_image', image_url: image }] : [])],
      },
    })
  }
  protected async generate() {
    this.responseID = undefined
    this.lastSendAt = performance.now()
    this.send({
      type: 'response.create',
      response: this.ga ? { output_modalities: ['text'] } : { modalities: ['text'] },
    })
  }
  protected async interrupt() {
    this.send({ type: 'response.cancel' })
  }
}

export function responsesInput(items: { text: string; image?: string }[]) {
  return items.map(({ text, image }) => ({
    role: 'user',
    content: [{ type: 'input_text', text }, ...(image ? [{ type: 'input_image', image_url: image }] : [])],
  }))
}

let tierDisabled = false

export function serviceTier(value: string | undefined, official: boolean) {
  if (tierDisabled) return
  const tier = value ?? (official ? 'priority' : undefined)
  if (tier === 'priority' || tier === 'auto' || tier === 'flex' || tier === 'default') return tier
}

// Only call for rejected tiered requests before any output has been delivered.
export function rejectTier(status: unknown, error: unknown) {
  if (String(status) !== '400' && !/invalid_request_error|service[_ ]tier/i.test(JSON.stringify(error))) return false
  tierDisabled = true
  return true
}

export function responsesTokenLimit(value = process.env.SKYDIVE_MAX_OUTPUT_TOKENS) {
  const limit = Number(value)
  return Number.isSafeInteger(limit) && limit > 0 ? limit : 1024
}

interface ResponsesOptions {
  maxOutputTokens?: string
  apiKey?: string
  model?: string
  baseUrl?: string
  serviceTier?: string
}

export class OpenAIResponsesLiveSession extends DuplexSession {
  private options: ResponsesOptions
  private previous?: string
  private controller?: AbortController

  constructor(options: ResponsesOptions = {}) {
    super()
    this.options = options
  }

  async connect() {
    if (!(this.options.apiKey ?? process.env.OPENAI_API_KEY)) throw new LiveError('authentication')
  }

  async reconnect() {
    await this.close()
    this.failure = undefined
    await this.connect()
  }

  protected async generate() {
    this.controller = new AbortController()
    return this.request(responsesInput(this.pending.splice(0)), this.controller.signal)
  }

  private async request(input: object[], signal: AbortSignal): Promise<void> {
    const base = (this.options.baseUrl ?? process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(
      /\/+$/,
      '',
    )
    const url = `${base.endsWith('/v1') ? base : `${base}/v1`}/responses`
    const tier = serviceTier(
      this.options.serviceTier ?? process.env.SKYDIVE_SERVICE_TIER,
      url === 'https://api.openai.com/v1/responses',
    )
    try {
      const response = await fetchStream(url, {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: {
          authorization: `Bearer ${this.options.apiKey ?? process.env.OPENAI_API_KEY}`,
          'content-type': 'application/json',
          accept: 'text/event-stream',
        },
        body: JSON.stringify({
          model: this.options.model ?? process.env.OPENAI_RESPONSES_MODEL ?? DEFAULT_RESPONSES_MODEL,
          service_tier: tier,
          max_output_tokens: responsesTokenLimit(this.options.maxOutputTokens),
          input,
          stream: true,
          previous_response_id: this.previous,
          reasoning: { effort: 'none' },
          prompt_cache_key: 'skydive-browser-dsl-v1',
        }),
      })
      if (signal.aborted) return
      if (!response.ok || !response.body) {
        const error =
          tier && response.status > 400 && response.status < 500 ? await response.text() : await response.body?.cancel()
        if (tier && !signal.aborted && rejectTier(response.status, error)) return this.request(input, signal)
        throw providerError(response.status, response.status >= 500 ? 'connection' : 'response_failed')
      }
      this.stats.started++
      let first = true
      for await (const { data, id: frameId } of sseFrames(response.body, signal)) {
        if (data === '[DONE]') continue
        const event = JSON.parse(data)
        const result = event.response
        if (event.type === 'error' || event.type === 'response.failed' || event.error) {
          const error = result?.error ?? event.error ?? event
          if (tier && first && rejectTier(event.status ?? error.status ?? error.code, error))
            return this.request(input, signal)
          throw providerError(result?.error?.code ?? event.error?.code ?? event.code, 'response_failed')
        }
        if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
          if (first) {
            this.stats.firstTokens++
            first = false
          }
          const id = event.sequence_number ?? event.event_id ?? frameId
          this.delta(event.delta, true, id == null ? undefined : String(id))
        }
        if (event.type === 'response.incomplete' || event.type === 'response.completed') {
          if (result?.usage) this.stats.tokens.push(result.usage)
          if (event.type === 'response.incomplete' && result?.incomplete_details?.reason === 'max_output_tokens') {
            return this.finish('length')
          }
          if (event.type !== 'response.completed' || !result?.id || result.status === 'failed')
            throw new LiveError('response_failed')
          this.previous = result.id
          return this.finish()
        }
      }
      throw new LiveError('connection')
    } catch (error) {
      if (!signal.aborted) throw error instanceof LiveError ? error : new LiveError('connection')
    }
  }

  protected async interrupt() {
    this.controller?.abort()
    this.finish('cancelled')
  }

  async close() {
    await this.cancel()
    this.previous = undefined
  }
}

interface GeminiMessage {
  setupComplete?: object
  usageMetadata?: unknown
  serverContent?: {
    modelTurn?: { parts?: { thought?: boolean; text?: string }[]; finishReason?: string }
    interrupted?: boolean
    finishReason?: string
    turnCompleteReason?: string
    turnComplete?: boolean
  }
}

export class GeminiLiveSession extends SocketSession<GeminiMessage> {
  private interrupted = false
  async connect() {
    const key = this.options.apiKey ?? process.env.GEMINI_API_KEY
    if (!key) throw new Error('Missing GEMINI_API_KEY')
    await this.open(
      this.options.url ??
        'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
      { 'x-goog-api-key': key },
    )
  }
  protected setup() {
    this.send({
      setup: {
        model: `models/${(this.options.model ?? 'gemini-live-2.5-flash-preview').replace(/^models\//, '')}`,
        generationConfig: { responseModalities: ['TEXT'] },
        realtimeInputConfig: {
          automaticActivityDetection: { disabled: true },
          activityHandling: 'START_OF_ACTIVITY_INTERRUPTS',
        },
      },
    })
  }
  protected receive(m: GeminiMessage) {
    if (m.setupComplete) this.ready.resolve()
    if (m.usageMetadata) this.stats.tokens.push(m.usageMetadata)
    const content = m.serverContent
    for (const part of content?.modelTurn?.parts ?? []) if (!part.thought && part.text) this.delta(part.text)
    // Interrupted and turnComplete may arrive in separate server messages.
    // A trailing turnComplete must not terminate the replacement response.
    if (content?.interrupted) this.interrupted = true
    const reason = content?.finishReason ?? content?.modelTurn?.finishReason ?? content?.turnCompleteReason
    if (reason && this.turn) this.turn.stepReason = finishReason(reason)
    if (content?.turnComplete) {
      this.finish(this.interrupted ? 'interrupted' : this.turn?.stepReason)
      this.interrupted = false
    }
  }
  protected async generate() {
    const parts: object[] = []
    for (const { text, image } of this.pending.splice(0)) {
      parts.push({ text })
      if (image) parts.push({ inlineData: { mimeType: 'image/jpeg', data: image.split(',')[1] } })
    }
    this.send({ clientContent: { turns: [{ role: 'user', parts }], turnComplete: true } })
  }
  protected async interrupt() {
    this.send({ realtimeInput: { activityStart: {} } })
    this.send({ realtimeInput: { activityEnd: {} } })
  }
}

type Script = (string | { text: string; delayMs?: number; finishReason?: FinishReason; eventId?: string })[]
export class ScriptedLiveSession extends DuplexSession {
  readonly observations: { text: string; image?: string }[] = []
  private scripts: Script[]
  private controller?: AbortController
  constructor(scripts: Script[]) {
    super()
    this.scripts = [...scripts]
  }
  async connect() {}
  protected async generate() {
    this.observations.push(...this.pending.splice(0))
    this.controller = new AbortController()
    const { signal } = this.controller
    for (const item of this.scripts.shift() ?? []) {
      if (typeof item !== 'string' && item.delayMs) await delay(item.delayMs, undefined, { signal })
      if (signal.aborted) return
      if (typeof item === 'string') this.delta(item)
      else {
        this.delta(item.text, true, item.eventId)
        if (item.finishReason) {
          this.finish(item.finishReason)
          return
        }
      }
    }
    this.finish()
  }
  protected async interrupt() {
    this.controller?.abort()
    this.finish('interrupted')
  }
  async close() {
    await this.cancel()
  }
}
