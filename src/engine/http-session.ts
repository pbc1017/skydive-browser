import type { FinishReason } from './dsl-parser.ts'
import { DuplexSession, fetchStream, LiveError, providerError } from './live-session.ts'
import { sseFrames } from './sse.ts'

export interface HttpOptions {
  apiKey?: string
  baseUrl?: string
  model?: string
}

export interface Message {
  role: 'user' | 'assistant'
  content: string | object[]
}

export type Frames = AsyncIterable<{ data: string }>

export abstract class HttpSession extends DuplexSession {
  readonly usesMessageHistory = true
  private history: Message[] = []
  private controller?: AbortController

  protected abstract validate(): void
  protected abstract imageBlock(data: string): object
  protected abstract request(messages: Message[], signal: AbortSignal): Promise<Response>
  protected abstract read(
    frames: Frames,
    emit: (text: string) => void,
  ): Promise<{ reason: FinishReason; usage?: unknown }>

  async connect() {
    this.validate()
  }

  async reconnect(error?: unknown) {
    // A rejected request cannot be fixed by reconnecting with the same parameters.
    if (error instanceof LiveError && error.code !== 'connection' && error.code !== 'timeout') throw error
    await this.close()
    this.failure = undefined
    await this.connect()
  }

  protected post(url: string, headers: Record<string, string>, body: object, signal: AbortSignal) {
    signal.throwIfAborted()
    return fetchStream(url, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: { ...headers, 'content-type': 'application/json', accept: 'text/event-stream' },
      body: JSON.stringify(body),
    })
  }

  private userMessage(): Message {
    const input = this.pending.splice(0)
    if (!input.some(item => item.image)) return { role: 'user', content: input.map(item => item.text).join('\n') }
    const content: object[] = []
    for (const { text, image } of input) {
      if (text) content.push({ type: 'text', text })
      if (image) content.push(this.imageBlock(image.replace(/^data:image\/jpeg;base64,/, '')))
    }
    return { role: 'user', content }
  }

  protected async generate() {
    this.validate()
    this.controller = new AbortController()
    const { signal } = this.controller
    const user = this.userMessage()
    try {
      const response = await this.request([...this.history, user], signal)
      if (signal.aborted) return
      if (!response.ok || !response.body) {
        if (!response.bodyUsed) await response.body?.cancel()
        if (response.status === 408 || response.status === 504) throw new LiveError('timeout')
        throw providerError(response.status, response.status >= 500 ? 'connection' : 'response_failed')
      }
      this.stats.started++
      let answer = ''
      const { reason, usage } = await this.read(sseFrames(response.body, signal), text => {
        if (signal.aborted || !text) return
        if (!answer) this.stats.firstTokens++
        answer += text
        this.delta(text)
      })
      if (signal.aborted) return
      if (usage) this.stats.tokens.push(usage)
      // Commit a pair only after the provider confirms the whole response.
      if (reason === 'completed' && answer) this.history.push(user, { role: 'assistant', content: answer })
      this.finish(reason)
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
    this.history = []
  }
}
