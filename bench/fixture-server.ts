import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'

export async function fixtureServer() {
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1')
    const name = (searchParams.get('name') ?? '').replace(/[^a-zA-Z0-9_-]/g, '')
    const code = searchParams.get('code')
    let html: string
    if (['/step1', '/step2', '/done'].includes(pathname)) await delay(350)
    switch (pathname) {
      case '/report':
        res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="report.txt"' })
        res.end('Downloaded report')
        return
      case '/canvas':
        html = `<canvas id="art" width="1600" height="400" aria-label="Chart"></canvas>
          <button>Inspect</button><script>
          const ctx = document.querySelector('#art').getContext('2d')
          ctx.fillStyle = '#2878cc'
          ctx.fillRect(0, 0, 1600, 400)
          </script>`
        break
      case '/step1':
        html = `<form action="/step2"><label>Name <input required name="name"></label>
          <button>Next</button></form>`
        break
      case '/step2':
        html = `<form action="/done"><input type="hidden" name="name" value="${name}">
          <label>Code <input required name="code"></label><button>Finish</button></form>`
        break
      case '/done':
        html = name && code === '1234' ? `<button disabled id="done">Completed ${name}</button>` : 'Invalid form'
        break
      case '/rerender':
        html = `<button id="target" onclick="document.body.dataset.clicks++">Apply</button>
          <button onclick="replace()">Refresh</button><script>
          function replace() {
            const el = document.querySelector('#target')
            el.replaceWith(el.cloneNode(true))
            document.body.dataset.replaced = 'yes'
          }
          ${searchParams.has('manual') ? '' : 'setTimeout(replace, 50)'}
          </script>`
        break
      case '/modal':
        html = `<button onclick="document.body.dataset.clicks++">Background</button>
          ${searchParams.has('manual') ? '<button onclick="cover()">Show dialog</button>' : ''}
          <script>function cover() { setTimeout(() => document.body.insertAdjacentHTML('beforeend',
          '<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:white;z-index:9"><button>Dismiss</button></div>'),120) }
          ${searchParams.has('manual') ? '' : 'cover()'}</script>`
        break
      case '/large-spa':
        html =
          `<input aria-label="Filter" oninput="for(const l of document.querySelectorAll('label')) l.hidden=!l.textContent.includes(this.value)">` +
          Array.from(
            { length: 250 },
            (_, i) => `<div><label><input type="checkbox">Item ${String(i + 1).padStart(3, '0')}</label></div>`,
          ).join('')
        break
      default:
        res.writeHead(404).end()
        return
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(`<!doctype html><title>Skydive Browser fixture</title><body data-clicks="0"><main>${html}</main></body>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  }
}
