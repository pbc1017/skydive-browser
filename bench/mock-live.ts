import { once } from 'node:events'
import { WebSocket, WebSocketServer } from 'ws'
import { GeminiLiveSession, OpenAIRealtimeLiveSession } from '../src/engine/live-session.ts'

// A null suffix leaves a response open until the client interrupts it.
export async function mockLive(kind: 'openai' | 'openai-ga' | 'gemini', scripts: (string | null)[][], interval = 3) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('No mock WebSocket port')
  const options = { url: `ws://127.0.0.1:${address.port}`, apiKey: 'fixture' }
  const ai = kind !== 'gemini'
  const ga = kind === 'openai-ga'
  const session = ai ? new OpenAIRealtimeLiveSession(options) : new GeminiLiveSession(options)
  const received: {
    session?: { type?: string; modalities?: string[]; output_modalities?: string[]; instructions?: string }
    item?: { content: unknown[] }
    clientContent?: { turns: { parts: { inlineData?: unknown }[] }[] }
  }[] = []
  const times = { cancelled: 0, resumed: 0, connections: 0 }
  server.on('connection', ws => {
    times.connections++
    let timer: NodeJS.Timeout | undefined
    const send = (m: object) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m))
    }
    const delta = (text: string) =>
      send(
        ai
          ? { type: ga ? 'response.output_text.delta' : 'response.text.delta', delta: text }
          : { serverContent: { modelTurn: { parts: [{ text }] } } },
      )
    const end = (cancelled: boolean) => {
      if (ai) return send({ type: 'response.done', response: { status: cancelled ? 'cancelled' : 'completed' } })
      if (cancelled) send({ serverContent: { interrupted: true } })
      send({ serverContent: { turnComplete: true } })
    }
    if (ai) send({ type: 'session.created', session: ga ? { type: 'realtime' } : {} })
    ws.on('close', () => clearTimeout(timer))
    ws.on('message', raw => {
      const m = JSON.parse(raw.toString())
      received.push(m)
      if (m.type === 'session.update') send({ type: 'session.updated' })
      if (m.setup) send({ setupComplete: {} })
      if (m.type === 'response.cancel' || m.realtimeInput?.activityStart) {
        times.cancelled = performance.now()
        times.resumed = 0
        clearTimeout(timer)
        delta('t1 wait obsolete\n')
        end(true)
      }
      if (m.type !== 'response.create' && !m.clientContent?.turnComplete) return
      if (times.cancelled && !times.resumed) times.resumed = performance.now()
      const script = scripts.shift() ?? []
      function next() {
        const text = script.shift()
        if (text === null) return
        if (text === undefined) return end(false)
        delta(text)
        timer = setTimeout(next, interval)
      }
      next()
    })
  })
  return {
    session,
    received,
    times,
    async close() {
      await session.close()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}
