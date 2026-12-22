import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const json = file => JSON.parse(read(file))
const { version } = json('package.json')
assert.match(version, /^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/, 'Expected X.Y.Z in package.json')
const tag = `v${version}`
if (process.argv[2] !== undefined) assert.equal(process.argv[2], tag, `Expected tag ${tag}`)

for (const file of ['plugin.json', '.claude-plugin/plugin.json', 'package-lock.json']) {
  assert.equal(json(file).version, version, `Expected ${version} in ${file}`)
}
assert.equal(json('package-lock.json').packages[''].version, version, 'Stale lockfile root version')

const pin = `--package=github:pbc1017/skydive-browser#${tag}`
for (const file of ['mcp_config.json', '.mcp.json']) {
  const { args } = json(file).mcpServers['skydive-browser']
  assert.deepEqual(
    args.filter(arg => arg.startsWith('--package')),
    [pin],
    `Expected ${pin} in ${file}`,
  )
}

const readme = read('README.md')
const packages = readme.match(/--package=[^\s"'`]+/g) ?? []
assert.ok(packages.length > 0, 'Missing README package examples')
for (const arg of packages) assert.equal(arg, pin, `Expected ${pin} in README.md, found ${arg}`)
for (const [, branch] of readme.matchAll(/git clone --branch (\S+)/g)) {
  assert.equal(branch, tag, `Expected ${tag} in README.md checkout examples`)
}
console.log(`Release versions and pins match ${tag}`)
