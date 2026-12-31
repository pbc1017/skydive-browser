import { systemInstruction } from './dsl-instructions.ts'
import {
  DEFAULT_RESPONSES_MODEL,
  LiveError,
  providerError,
  rejectTier,
  responsesInput,
  responsesTokenLimit,
  SocketSession,
  serviceTier,
} from './live-session.ts'

const connectTimeoutMs = 5000

interface Event {
  type: string
  status?: number
  error?: { status?: number; code?: string }
  response?: {
    id?: string
    status?: string
    usage?: unknown
    error?: Event['error']
    incomplete_details?: { reason?: string }
  }
  response_id?: string
  sequence_number?: number
  delta?: string
}

export class SteerUnavailable extends Error {}

export interface WsOptions {
  maxOutputTokens?: string
  model?: string
  apiKey?: string
  url?: string
  warmup?: boolean
  serviceTier?: string
}

export class ResponsesWsSession extends SocketSession<Event> {
  readonly supportsSteer = true
  lastSendAt?: number
  private warming = false
  private previous?: string
  private current?: string
  private first = false
  private steerFrom?: string
  private deadline?: NodeJS.Timeout
  private restart = false
  private readonly warm: boolean
  private readonly tier?: string
  private readonly maxOutputTokens: number
  private retryInput?: object[]
  onIdleError?: () => void

  constructor(options: WsOptions = {}) {
    super(options)
    this.warm = options.warmup ?? false
    this.maxOutputTokens = responsesTokenLimit(options.maxOutputTokens)
    this.tier = options.serviceTier ?? process.env.SKYDIVE_SERVICE_TIER
  }

  protected override fail(error: unknown) {
    super.fail(error)
    this.onIdleError?.()
  }

  prepare = () => {
    void this.connect().catch(() => {}) // connect below observes setup failures
  }

  async connect() {
    const key = this.options.apiKey ?? process.env.OPENAI_API_KEY
    if (!key) throw new LiveError('authentication')
    if (this.failure) throw this.failure
    await this.open(
      this.options.url ?? 'wss://api.openai.com/v1/responses',
      {
        Authorization: `Bearer ${key}`,
      },
      connectTimeoutMs,
    )
  }

  private create(input: object[], warmup = false) {
    if (!warmup) this.lastSendAt = performance.now()
    const tier = serviceTier(this.tier, !this.options.url || this.options.url === 'wss://api.openai.com/v1/responses')
    this.retryInput = tier ? input : undefined
    this.send({
      type: 'response.create',
      service_tier: tier,
      model: this.options.model ?? process.env.OPENAI_RESPONSES_MODEL ?? DEFAULT_RESPONSES_MODEL,
      store: false,
      max_output_tokens: this.maxOutputTokens,
      generate: warmup ? false : undefined,
      previous_response_id: this.previous,
      reasoning: { effort: 'none' },
      prompt_cache_key: 'skydive-browser-dsl-v1',
      input: this.previous ? input : [{ role: 'developer', content: systemInstruction }, ...input],
    })
    if (!warmup) {
      clearTimeout(this.deadline)
      this.deadline = setTimeout(() => this.fail(new LiveError('timeout')), connectTimeoutMs)
    }
  }

  protected setup() {
    this.warming = this.warm
    if (this.warming) this.create([], true)
    else this.ready.resolve()
  }

  protected async generate() {
    if (this.restart) throw new SteerUnavailable()
    const input = responsesInput(this.pending.splice(0))
    if (!this.steerFrom) return this.create(input)
    // Only the server creates the continuation. Bound the wait for its created event.
    this.lastSendAt = performance.now()
    this.send({ type: 'response.steer', previous_response_id: this.steerFrom, input })
    this.deadline = setTimeout(() => this.fail(new SteerUnavailable()), 2000)
  }

  protected async interrupt() {
    // End the local consumer immediately; keep the wire alive for the next AX.
    if (!this.current) this.restart = true
    this.steerFrom = this.current
    this.retryInput = undefined
    this.current = undefined
    clearTimeout(this.deadline)
    this.finish('cancelled')
  }

  protected override socketError(type: string, code: unknown) {
    if (type === 'response.steer.failed' || code === 'steering_not_supported') return new SteerUnavailable()
    return super.socketError(type, code)
  }

  protected override retryRequest(event: Event) {
    if (!this.retryInput || !(event.error || event.type === 'error' || event.type === 'response.failed')) return false
    const id = event.response?.id ?? event.response_id
    if (id && (id === this.previous || (this.current && id !== this.current))) return false
    const error = event.error ?? event.response?.error
    if (
      !rejectTier(event.status ?? error?.status ?? error?.code, error ?? (event.type === 'error' ? event : undefined))
    )
      return false
    this.current = undefined
    this.create(this.retryInput, this.warming)
    return true
  }

  protected receive(event: Event) {
    const { type, response, delta } = event
    const id = response?.id ?? event.response_id
    if (type === 'response.steer.failed' || type === 'response.steer.pending') return this.fail(new SteerUnavailable())
    if (type === 'error') throw new LiveError('connection')
    if (this.restart || (id && (id === this.steerFrom || id === this.previous))) return
    if (type === 'response.created') {
      if (!id || this.current) throw new LiveError('connection')
      clearTimeout(this.deadline)
      this.current = id
      this.first = true
      if (!this.warming) this.stats.started++
      return
    }
    // Text events need not carry a response ID. Ignore even untagged output
    // between cancellation and the successor's response.created.
    if (this.current && id && id !== this.current) return
    if (
      type === 'response.incomplete' &&
      this.current &&
      !this.warming &&
      response?.incomplete_details?.reason === 'max_output_tokens'
    ) {
      if (response.usage) this.stats.tokens.push(response.usage)
      this.retryInput = undefined
      this.current = this.steerFrom = undefined
      return this.finish('length')
    }
    if (type === 'response.failed' || type === 'response.incomplete')
      throw providerError(response?.error?.code ?? response?.error?.status, 'response_failed')
    if (!this.current) return
    if (type === 'response.output_text.delta' && !this.warming && typeof delta === 'string' && delta) {
      this.retryInput = undefined
      if (this.first) this.stats.firstTokens++
      this.first = false
      this.delta(delta, true, event.sequence_number?.toString())
    }
    if (type !== 'response.completed') return
    if (!response?.id || (response.status && response.status !== 'completed')) throw new LiveError('connection')
    if (response.usage) this.stats.tokens.push(response.usage)
    this.previous = response.id
    this.retryInput = undefined
    this.current = this.steerFrom = undefined
    if (this.warming) {
      this.warming = false
      this.ready.resolve()
    } else this.finish()
  }

  override async close() {
    this.retryInput = undefined
    clearTimeout(this.deadline)
    this.current = this.previous = this.steerFrom = undefined
    this.restart = false
    await super.close()
  }
}
