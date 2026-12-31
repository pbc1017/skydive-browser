#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { extname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import pkg from '../package.json' with { type: 'json' }
import { daemonUrl, localDaemon, request } from './client.ts'
import { configuredProvider, providers } from './config/env.ts'
import { consoleOptions, networkOptions } from './observation/diagnostics.ts'
import { isMain } from './shared/entrypoint.ts'
import { streamModes, streamTarget, validateStreamTarget } from './shared/stream-target.ts'
import { navigationWaits, profilePattern } from './types.ts'

export async function ensureDaemon() {
  const signal = AbortSignal.timeout(5000)
  const base = new URL(daemonUrl())
  let started = false
  while (true) {
    try {
      const health = JSON.parse(await request('/health', undefined, signal))
      if (health?.ok !== true) throw new Error('Unexpected skydive-browser health response')
      return
    } catch (error) {
      if (
        base.origin !== localDaemon ||
        !(error instanceof Error) ||
        (error.cause as NodeJS.ErrnoException | undefined)?.code !== 'ECONNREFUSED'
      )
        throw error
      if (!started) {
        const cli = join(import.meta.dirname, `cli${extname(import.meta.filename)}`)
        const child = spawn(process.execPath, [cli, 'daemon'], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
          env: { ...process.env, PORT: base.port },
        })
        await once(child, 'spawn')
        child.unref()
        started = true
      }
      try {
        await delay(100, undefined, { signal })
      } catch {
        throw error
      }
    }
  }
}

