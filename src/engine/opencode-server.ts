import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { executable } from '../shared/entrypoint.ts'

// One authenticated loopback process per daemon. Port zero is assigned by
// the OS. Never log the child's startup lines: they contain its password.
export class OpenCodeServer {
  private child?: ChildProcess
  private ready?: Promise<{ url: string; authorization: string }>
  private exit?: Promise<void>

  private launch() {
    const command = executable(process.env.OPENCODE_BIN ?? 'opencode', [
      'serve',
      '--port',
      '0',
      '--hostname',
      '127.0.0.1',
    ])
    const child = spawn(...command, {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    this.child = child
    const ready = Promise.withResolvers<{ url: string; authorization: string }>()
    const terminate = () => {
      child.kill('SIGKILL')
    }
    process.once('exit', terminate)
    const timer = setTimeout(() => {
      ready.reject(new Error('OpenCode startup timeout'))
      child.kill('SIGKILL')
    }, 15000)
    let url = ''
    child.once('error', ready.reject)
    this.exit = new Promise<void>(resolve =>
      child.once('close', () => {
        process.off('exit', terminate)
        clearTimeout(timer)
        ready.reject(new Error('OpenCode exited during startup'))
        this.ready = undefined
        this.child = undefined
        resolve()
      }),
    )
    createInterface({ input: child.stdout }).on('line', line => {
      const address = /server listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(line)
      if (address?.[1]) url = address[1]
      const password = /server password (\S+)/.exec(line)?.[1]
      if (url && password) {
        clearTimeout(timer)
        ready.resolve({ url, authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` })
      }
    })
    return ready.promise
  }

  async connect() {
    this.ready ??= this.launch()
    const { url, authorization } = await this.ready
    return async (path: string, body?: object, signal = AbortSignal.timeout(15000)) => {
      const response = await fetch(`${url}/api${path}`, {
        method: body ? 'POST' : 'GET',
        headers: {
          authorization,
          'content-type': 'application/json',
          accept: body ? 'application/json' : 'text/event-stream',
        },
        body: JSON.stringify(body),
        signal,
        redirect: 'error',
      })
      if (!response.ok) {
        await response.body?.cancel()
        throw new Error(`OpenCode ${path}: HTTP ${response.status}`)
      }
      return response
    }
  }

  async close() {
    const child = this.child
    if (!child) return
    child.kill()
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000)
    await this.exit
    clearTimeout(timer)
  }
}
