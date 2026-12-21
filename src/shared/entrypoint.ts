import { existsSync, realpathSync } from 'node:fs'

// Node 22.18 has import.meta.main, but Node 23 and 24.0–24.1 lack it.
export function isMain(meta: ImportMeta) {
  if (meta.main !== undefined) return meta.main
  const entry = process.argv[1]
  return !!entry && existsSync(entry) && realpathSync(entry) === meta.filename
}

// Windows cannot launch a script via its shebang. Keep native executables
// and Unix hooks intact, and never pass a configured path through a shell.
export function executable(path: string, args: string[] = []): [string, string[]] {
  return process.platform === 'win32' && /\.[cm]?js$/i.test(path)
    ? [process.execPath, ['--', path, ...args]]
    : [path, args]
}
