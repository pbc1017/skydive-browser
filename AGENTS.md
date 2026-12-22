# Skydive Browser engineering guide

Use Node.js >=22.18.0 and npm. `npm ci` installs dependencies and builds `dist/`.
Edit TypeScript in `src/`. Keep ESM imports explicit (`./module.ts`), use `import type`
for type-only dependencies, and use syntax Node can strip without a loader.
`tsconfig.build.json` rewrites relative imports to `.js`; it cannot rewrite filenames
passed to `spawn`, `new URL`, or filesystem APIs.

## Architecture

Dependencies flow from foundations to entrypoints:

```text
shared -> broker -> observation/guard -> engine -> daemon -> cli/mcp
```

Each layer may import earlier layers only. Keep the runtime graph acyclic, including
dynamic imports. Pass callbacks or interfaces down when a lower layer needs a service.

- `shared/`, `types.ts`, `config/`: sanitization, contracts, environment configuration.
- `broker/`: CDP transport, exact target and frame identity, leases, navigation, tab events.
- `observation/`, `guard/`: accessibility (AX) snapshots, refs, diffs, diagnostics and epochs.
- `engine/`: DSL parsing, action dispatch, per-tab queues, model sessions and streaming.
- `daemon.ts`: loopback HTTP API, request validation, ownership and lifecycle.
  `broker/daemon.ts` is a legacy entrypoint; never import it from broker code.
- `cli.ts`, `mcp.ts`: command and stdio adapters. `client.ts` handles HTTP requests.
  Reserve MCP stdout for protocol traffic.

## Invariants

- Use Playwright's native locator actionability and waiting. Avoid custom DOM visibility,
  hit-testing or timing gates for actions. Release temporary pins and listeners on every exit.
- Check ownership, tab identity and epoch before dispatch. Serialize actions per tab.
  Never replay a mutation with an uncertain outcome after a disconnect.
- Keep personal names, private browser names, profiles and machine paths out of code and fixtures.
  Preserve `SKYDIVE_BROWSER_*`, `PORT`, provider settings and executable hooks. Caller
  environment values take precedence over the local configuration file.
- Exclude password fields and protected descendants from all AX views. Sanitize text,
  URLs, diagnostics and errors before logging or returning them. Never log credentials.
- Send full AX first, then `+` additions, `~` changes, `-` removals or `(no change)`.
  Diff against the last delivered snapshot per agent and tab. A clipped ref is still live.
  Reset the baseline on reconnect. Use visual fallback on demand for sparse or stalled AX
  and explicit `peek` requests; suppress duplicate images.

## Feedback loop

- `npm run check` — Biome, full typecheck, clean build and fast tests. No browser or keys needed.
- `npm run format` — format files; `npm run lint` also checks imports and lint rules.
- `npx playwright-core install chromium --only-shell` — install the pinned headless browser.
- `npm run test:browser` — Chromium actionability, frames and visual feedback.
- `npm run integration` — disposable local browser, CDP, HTTP and multi-agent scenarios.
- `node .github/smoke.mjs` — verify source and built entrypoints after a build.

## Releasing

Bump the package, lockfile and plugin versions and update all `#vX.Y.Z` pins and README checkout examples.
Run `node .github/check-release-version.mjs`, then merge to `main`.
On `main`, run `git tag -a vX.Y.Z -m "Release vX.Y.Z"` and `git push origin vX.Y.Z`. `release.yml` publishes automatically.

## Adding a DSL action

1. Extend the command union and `parseLine` in `engine/dsl-parser.ts`. Reject malformed
   inputs before dispatch. Cover valid and invalid lines in `test/unit/dsl-parser.test.ts`.
2. Route through `engine/tab-router.ts`; put page operations in `engine/page-actions.ts`.
   Define ref, epoch, cancellation, effect and retry behavior. Keep compact results bounded.
3. Update model instructions and feedback in `engine/stream-operator.ts` and the README.
4. Add a `node:test` case under `test/unit/` or `test/dsl-coverage.test.ts` using local
   fixtures and scripted providers. Add a real Chromium case to `test/actionability.test.ts`
   for browser behavior. Use `t.after` for cleanup. Keep tests independent of live accounts.