export async function startMcp() {
  await ensureDaemon()
  const agentId = `mcp-${randomUUID()}`
  const server = new McpServer({ name: 'skydive-browser', version: pkg.version })
  const profile = z.string().regex(profilePattern).optional()
  const waitUntil = z.enum(navigationWaits).default('commit')
  const tabId = z.string().regex(/^[\w-]+$/)
  const ttlMs = z.int().positive().optional()
  const target = { tabId }
  const output = { compact: z.boolean().default(true), verbose: z.boolean().optional() }
  const budget = { maxNodes: z.int().min(1).max(2000).optional(), maxLabelChars: z.int().min(1).max(2048).optional() }
  const runId = z.uuid()
  const batch = {
    ...budget,
    tabIds: z
      .array(tabId)
      .min(1)
      .optional()
      .describe('Leased target IDs in t1, t2, ... order. Defaults to all owned tabs.'),
    allowDestructive: z.boolean().optional().describe('Legacy field; ignored.'),
    approvalTokens: z.array(z.string()).optional().describe('Legacy field; ignored.'),
  }
  const tools = [
    ['browser_profiles', 'List CDP profile mappings. This does not test an external tab opener.', {}, 'profiles'],
    ['tab_list', 'List browser tabs without attaching.', { profile }, 'list'],
    [
      'tab_open',
      'Open and lease a background tab (waitUntil defaults to commit). It closes on MCP shutdown or after 5 minutes unleased by default. With keepOpen: true, tab_focus or tab_release it survives shutdown and closes after 24 hours unleased (SKYDIVE_BROWSER_KEEP_OPEN_CLOSE_MS; 0 disables).',
      { profile, url: z.string(), ttlMs, waitUntil, keepOpen: z.boolean().optional() },
      'open',
    ],
    ['tab_claim', 'Claim a tab or renew its lease.', { tabId, ttlMs }, 'claim'],
    [
      'tab_focus',
      'Bring a leased tab to the front. Tabs you opened get the keepOpen grace period (default 24h unleased).',
      target,
      'focus',
    ],
    [
      'tab_eval',
      'Evaluate JavaScript immediately in a leased tab (awaitPromise, JSON result up to 1 MiB).',
      { tabId, expression: z.string().refine(s => !!s.trim()) },
      'eval',
    ],
    [
      'tab_cookies',
      'Read cookies (including HttpOnly) from the leased tab’s CDP session. Opt in with SKYDIVE_BROWSER_ENABLE_COOKIE_TOOL=1.',
      {
        tabId,
        urls: z
          .array(z.url({ protocol: /^https?$/ }))
          .min(1)
          .optional(),
      },
      'cookies',
    ],
    [
      'tab_release',
      'Release the lease. Tabs you opened survive MCP shutdown and close after 24h unleased by default.',
      target,
      'release',
    ],
    [
      'tab_close',
      'Close a tab you opened and currently lease. Reclaim an expired temporary tab during its grace period first.',
      target,
      'close',
    ],
    [
      'tab_snapshot',
      'Read AX refs and epoch. Optionally return only changes.',
      {
        tabId,
        ...output,
        ...budget,
        selector: z.string().optional().describe('Standard CSS only. Use query for text matching.'),
        query: z.string().optional(),
        diff: z.boolean().optional(),
        forceRefresh: z.boolean().optional().describe('Bypass the short-lived AX snapshot cache.'),
      },
      'snapshot',
    ],
    ['tab_check_layout', 'Measure horizontal overflow.', target, 'check-layout'],
    [
      'tab_console',
      'Read recent console messages and page errors for this lease.',
      { tabId, ...consoleOptions },
      'console',
    ],
    [
      'tab_network',
      'Read HTTP(S) metadata. Failures include HTTP 4xx/5xx and transport errors.',
      {
        tabId,
        ...networkOptions,
      },
      'network',
    ],
    [
      'run_dsl',
      'Execute newline DSL: open [profile] URL, t1@v1 click e2, t1 press e3 Enter, t1 close (created tabs only).',
      {
        ...batch,
        ...output,
        dsl: z.string().min(1),
        requestId: z.string().trim().min(1).max(256).optional().describe('Reuse only when retrying the same request.'),
      },
      'dsl',
    ],
    [
      'stream_task',
      'Use tabIds (default: all leased tabs) or url, never both. Only url accepts profile, waitUntil and closeOnDone.',
      {
        ...batch,
        task: z.string().min(1),
        ...streamTarget,
        provider: z.enum(providers).optional(),
        model: z.string().optional(),
        maxTurns: z
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe('Default 10, plus one verification turn after actions (20 total maximum).'),
        async: z.boolean().optional(),
      },
      'stream',
    ],
    ['stream_steer', 'Interrupt and redirect an active stream.', { runId, instruction: z.string().min(1) }, 'steer'],
    ['stream_abort', 'Stop an active stream.', { runId }, 'abort'],
    ['stream_status', 'Read stream progress or final results.', { runId }, 'status'],
  ] as const
  const pending = new Set<Promise<string>>()
  const lifetime = new AbortController()
  let closing = false
  for (const [name, description, schema, op] of tools) {
    if (op === 'cookies' && process.env.SKYDIVE_BROWSER_ENABLE_COOKIE_TOOL !== '1') continue
    const shape: Record<string, z.ZodType> = schema
    const inputSchema =
      op === 'stream' ? z.object(shape).superRefine(validateStreamTarget).meta(streamModes) : z.object(shape)
    server.registerTool(name, { description, inputSchema }, async (input, { signal }) => {
      const { tabId, runId, ...body } = input
      if (op === 'stream') body.provider ??= configuredProvider()
      const path =
        op === 'list'
          ? `/tabs${body.profile ? `?profile=${body.profile}` : ''}`
          : op === 'open'
            ? '/tabs/open'
            : op === 'profiles' || op === 'dsl' || op === 'stream'
              ? `/${op}`
              : op === 'status'
                ? `/stream/${runId}?agentId=${agentId}`
                : op === 'steer' || op === 'abort'
                  ? `/stream/${runId}/${op}`
                  : `/tabs/${encodeURIComponent(String(tabId))}/${op}`
      if (closing) throw new Error('MCP shutting down')
      const call = request(
        path,
        op === 'list' || op === 'profiles' || op === 'status' ? undefined : { ...body, agentId },
        op === 'open' || op === 'claim' ? signal : AbortSignal.any([signal, lifetime.signal]),
      )
      pending.add(call)
      try {
        return { content: [{ type: 'text', text: await call }] }
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: String(error) }] }
      } finally {
        pending.delete(call)
      }
    })
  }
  async function shutdown() {
    if (closing) return
    closing = true
    lifetime.abort()
    await Promise.allSettled(pending)
    try {
      await request(`/agents/${agentId}/release-all`, {}, AbortSignal.timeout(3000))
    } catch (error) {
      console.error('Lease release failed:', String(error))
    }
    await server.close()
    process.stdin.pause()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  process.stdin.once('end', shutdown)
  server.server.onclose = shutdown
  await server.connect(new StdioServerTransport())
}

if (isMain(import.meta)) await startMcp()
