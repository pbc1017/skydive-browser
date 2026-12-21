#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { request } from './client.ts'
import { configuredProvider } from './config/env.ts'

const usage = 'Usage: skydive-browser daemon|mcp|status|dsl|stream|bench [--agent id] [--tab id ...] [text]'
const {
  positionals: [command, ...args],
  values,
} = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h' },
    agent: { type: 'string', default: process.env.SKYDIVE_BROWSER_AGENT_ID ?? 'cli' },
    tab: { type: 'string', multiple: true },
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
