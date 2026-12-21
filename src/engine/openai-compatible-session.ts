import { isIPv4 } from 'node:net'
import { systemInstruction } from './dsl-instructions.ts'
import { type FinishReason, finishReason } from './dsl-parser.ts'
import { type Frames, type HttpOptions, HttpSession, type Message } from './http-session.ts'
import { LiveError, providerError } from './live-session.ts'

export function compatibleConfig(options: HttpOptions, env: NodeJS.ProcessEnv) {
  const base = URL.parse(options.baseUrl ?? env.OPENAI_COMPATIBLE_BASE_URL ?? '')
  if (!base || !/^https?:$/.test(base.protocol) || base.username || base.password) return
  const host = base.hostname
  const loopback = host === 'localhost' || host === '[::1]' || (isIPv4(host) && host.startsWith('127.'))
  const apiKey = (options.apiKey ?? env.OPENAI_COMPATIBLE_API_KEY)?.trim()
  if (!apiKey && !loopback) return
  base.pathname = `${base.pathname.replace(/\/+$/, '')}/chat/completions`
  const model = options.model || env.OPENAI_COMPATIBLE_MODEL || 'gpt-4o-mini'
  const headers: Record<string, string> = {}
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  return { url: base.href, headers, model }
}

export function openAICompatibleConfigured(env: NodeJS.ProcessEnv) {
  return !!compatibleConfig({}, env)
}

export class OpenAICompatibleLiveSession extends HttpSession {
  private readonly config: ReturnType<typeof compatibleConfig>
  private includeUsage = true

  constructor(options: HttpOptions = {}, env = process.env) {
    super()
    this.config = compatibleConfig(options, env)
  }

  protected validate() {
    if (!this.config) throw new LiveError('authentication')
    return this.config
  }

  protected imageBlock(data: string) {
    return { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${data}` } }
  }

  protected async request(messages: Message[], signal: AbortSignal) {
    const { headers, url, model } = this.validate()
    const body = { model, stream: true, messages: [{ role: 'system', content: systemInstruction }, ...messages] }
    if (!this.includeUsage) return this.post(url, headers, body, signal)
    const response = await this.post(url, headers, { ...body, stream_options: { include_usage: true } }, signal)
    if (response.status !== 400 || !/stream_options/i.test(await response.text())) return response
    this.includeUsage = false
    return this.post(url, headers, body, signal)
  }

  protected async read(frames: Frames, emit: (text: string) => void) {
    let reason: FinishReason | undefined
    let usage: unknown
    for await (const { data } of frames) {
      if (data === '[DONE]') return { reason: reason ?? 'completed', usage }
      const event = JSON.parse(data)
      if (event.error) throw providerError(event.error.code ?? event.error.type, 'response_failed')
      if (event.usage) usage = event.usage
      const choice = event.choices?.[0]
      if (typeof choice?.delta?.content === 'string') emit(choice.delta.content)
      if (choice?.finish_reason) reason = finishReason(choice.finish_reason)
    }
    // Some compatible servers close after finish_reason without a [DONE] frame.
    if (reason) return { reason, usage }
    throw new LiveError('connection')
  }
}
