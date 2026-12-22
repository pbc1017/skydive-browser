import '../test/isolate.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium } from 'playwright-core'

const node = process.execPath
const profile = await mkdtemp(join(tmpdir(), 'skydive-smoke-'))
try {
  const port = await freeLoopbackPort()
  const cdpUrl = `http://127.0.0.1:${port}`
  const browser = await chromium.launchPersistentContext(profile, { args: [`--remote-debugging-port=${port}`] })
  try {
    await waitForCdp(cdpUrl)
    process.env.SKYDIVE_BROWSER_CDP_URL = cdpUrl
    await smoke(['src/broker/daemon.ts'], 'src/cli.ts', 'src/mcp.ts')
    await smoke(['dist/cli.js', 'daemon'], 'dist/cli.js', 'dist/mcp.js')
  } finally {
    await browser.close()
  }
} finally {
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
}

async function freeLoopbackPort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address()
  await new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve())))
  return port
}

async function waitForCdp(cdpUrl) {
  const versionUrl = `${cdpUrl}/json/version`
  const signal = AbortSignal.timeout(10000)
  let lastError
  while (!signal.aborted) {
    try {
      const response = await fetch(versionUrl, { signal })
      const version = await response.json()
      if (response.ok && typeof version.webSocketDebuggerUrl === 'string') return
      lastError = new Error(`CDP version endpoint returned HTTP ${response.status} without a usable debugger URL`)
    } catch (error) {
      if (!signal.aborted) lastError = error
    }
    await setTimeout(100)
  }
  throw new Error(`Chromium CDP endpoint did not become ready at ${versionUrl}`, { cause: lastError })
}

async function smoke(daemonArgs, cli, mcp) {
  const run = arg => execFileSync(node, [cli, arg], { encoding: 'utf8', timeout: 10000 })
  assert.match(run('--help'), /Usage: skydive-browser/)
  const daemon = spawn(node, daemonArgs, {
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
    timeout: 30000,
  })
  const closed = once(daemon, 'close')
  try {
    const lines = createInterface({ input: daemon.stdout })
    const { value } = await lines[Symbol.asyncIterator]().next()
    const url = /^Skydive Browser: (http:\/\/127\.0\.0\.1:\d+)$/.exec(value)?.[1]
    assert.ok(url, 'Daemon failed to report its listening address')
    process.env.SKYDIVE_BROWSER_DAEMON_URL = url
    assert.equal(JSON.parse(run('status')).ok, true)
    for (const args of [[mcp], [cli, 'mcp']]) {
      const client = new Client({ name: 'smoke', version: '1' })
      try {
        await client.connect(new StdioClientTransport({ command: node, args, env: process.env }))
        const { tools } = await client.listTools()
        assert.ok(tools.some(tool => tool.name === 'run_dsl'))
      } finally {
        await client.close()
      }
    }
    console.log(`Passed: ${daemonArgs.join(' ')}, ${cli} --help/status/mcp, ${mcp}`)
  } finally {
    daemon.kill()
    await closed
  }
}
