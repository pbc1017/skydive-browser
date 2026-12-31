import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { providers } from '../config/env.ts'
import { AnthropicLiveSession } from './anthropic-session.ts'
import { type FinishReason, finishReason, type StreamChunk } from './dsl-parser.ts'
import {
  DEFAULT_RESPONSES_MODEL,
  fetchStream,
  GeminiLiveSession,
  LiveError,
  type LiveSession,
  type LiveStats,
  OpenAIRealtimeLiveSession,
  OpenAIResponsesLiveSession,
  OpenCodeServeLiveSession,
  openCodeModel,
  providerError,
  SocketSession,
} from './live-session.ts'
import { compatibleConfig, OpenAICompatibleLiveSession } from './openai-compatible-session.ts'
import type { OpenCodeServer } from './opencode-server.ts'
import { ResponsesWsSession, SteerUnavailable, type WsOptions } from './responses-ws-session.ts'

export * from './live-session.ts'
export { openAICompatibleConfigured } from './openai-compatible-session.ts'
export { AnthropicLiveSession, OpenAICompatibleLiveSession }

export type Provider = (typeof providers)[number]

export function canonicalProvider(provider: Provider) {
  if (provider === 'openai' || provider === 'terra') return 'openai-responses'
  if (provider === 'claude') return 'anthropic'
  if (provider === 'chat-completions') return 'openai-compatible'
  return provider
}

function autoProvider(env: NodeJS.ProcessEnv) {
  if (env.OPENAI_API_KEY) return 'openai-responses'
  if (env.ANTHROPIC_API_KEY) return 'anthropic'
  if (env.GEMINI_API_KEY) return 'gemini'
  if (env.OPENAI_COMPATIBLE_BASE_URL) return 'openai-compatible'
}

