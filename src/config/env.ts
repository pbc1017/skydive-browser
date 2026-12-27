import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseEnv } from 'node:util'

const allowed = [
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_REALTIME_MODEL',
  'OPENAI_RESPONSES_MODEL',
  'OPENAI_COMPATIBLE_API_KEY',
  'OPENAI_COMPATIBLE_BASE_URL',
  'OPENAI_COMPATIBLE_MODEL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'GEMINI_API_KEY',
  'SKYDIVE_BROWSER_PROVIDER',
  'SKYDIVE_TRANSPORT',
  'SKYDIVE_SERVICE_TIER',
  'SKYDIVE_MAX_OUTPUT_TOKENS',
  'SKYDIVE_WS_WARMUP',
  'SKYDIVE_BROWSER_OPENCODE_MODEL',
]
export const providers = [
  'auto',
  'openai',
  'openai-responses',
  'terra',
  'openai-realtime',
  'anthropic',
  'claude',
  'openai-compatible',
  'chat-completions',
  'opencode',
  'gemini',
] as const

export function loadLocalEnv(
  file = process.env.SKYDIVE_BROWSER_ENV_FILE ?? join(homedir(), '.config/skydive-browser/env'),
  env: NodeJS.ProcessEnv = process.env,
) {
  let fd: number | undefined
  try {
    // Windows lacks O_NOFOLLOW and POSIX permission bits.
    if (!constants.O_NOFOLLOW && !lstatSync(file).isFile()) throw new Error()
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error()
    if (process.platform !== 'win32' && stat.mode & 0o077)
      console.warn('Unsafe skydive-browser env permissions; use chmod 600')
    const values = parseEnv(readFileSync(fd, 'utf8'))
    for (const key of allowed) {
      if (env[key] === undefined && values[key] !== undefined) env[key] = values[key]
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Cannot read skydive-browser env file')
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  return env
}

// Keep file secrets out of subprocess environments and observe rotations/removals.
export const localEnv = () => loadLocalEnv(undefined, { ...process.env })

export function configuredProvider(env = process.env) {
  const value = env.SKYDIVE_BROWSER_PROVIDER
  return providers.find(provider => provider === value)
}
