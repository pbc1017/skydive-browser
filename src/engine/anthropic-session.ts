import { systemInstruction } from './dsl-instructions.ts'
import { type FinishReason, finishReason } from './dsl-parser.ts'
import { type Frames, type HttpOptions, HttpSession, type Message } from './http-session.ts'
import { LiveError, providerError } from './live-session.ts'

export class AnthropicLiveSession extends HttpSession {
  private readonly apiKey: string
  private readonly url: string
  private readonly model: string

  constructor(options: HttpOptions = {}, env = process.env) {
    super()
    this.apiKey = options.apiKey ?? env.ANTHROPIC_API_KEY ?? ''
    const base = options.baseUrl || env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'
    this.url = `${base.replace(/\/+$/, '')}/v1/messages`
    this.model = options.model || env.ANTHROPIC_MODEL || 'claude-haiku-4-5'
  }

  protected validate() {
    if (!this.apiKey) throw new LiveError('authentication')
  }

  protected imageBlock(data: string) {
    return { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } }
  }

  protected request(messages: Message[], signal: AbortSignal) {
    return this.post(
      this.url,
      { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
      {
        model: this.model,
        stream: true,
        max_tokens: 2048,
        system: [{ type: 'text', text: systemInstruction, cache_control: { type: 'ephemeral' } }],
        messages,
      },
      signal,
    )
  }

  protected async read(frames: Frames, emit: (text: string) => void) {
    let reason: FinishReason | undefined
    let usage: Record<string, number> | undefined
    for await (const { data } of frames) {
      const event = JSON.parse(data)
      if (event.type === 'error' || event.error) {
        const code = event.error?.type
        throw providerError(
          code,
          code === 'overloaded_error' || code === 'api_error' ? 'connection' : 'response_failed',
        )
      }
      // message_delta reports cumulative output tokens, not a per-event increment.
      const tokens = event.type === 'message_start' ? event.message?.usage : event.usage
      if (tokens) {
        usage ??= {}
        for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
          if (typeof tokens[key] === 'number') usage[key] = tokens[key]
        }
      }
      if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
        if (typeof event.delta.text !== 'string') throw new LiveError('connection')
        emit(event.delta.text)
      }
      if (event.type === 'message_delta' && event.delta?.stop_reason) {
        const stop = event.delta.stop_reason
        if (stop === 'stop_sequence') reason = 'completed'
        else if (stop === 'model_context_window_exceeded') reason = 'length'
        else if (stop === 'pause_turn') reason = 'interrupted'
        else reason = finishReason(stop)
      }
      if (event.type === 'message_stop' && reason) return { reason, usage }
    }
    throw new LiveError('connection')
  }
}
