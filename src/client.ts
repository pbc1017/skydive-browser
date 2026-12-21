export async function request(path: string, body?: object, signal?: AbortSignal) {
  const base = process.env.SKYDIVE_BROWSER_DAEMON_URL ?? 'http://127.0.0.1:9340'
  if (body && (path === '/dsl' || path.endsWith('/snapshot'))) body = { compact: true, ...body }
  const response = await fetch(new URL(path, base), {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal,
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`)
  return text
}
