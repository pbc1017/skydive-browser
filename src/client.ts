export const localDaemon = 'http://127.0.0.1:9340'

export function daemonUrl() {
  return process.env.SKYDIVE_BROWSER_DAEMON_URL || process.env.SKYDIVE_BROWSER_URL || localDaemon
}

export async function request(path: string, body?: object, signal?: AbortSignal) {
  if (body && (path === '/dsl' || path.endsWith('/snapshot'))) body = { compact: true, ...body }
  const response = await fetch(new URL(path, daemonUrl()), {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    body: body && JSON.stringify(body),
    signal,
  })
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${text}`)
  return text
}
