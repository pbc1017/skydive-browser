#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { request } from './client.ts'
import { configuredProvider } from './config/env.ts'

const usage =
  'Usage: skydive-browser daemon|mcp|status|dsl|stream|bench|browser_profiles|tab_focus|tab_eval|wait_url [--agent id] [--tab id ... | --url URL [--profile name] [--wait-until state] [--no-close-on-done]] [text]'
const {
  positionals: [command, ...args],
  values,
} = parseArgs({
  allowPositionals: true,
  allowNegative: true,
  options: {
    help: { type: 'boolean', short: 'h' },
    agent: { type: 'string', default: process.env.SKYDIVE_BROWSER_AGENT_ID ?? 'cli' },
    tab: { type: 'string', multiple: true },
    url: { type: 'string' },
    profile: { type: 'string' },
    'wait-until': { type: 'string' },
    'close-on-done': { type: 'boolean' },
    provider: { type: 'string' },
    model: { type: 'string' },
    'allow-destructive': { type: 'boolean' },
    verbose: { type: 'boolean' },
    async: { type: 'boolean' },
  },
})
switch (values.help ? 'help' : command) {
  case 'help':
    console.log(usage)
    break
  case 'daemon':
    await (await import('./daemon.ts')).startDaemon()
    break
  case 'mcp':
    await (await import('./mcp.ts')).startMcp()
    break
  case 'status':
    console.log(await request('/health'))
    break
  case 'browser_profiles':
    console.log(await request('/profiles'))
    break
  case 'tab_focus':
  case 'tab_eval':
  case 'wait_url': {
    const [tab] = values.tab ?? []
    if (!tab || values.tab?.length !== 1) throw new Error('Supply one leased --tab')
    const agentId = values.agent
    if (command === 'wait_url') {
      const [pattern, timeout = '10000'] = args
      if (!pattern || args.length > 2 || !/^\d+$/.test(timeout)) throw new Error('Expected pattern [timeoutMs]')
      const dsl = `t1 wait_url ${JSON.stringify(pattern)} ${timeout}`
      console.log(await request('/dsl', { agentId, tabIds: [tab], dsl }))
    } else {
      const op = command === 'tab_focus' ? 'focus' : 'eval'
      const expression = op === 'eval' ? args.join(' ') : undefined
      console.log(await request(`/tabs/${encodeURIComponent(tab)}/${op}`, { agentId, expression }))
    }
    break
  }
  case 'bench':
    await import('./bench.ts')
    break
  case 'dsl':
  case 'stream': {
    let text = args.join(' ')
    if (!text && !process.stdin.isTTY) {
      process.stdin.setEncoding('utf8')
      for await (const chunk of process.stdin) text += chunk
    }
    if (!text.trim()) throw new Error('Supply a command string or stdin')
    console.log(
      await request(`/${command}`, {
        agentId: values.agent,
        tabIds: values.tab,
        allowDestructive: values['allow-destructive'],
        ...(command === 'dsl'
          ? { dsl: text, verbose: values.verbose }
          : {
              task: text,
              url: values.url,
              profile: values.profile,
              waitUntil: values['wait-until'],
              closeOnDone: values['close-on-done'],
              provider: values.provider ?? configuredProvider(),
              model: values.model,
              async: values.async,
            }),
      }),
    )
    break
  }
  default:
    console.error(usage)
    process.exitCode = 2
}
