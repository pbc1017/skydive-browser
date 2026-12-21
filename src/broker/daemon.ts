// Preserve the original import path and direct Node entry point.
import { startDaemon } from '../daemon.ts'
import { isMain } from '../shared/entrypoint.ts'

export { createDaemon, startDaemon } from '../daemon.ts'

if (isMain(import.meta)) await startDaemon()
