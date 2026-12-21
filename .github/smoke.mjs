import '../test/isolate.ts'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { chromium } from 'playwright-core'

const node = process.execPath
const profile = await mkdtemp(join(tmpdir(), 'skydive-smoke-'))
try {
  const browser = await chromium.launchPersistentContext(profile, { args: ['--remote-debugging-port=0'] })
  try {
    const [port] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)
    assert.match(port, /^\d+$/)
    process.env.SKYDIVE_BROWSER_CDP_URL = `http://127.0.0.1:${port}`
    await smoke(['src/broker/daemon.ts'], 'src/cli.ts', 'src/mcp.ts')
    await smoke(['dist/cli.js', 'daemon'], 'dist/cli.js', 'dist/mcp.js')
  } finally {
    await browser.close()
  }
} finally {
  await rm(profile, { recursive: true, force: true, maxRetries: 3 })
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
