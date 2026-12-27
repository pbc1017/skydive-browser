import { once } from 'node:events'
import type { TestContext } from 'node:test'
import { WebSocketServer } from 'ws'
import { ResponsesWsSession } from '../src/engine/responses-ws-session.ts'

interface Request {
  type: string
  service_tier?: string
  max_output_tokens?: number
  generate?: boolean
  store?: boolean
  previous_response_id?: string
  input: { role: string; content: string | { text?: string; image_url?: string }[] }[]
}

export async function responsesFixture(
  t: TestContext,
  respond: (request: Request, send: (event: object) => void, id: string) => string | undefined,
  options: { warmup?: boolean; serviceTier?: string; maxOutputTokens?: string } = {},
) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    for (const socket of server.clients) socket.terminate()
    await new Promise<void>(resolve => server.close(() => resolve()))
  })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  const requests: Request[] = []
  let connections = 0
  server.on('connection', socket => {
    connections++
    const send = (event: object) => socket.send(JSON.stringify(event))
    socket.on('message', data => {
      const request = JSON.parse(data.toString()) as Request
      requests.push(request)
      const id = `r${requests.length}`
      const text = respond(request, send, id)
      if (text === undefined) return
      send({ type: 'response.created', response: { id } })
      if (text) send({ type: 'response.output_text.delta', delta: text })
      send({ type: 'response.completed', response: { id, status: 'completed' } })
    })
  })
  const url = `ws://127.0.0.1:${address.port}`
  const ws = new ResponsesWsSession({ url, apiKey: 'fixture', ...options })
  return {
    url,
    server,
    ws,
    requests,
    get connections() {
      return connections
    },
  }
}
