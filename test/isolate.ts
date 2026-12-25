import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keep developer configuration out of unit tests and their child processes.
for (const name of Object.keys(process.env)) {
  if (
    /^(OPENAI_|ANTHROPIC_|GEMINI_|SKYDIVE_BROWSER_|SKYDIVE_(TRANSPORT|SERVICE_TIER|WS_WARMUP)$|OPENCODE_)/i.test(name)
  )
    delete process.env[name]
}
process.env.SKYDIVE_BROWSER_ENV_FILE = join(tmpdir(), randomUUID(), 'env')
