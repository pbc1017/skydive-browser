import { once } from 'node:events'
import { createServer } from 'node:http'
import type { TestContext } from 'node:test'

export async function serve(t: TestContext, html: string) {
  const server = createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html>${html}`)
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('Missing server address')
  return `http://127.0.0.1:${addr.port}`
}

export const form = `<form onsubmit="event.preventDefault(); this.dataset.answer=this.person.value+':'+this.color.value">
  <input aria-label="Name" name=person>
  <select aria-label="Color" name=color><option>Red</option><option>Blue</option></select>
  <label><input type=checkbox>Agree</label><label><input type=radio>Option</label>
  <input aria-label="Login" type=password value="fixture-only">
  <button>Send</button></form>`