function hasOpenCode(env: NodeJS.ProcessEnv) {
  if (env.OPENCODE_BIN || env.SKYDIVE_BROWSER_OPENCODE_FALLBACK === '1') return true
  // Spreading process.env into a plain object loses Windows' case-insensitive lookup.
  const searchPath = process.platform === 'win32' ? (env.PATH ?? env.Path) : env.PATH
  return searchPath?.split(delimiter).some(dir => {
    if (!dir) return false
    const path = join(dir, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch {
      return false
    }
  })
}

function wsOptions(env: NodeJS.ProcessEnv, model?: string) {
  if (
    env.SKYDIVE_TRANSPORT === 'sse' ||
    !/^https:\/\/api\.openai\.com(?:\/v1)?\/*$/.test(env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1')
  )
    return
  return {
    apiKey: env.OPENAI_API_KEY,
    model: model ?? env.OPENAI_RESPONSES_MODEL ?? DEFAULT_RESPONSES_MODEL,
    warmup: env.SKYDIVE_WS_WARMUP === '1',
    maxOutputTokens: env.SKYDIVE_MAX_OUTPUT_TOKENS,
    serviceTier: env.SKYDIVE_SERVICE_TIER,
  }
}

// A socket is handed out once, never returned with another task's history.
export class ResponsesWsPool {
  private idle?: { session: ResponsesWsSession; options: WsOptions; timer: NodeJS.Timeout }
  private stopped = false
  private readonly create: (options: WsOptions) => ResponsesWsSession

  constructor(create = (options: WsOptions) => new ResponsesWsSession(options)) {
    this.create = create
  }

  start(env: NodeJS.ProcessEnv) {
    const options = wsOptions(env)
    if (options?.apiKey && !this.idle) this.fill(options)
  }

  private fill(options: WsOptions) {
    if (this.stopped || !options.apiKey) return
    const session = this.create(options)
    const discard = () => {
      if (this.idle?.session === session) void this.release()?.session.close()
    }
    this.idle = { session, options, timer: setTimeout(discard, 50_000).unref() }
    session.onIdleError = discard
    void session.connect().catch(discard)
  }

  private release() {
    const idle = this.idle
    if (idle) {
      this.idle = undefined
      clearTimeout(idle.timer)
      idle.session.onIdleError = undefined
    }
    return idle
  }

  take(options: WsOptions) {
    const idle = this.release()
    this.fill(options)
    if (!idle) return
    const old = idle.options
    if (
      old.apiKey === options.apiKey &&
      old.maxOutputTokens === options.maxOutputTokens &&
      old.model === options.model &&
      old.warmup === options.warmup &&
      old.serviceTier === options.serviceTier
    )
      return idle.session
    void idle.session.close()
  }

  async stop() {
    this.stopped = true
    await this.release()?.session.close()
  }
}

export function liveProvider(
  provider: Provider = 'auto',
  model?: string,
  server?: OpenCodeServer,
  env = process.env,
  pool?: ResponsesWsPool,
): LiveSession {
  const selected = canonicalProvider(provider)
  if (selected === 'auto' || selected === 'openai-responses') {
    const name = selected === 'auto' ? autoProvider(env) : selected
    const opencode =
      selected === 'auto' && (!name || hasOpenCode(env))
        ? new OpenCodeServeLiveSession(openCodeModel(env), server)
        : undefined
    if (name !== 'openai-responses')
      return new AutoSession({ primary: name && { name, session: liveProvider(name, model, server, env) }, opencode })
    const options = {
      model: model ?? env.OPENAI_RESPONSES_MODEL,
      maxOutputTokens: env.SKYDIVE_MAX_OUTPUT_TOKENS,
      apiKey: env.OPENAI_API_KEY,
      serviceTier: env.SKYDIVE_SERVICE_TIER,
    }
    const baseUrl = env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'
    const session = new OpenAIResponsesLiveSession({ ...options, baseUrl })
    const config = wsOptions(env, model)
    const ws = config ? (pool?.take(config) ?? new ResponsesWsSession(config)) : undefined
    if (!ws && selected !== 'auto') return session
    return new AutoSession({ ws, primary: { name, session }, opencode })
  }
  if (selected === 'openai-realtime')
    return new OpenAIRealtimeLiveSession({ model: model ?? env.OPENAI_REALTIME_MODEL, apiKey: env.OPENAI_API_KEY })
  if (selected === 'anthropic') return new AnthropicLiveSession({ model }, env)
  if (selected === 'openai-compatible') return new OpenAICompatibleLiveSession({ model }, env)
  if (selected === 'gemini') return new GeminiLiveSession({ model, apiKey: env.GEMINI_API_KEY })
  return new OpenCodeServeLiveSession(model ?? openCodeModel(env), server)
}

export class ProviderInterrupted extends Error {}

export function transportOf(provider: LiveSession | StreamingProvider): string {
  if (provider instanceof AutoSession) return provider.transport
  if (provider instanceof SocketSession) return 'ws'
  if (provider instanceof OpenCodeServeLiveSession) return 'opencode'
  return 'sse'
}

export async function connectBeforeSend(live: LiveSession, signal: AbortSignal) {
  try {
    await live.connect()
  } catch (error) {
    if (
      signal.aborted ||
      live instanceof AutoSession ||
      !(error instanceof LiveError) ||
      (error.code !== 'connection' && error.code !== 'timeout')
    )
      throw error
    if (live.reconnect) await live.reconnect(error)
    else await live.connect()
  }
}

interface Tiers {
  ws?: ResponsesWsSession
  primary?: { name: NonNullable<ReturnType<typeof autoProvider>>; session: LiveSession }
  responses?: LiveSession
  opencode?: LiveSession
}
export class AutoSession implements LiveSession {
  private active: LiveSession
  private pendingSocket?: ResponsesWsSession
  private previousStats?: LiveStats
  private readonly tiers: Tiers
  private closed = false
  fallbackReason?: string
  get transport(): string {
    return transportOf(this.active)
  }
  get providerUsed() {
    return this.active === this.tiers.opencode ? 'opencode' : (this.tiers.primary?.name ?? 'openai-responses')
  }
  get usesMessageHistory() {
    return this.active.usesMessageHistory
  }
  get prepare() {
    return this.pendingSocket?.prepare
  }
  get supportsSteer() {
    return this.active.supportsSteer
  }
  get lastSendAt() {
    return this.active.lastSendAt
  }
  get canFallback() {
    return this.active === this.tiers.ws || (!!this.tiers.opencode && this.active !== this.tiers.opencode)
  }
  get stats(): LiveStats | undefined {
    const prior = this.previousStats
    const current = this.active.stats
    if (!prior || !current) return current ?? prior
    return {
      prompts: prior.prompts + current.prompts,
      started: prior.started + current.started,
      firstTokens: prior.firstTokens + current.firstTokens,
      deltas: prior.deltas + current.deltas,
      interruptions: prior.interruptions + current.interruptions,
      cost: prior.cost + current.cost,
      tokens: [...prior.tokens, ...current.tokens],
    }
  }

  constructor(tiers: Tiers) {
    this.tiers = tiers
    this.pendingSocket = tiers.ws
    const first = tiers.primary?.session ?? tiers.responses ?? tiers.opencode
    if (!first) throw new Error('No provider available')
    this.active = first
    if (first === tiers.opencode) this.fallbackReason = 'missing_key'
  }
  private async advance(error: unknown) {
    if (this.closed) throw error
    const socket = this.active === this.tiers.ws ? this.tiers.ws : undefined
    if (socket && error instanceof SteerUnavailable) {
      try {
        return await socket.reconnect()
      } catch {
        // A failed fresh handshake takes the same SSE path as a lost connection.
      }
    }
    const reason = error instanceof LiveError ? error.code : 'connection'
    if (!['authentication', 'quota', 'connection', 'timeout'].includes(reason)) throw error
    const next = socket ? this.tiers.primary?.session : this.tiers.opencode
    if (this.closed || !next || this.active === next) throw error
    this.fallbackReason = reason
    await this.active.close()
    if (this.closed) throw error
    this.previousStats = this.stats
    this.active = next
    await this.connect()
  }
  async connect() {
    if (this.closed) throw new LiveError('connection')
    if (this.pendingSocket) {
      this.active = this.pendingSocket
      this.pendingSocket = undefined
    }
    try {
      await this.active.connect()
    } catch (error) {
      await this.advance(error)
    }
  }
  async reconnect(error?: unknown) {
    if (this.active !== this.tiers.opencode) return this.advance(error)
    if (this.active.reconnect) return this.active.reconnect()
    await this.active.cancel()
    await this.active.connect()
  }
  pushObservation(text: string, image?: string) {
    return this.active.pushObservation(text, image)
  }
  pushSteer(text: string) {
    return this.active.pushSteer(text)
  }
  async *streamResponse(signal?: AbortSignal) {
    try {
      yield* this.active.streamResponse(signal)
    } catch (error) {
      if (signal?.aborted || !this.canFallback) throw error
      throw new ProviderInterrupted('Provider interrupted', { cause: error })
    }
  }
  cancel() {
    return this.active.cancel()
  }
  close() {
    this.closed = true
    void this.pendingSocket?.close()
    return this.active.close()
  }
}

export type { StreamChunk }
export interface StreamOptions {
  signal?: AbortSignal
  model?: string
}
export interface StreamingProvider {
  readonly tokens?: unknown[]
  stream(prompt: string, opts?: StreamOptions): AsyncIterable<StreamChunk>
}

export class ScriptedStreamProvider implements StreamingProvider {
  private chunks: (string | { text: string; delayMs?: number; finishReason?: FinishReason })[]
  constructor(chunks: ScriptedStreamProvider['chunks']) {
    this.chunks = chunks
  }
  async *stream(_prompt: string, { signal }: StreamOptions = {}) {
    for (const [seq, item] of this.chunks.entries()) {
      signal?.throwIfAborted()
      if (typeof item !== 'string' && item.delayMs) await delay(item.delayMs, undefined, { signal })
      yield {
        seq,
        text: typeof item === 'string' ? item : item.text,
        finishReason: typeof item === 'string' ? undefined : item.finishReason,
      }
      if (typeof item !== 'string' && item.finishReason) return
    }
    yield { seq: this.chunks.length, text: '', finishReason: 'completed' as const }
  }
}

async function* sse(url: string, headers: Record<string, string>, body: object, signal?: AbortSignal) {
  const response = await fetchStream(url, {
    method: 'POST',
    signal,
    headers: { ...headers, 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
  })
  if (!response.ok || !response.body)
    throw providerError(response.status, response.status >= 500 ? 'connection' : 'response_failed')
  const input = Readable.from(response.body)
  const lines = createInterface({ input, crlfDelay: Infinity })
  let data: string[] = []
  let id: string | undefined
  const events = new Map<string, string>()
  try {
    for await (const line of lines) {
      if (line.startsWith('id:')) id = line.slice(3).trimStart()
      if (line.startsWith('data:')) data.push(line.slice(5).trimStart())
      if (line) continue
      const eventId = id
      id = undefined
      if (!data.length) continue
      const payload = data.join('\n')
      data = []
      if (eventId) {
        const previous = events.get(eventId)
        if (previous !== undefined && previous !== payload) throw new LiveError('response_failed')
        if (previous !== undefined) continue
        events.set(eventId, payload)
      }
      if (payload === '[DONE]') return
      const event = JSON.parse(payload)
      if (event.error) throw providerError(event.error.code ?? event.error.status, 'response_failed')
      yield event
    }
    if (data.length) throw new LiveError('connection')
  } finally {
    lines.close()
    input.destroy()
  }
}

export class OpenAICompatibleStreamProvider implements StreamingProvider {
  readonly tokens: unknown[] = []
  private env: NodeJS.ProcessEnv
  constructor(env = process.env) {
    this.env = env
  }
  async *stream(prompt: string, { signal, model: override }: StreamOptions = {}) {
    const config = compatibleConfig({ model: override }, this.env)
    if (!config) throw new LiveError('authentication')
    const { url, headers, model } = config
    let seq = 0
    let reason: FinishReason = 'interrupted'
    for await (const event of sse(
      url,
      headers,
      { model, stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: prompt }] },
      signal,
    )) {
      if (event.usage) this.tokens.push(event.usage)
      const text = event.choices?.[0]?.delta?.content
      if (event.choices?.[0]?.finish_reason) reason = finishReason(event.choices[0].finish_reason)
      if (typeof text === 'string' && text) yield { seq: seq++, text }
    }
    yield { seq, text: '', finishReason: reason }
  }
}

export class GeminiStreamProvider implements StreamingProvider {
  async *stream(prompt: string, { signal, model = 'gemini-2.5-flash' }: StreamOptions = {}) {
    const key = process.env.GEMINI_API_KEY
    if (!key) throw new Error('Missing GEMINI_API_KEY')
    let seq = 0
    let reason: FinishReason = 'interrupted'
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
    for await (const event of sse(
      url,
      { 'x-goog-api-key': key },
      { contents: [{ role: 'user', parts: [{ text: prompt }] }] },
      signal,
    )) {
      if (event.candidates?.[0]?.finishReason) reason = finishReason(event.candidates[0].finishReason)
      for (const part of event.candidates?.[0]?.content?.parts ?? []) {
        if (!part.thought && typeof part.text === 'string') yield { seq: seq++, text: part.text }
      }
    }
    yield { seq, text: '', finishReason: reason }
  }
}
