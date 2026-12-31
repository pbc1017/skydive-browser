# Skydive Browser

Automate Chrome or Chromium from an MCP client or the CLI while you keep using your browser. Run a known sequence without an API key, or let a model navigate several background tabs and act as each line of its response arrives.

```text
MCP client / CLI
       │
       ▼
Local daemon ── tab leases ──┬─ run_dsl     → supplied actions ─┐
                             └─ stream_task → model text stream ┤
                                                                ▼
 Chrome / Chromium ◀── CDP + Playwright ◀── one queue per tab
       │
       └── AX snapshot → diffs + occasional ruled images → client / model
```

[Quick start](#quick-start-1-minute-setup) · [Benchmarks](#reproducible-benchmarks) · [DSL](#dsl-reference) · [Agent skill](skills/skydive-browser/SKILL.md)

## Inspired by OpenAI Skydive: What We Adopted & How We Differ

**What we adopted:** line-by-line execution as tokens arrive. A single line such as `t1@v3 click e2` is a complete action. A response can batch several actions across tabs, and the first can run while the model writes the rest. Use `stream_steer` to redirect a running task or `stream_abort` to stop it.

**How Skydive Browser differs:**

- **Accessibility diffs first.** The model gets an accessibility (AX) snapshot, then only changes. Small edits can cost far fewer input tokens than continuous video. IDs, table cells and logs exposed as AX text bypass OCR entirely, eliminating OCR transcription errors on that path. Coverage depends on what the page exposes.
- **Pixels on demand.** For canvas, WebGL and other non-AX controls, inspect a screenshot with CSS-pixel rulers, then click, drag, scroll or type. A sparse or stalled AX view triggers automatic visual fallback.
- **Parallel background tabs.** Agents lease tabs and dispatch input through CDP. They can work simultaneously without moving your mouse or switching focus to a single foreground screen.
- **Provider choice.** OpenAI Responses uses a persistent WebSocket with SSE fallback. OpenCode, OpenAI Realtime and Gemini Live feed the same action parser.
- **Privacy by default.** The broker attaches to selected tabs. AX snapshots automatically exclude password fields and their protected descendants. Screenshots and page scripts need separate care.

## Comparison with Existing Browser Automation Approaches

Typical trade-offs by execution style. Individual tools support several modes; the benchmark below measures only Skydive Browser's AX diff.

| Approach                                   | Latency                                       | Token efficiency                         | Multi-agent concurrency                 | Non-DOM / canvas coverage             | Setup complexity                  |
| ------------------------------------------ | --------------------------------------------- | ---------------------------------------- | --------------------------------------- | ------------------------------------- | --------------------------------- |
| Tool-call MCP (Playwright MCP / Stagehand) | Often a round trip per tool call              | Depends on snapshot and result size      | Client manages pages or sessions        | Screenshots and coordinate tools vary | Configure server or SDK           |
| Raw CDP / REPL scripts                     | Low for scripted batches                      | No model required; caller filters output | Script manages targets and locks        | Direct screenshot and input APIs      | Write scripts, waits and recovery |
| Visual / Computer Use (CUA) agents         | Capture and inference per visual step         | Repeated image inputs                    | Typically one active screen per session | Works from visible pixels             | Set up a desktop and vision model |
| **Skydive Browser**                        | **Batch or start on the first complete line** | **AX diffs; images as needed**           | **Leases and per-tab queues**           | **Ruled crops and coordinate input**  | **CDP plus a plugin, MCP or CLI** |

## Reproducible Benchmarks

From a checkout with Node.js 22.18.0 or newer:

```sh
npm ci
npm run bench
```

The [local fixture](src/bench.ts) flips one checkbox in a 1,000-node snapshot. It times `diffSnapshots` after constructing both snapshots. No browser, model or API key is involved.

| One local run                  |       Result |
| ------------------------------ | -----------: |
| Full snapshot (`fullBytes`)    | 56,781 bytes |
| Update (`diffBytes`)           |     57 bytes |
| Diff computation (`elapsedMs`) |    6.0525 ms |

The entire update was:

```text
~ e501 checkbox "Item 500" [landmark=main] [checked=true]
```

Expect timing to vary. The byte counts measure UTF-8 text size; model token usage, browser latency and OCR accuracy are outside this benchmark.

## Quick Start (1-Minute Setup)

You need Node.js ≥ 22.18.0, npm, Git and Chrome or Chromium. Launch the browser, then choose **one** of the plugin, MCP or CLI paths. The `npx` commands use `--allow-git=root` so npm 12 can fetch this repository. Leave npm lifecycle scripts enabled for the TypeScript build.

### 1. Launch Chrome or Chromium with CDP

Use a dedicated data directory. Keep both the Chrome DevTools Protocol (CDP) endpoint and the daemon on loopback: clients that can reach them can control the browser.

**macOS (Chrome)**

```sh
open -na "Google Chrome" --args --remote-debugging-port=9222 --user-data-dir="$(mktemp -d)"
```

**Linux (Chromium; substitute `google-chrome` if needed)**

```sh
chromium --remote-debugging-port=9222 --user-data-dir="$(mktemp -d)" &
```

**Windows (PowerShell, Chrome)**

```powershell
$chrome = @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:LOCALAPPDATA) |
  ForEach-Object { Join-Path $_ 'Google\Chrome\Application\chrome.exe' } |
  Where-Object { Test-Path $_ } | Select-Object -First 1
$profileDir = Join-Path $env:TEMP ([guid]::NewGuid().ToString())
& $chrome --remote-debugging-port=9222 "--user-data-dir=$profileDir"
```

The default endpoint is `http://127.0.0.1:9222`. Override `SKYDIVE_BROWSER_CDP_URL` in the daemon environment for another HTTP or browser WebSocket endpoint. MCP starts the daemon at `http://127.0.0.1:9340` on first use. For a custom port, set `PORT` on the daemon and `SKYDIVE_BROWSER_DAEMON_URL` on clients (fallback: `SKYDIVE_BROWSER_URL`).

### 2. Install as a Plugin

Both plugins include the [skill](skills/skydive-browser/SKILL.md). The plugins and standalone MCP examples use `npx` to install the server from a pinned GitHub release tag (`#v0.1.4`). To check out the same release locally:

```sh
git clone --branch v0.1.4 --depth 1 https://github.com/pbc1017/skydive-browser.git
```

| Client      | Run from the parent directory                                    |
| ----------- | ---------------------------------------------------------------- |
| Antigravity | `agy plugin install ./skydive-browser`                           |
| Claude Code | `claude --plugin-dir ./skydive-browser` (loads for this session) |

Try: **“Open example.org in a background tab, list its links, then close the tab.”**

### 3. Configure MCP

Skip this step if you loaded a plugin. For a standalone stdio server, run the line for your client:

```sh
# Antigravity
agy mcp add skydive-browser -- npx -y --allow-git=root --package=github:pbc1017/skydive-browser#v0.1.4 skydive-browser-mcp
# Claude Code
claude mcp add skydive-browser -- npx -y --allow-git=root --package=github:pbc1017/skydive-browser#v0.1.4 skydive-browser-mcp
# OpenCode
opencode mcp add skydive-browser -- npx -y --allow-git=root --package=github:pbc1017/skydive-browser#v0.1.4 skydive-browser-mcp
# Codex
codex mcp add skydive-browser -- npx -y --allow-git=root --package=github:pbc1017/skydive-browser#v0.1.4 skydive-browser-mcp
```

**Cursor:** merge this into `.cursor/mcp.json` in your project. The same entry works in Antigravity's `mcp_config.json` and Claude Code's `.mcp.json`.

```json
{
  "mcpServers": {
    "skydive-browser": {
      "command": "npx",
      "args": ["-y", "--allow-git=root", "--package=github:pbc1017/skydive-browser#v0.1.4", "skydive-browser-mcp"]
    }
  }
}
```

**Local checkout:** use this option if your MCP client cannot start `npx` (for example, a Windows client that cannot launch `.cmd` files). Run `npm ci` in the cloned repository to build `dist/`. Print the absolute path with `node -p "require('node:path').resolve('dist/mcp.js')"`. In a client command above, replace everything after `--` with `node "YOUR_ABSOLUTE_PATH"`. For JSON clients, substitute the path below, using forward slashes on Windows:

```json
{
  "mcpServers": {
    "skydive-browser": {
      "command": "node",
      "args": ["/absolute/path/to/skydive-browser/dist/mcp.js"]
    }
  }
}
```

### 4. CLI Quick Start

Build the CLI from a checkout and start the daemon if MCP hasn't already started it:

```sh
git clone --branch v0.1.4 --depth 1 https://github.com/pbc1017/skydive-browser.git
cd skydive-browser
npm ci
node dist/cli.js daemon
```

In another terminal in the same directory, read a page and close the temporary tab (Bash or Zsh):

```sh
node dist/cli.js status
node dist/cli.js dsl --agent demo <<'DSL'
open https://example.org
t1 snapshot
t1 close
DSL
```

In PowerShell:

```powershell
"open https://example.org`nt1 snapshot`nt1 close" | node dist/cli.js dsl --agent demo
```

To explore with a [provider](#providers), leave the tab open and run `node dist/cli.js stream --agent demo 'Summarize the links on this page'`. For a `skydive-browser` command on your `PATH`, run `npm install -g .` from the built checkout and keep that directory in place.

For sign-in flows, the CLI also supports `browser_profiles`, `tab_focus`, `tab_eval 'document.title'` and `wait_url /callback 5000`. Pass `--agent ID --tab TARGET_ID` for the three tab commands.

### Tab cleanup

`skydive-browser tidy [--apply] [--profile name] [--keep-dead-local]` previews cleanup by default. Add `--apply` to close candidates. `POST /tabs/tidy` accepts `{ "apply": false, "profile": "default", "keepDeadLocal": false }` (all optional). Omit `profile` for all mapped profiles. Each entry in `profiles` reports `before`, `after`, `candidates` and `closed` counts without URLs.

The daemon skips leased and busy tabs. It removes extra copies of identical full HTTP(S) URLs within each profile, completed authentication callbacks, `about:blank` pages and localhost or 127.0.0.1 pages whose ports refuse connections. `--keep-dead-local` skips the last category. Cleanup also applies to manually opened tabs and unleased `keepOpen` tabs.

Automatic cleanup runs every 30 minutes (`SKYDIVE_BROWSER_TIDY_INTERVAL_MS=1800000`; set to `0` to disable). It requires two consecutive scans before closing a blank tab. Manual cleanup includes blank tabs immediately.

## Multi-Agent Leases

Each MCP session gets its own agent ID. Give concurrent CLI users distinct `--agent` values.

1. `tab_open` opens and leases a background tab. For an existing tab, use `tab_list` to find its exact `tabId`, then `tab_claim`. Listing does not attach to pages.
2. Pass `tabIds` in `t1`, `t2`, … order, or repeat `--tab TARGET_ID` in the CLI. Omitting the list selects all your leases. Actions run in order within a tab and concurrently across independent tabs.
3. Renew with `tab_claim` before expiry (default 60 seconds, configurable via `ttlMs`). On a `409` or `423` lease conflict, wait or use another tab.
4. Use `tab_close` to close a tab you opened while you hold its lease. Temporary `tab_open` tabs close on MCP shutdown or five minutes after lease expiry (`SKYDIVE_BROWSER_IDLE_CLOSE_MS`).
5. Use `keepOpen: true`, `tab_focus` or `tab_release` to keep a created tab across MCP shutdown. It closes after 24 hours without a lease (`SKYDIVE_BROWSER_KEEP_OPEN_CLOSE_MS`, default `86400000`). Set either daemon interval to `0` to disable its timer. `tab_claim` cancels the pending timer; a claim by another agent ends creator tracking.

Borrowed tabs never close automatically. Leases coordinate cooperating agents; they provide no authentication or separate cookie stores.

### Local HTTP clients

`GET /profiles` (MCP `browser_profiles`) returns `{ "profiles": [{ "name": "default", "cdpContextId": "", "connected": true }] }` for a browser with a single default context. Select a profile by `name`. `POST /tabs/open` (MCP `tab_open`) takes `agentId`, `url`, optional `profile`, `keepOpen` (default `false`) and `waitUntil` (`commit` by default, `domcontentloaded` or `load`). MCP supplies its own `agentId`. The same wait condition applies on navigation recovery.

Use the exact `tabId` from open or claim in the path. Send only `agentId` and the fields below in the JSON body. Unknown fields return HTTP 400. Failures return HTTP 4xx/5xx and `{ "ok": false, "error": "..." }`.

| POST route                                                                                                         | Additional fields     | Success                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------ | --------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `/tabs/:tabId/focus` (MCP `tab_focus`)                                                                             | None                  | `{ ok: true }` brings the tab forward for user interaction.                                                                     |
| `/tabs/:tabId/eval` (MCP `tab_eval`)                                                                               | `expression`          | `{ ok: true, value }` awaits promises and maps `undefined` to `null`. The serialized JSON value is limited to 1 MiB (HTTP 413). |
| `/tabs/:tabId/cookies` (HTTP only by default; opt-in MCP `tab_cookies` via `SKYDIVE_BROWSER_ENABLE_COOKIE_TOOL=1`) | Optional `urls` array | `{ ok: true, cookies }` accepts a nonempty list of HTTP(S) URLs across origins. Omit `urls` for the page and its frames.        |

MCP cookie access is off by default because prompt injection could trick an agent into exposing HttpOnly session cookies. To opt in, set `SKYDIVE_BROWSER_ENABLE_COOKIE_TOOL=1` in the MCP server process environment before startup.

These calls return raw data to the local caller. Keep responses out of logs and model prompts. A lease does not isolate cookies within a browser context. After an evaluation timeout (30 seconds) or disconnect, verify the outcome before retrying; page code may still have side effects.

## DSL Reference

Use `run_dsl` for deterministic batches. Put one action per line in `dsl`; `open` assigns the next alias. Use `tab_snapshot` to find each element ref (`e2`) and navigation epoch (`v3`). The optional `@v3` guard rejects a command if the page has moved on.

```text
t1@v3 type e2 "release notes"
t1@v3 press e2 Enter
t2@v1 snapshot Downloads
```

Use `stream_task` when each observation determines what to do next. Supply `task`, a stopping condition and either `tabIds` or `url`. Omitting both selects all your leased tabs. With `async: true`, pass the returned `runId` to `stream_status`, `stream_steer` or `stream_abort`. Aborting cannot undo dispatched actions. The model verifies the result before sending `done <summary>` in a separate turn.

With `url`, `stream_task` and `POST /stream` open one isolated background tab. Omit `tabIds` in this mode. Only this mode accepts `profile`, `waitUntil` (`commit`, `domcontentloaded` by default, or `load`) and `closeOnDone`. The final result includes `tabId`. The tab closes automatically unless you set `closeOnDone: false` and the task succeeds. CLI example: `skydive-browser stream --url https://example.org --profile default --wait-until domcontentloaded --no-close-on-done 'Report the heading'`.

Active streams renew their tab leases until completion or cancellation. `maxTurns` defaults to 10. If the final turn executed a command, the model gets one extra turn to inspect the result and report `done`, up to 20 turns total. Browser commands are disabled in that extra turn. A changed document, URL, AX view or screenshot can break a streak of empty turns.

For `stuck`, `max_turns` or a lease conflict, follow `nextAction` and check prior effects before resuming with the remaining steps. Stream failures include `runId`, `stage`, `transport`, `code`, `commandsExecuted`, `lastObservation` (tab alias, epoch and node count), `fallbackReason` and `retryable`. A zero count cannot rule out an interrupted dispatch. Check the tab before repeating a change.

`goto` waits for DOMContentLoaded and a brief pause in DOM changes. Use `wait` for specific late content or `wait_url` for redirects.

| Task              | Example lines                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| Navigate          | `open https://example.org` · `t1 goto https://example.org` · `t1 back` · `t1 forward` · `t1 reload`                 |
| Inspect           | `t1 snapshot` · `t1 snapshot Search` · `t1 check_layout` · `t1 wait button.ready` · `t1 wait 250`                   |
| Redirects         | `t1 wait_url /callback` · `t1 wait_url "https://example.org/done*" 5000` · `t1 wait_url /complete$/i`               |
| Interact          | `t1 click e1` · `t1 hover e2` · `t1 drag e2 e3` · `t1 scroll e4 down 500`                                           |
| Fill              | `t1 type e2 "hello"` · `t1 press e2 Enter` · `t1 select e3 "Blue"` · `t1 upload e4 "/path/to/file"`                 |
| Native dialogs    | `t1 dialog accept` · `t1 dialog accept "Ada"` · `t1 dialog dismiss`                                                 |
| Downloads         | `t1 wait_download` · `t1 wait_download 5000`                                                                        |
| Visual inspection | `t1 peek` · `t1 peek e2` · `t1 peek #chart` · `t1 peek_xy 100 200 300 150`                                          |
| Coordinates       | `t1 click_xy 120 245 double` · `t1 hover_xy 120 245` · `t1 drag_xy 10 20 100 200` · `t1 scroll_xy 120 245 down 500` |
| Double-click      | `t1 dblclick_xy 120 245` is shorthand for `t1 click_xy 120 245 double`                                              |
| Focused input     | `t1 click_xy 120 245` followed by `t1 type_text "hello"`                                                            |
| JavaScript        | `t1 eval document.title` · `t1 eval await Promise.resolve(document.title)`                                          |
| Cleanup           | `t1 close` (only tabs created by this agent)                                                                        |

**Native dialogs:** arm the next alert, confirm, prompt or beforeunload on that tab **before** the triggering action. Each choice applies once. Unarmed dialogs are dismissed and reported.

**URL waits:** `wait_url <pattern> [timeoutMs]` checks the current URL and subsequent main-frame commits. Regex literals like `/complete$/i` require escaped internal slashes (`\/`) and support `gimsuy` flags. Otherwise, only patterns containing `*` are full-URL globs (`*` matches any sequence, `?` one character). Other patterns, including `/oauth/callback/` and `/callback?code=`, are literal substrings. JSON-quote patterns containing spaces. The default is 10,000 ms (range 50–30,000). `URL_TIMEOUT` stops that tab's batch. After a redirect, inspect the new page in a fresh batch before using refs.

**Downloads:** put `wait_download` **after** the click in the same batch. It consumes one download from that tab, even if already complete. Check the filename, final state, sanitized URL and path when available. The browser keeps its save settings. The default timeout is 10,000 ms (range 500–30,000); `DOWNLOAD_TIMEOUT` stops that tab's batch.

**Async eval:** promises and top-level `await` are supported. JSON results are limited to 16 KiB. AX can include offscreen text; use `getBoundingClientRect()` to check viewport intersection when visibility matters.

### AX Diffs and Automatic Visual Fallback

`tab_snapshot` supports `query`, a main-document CSS `selector` and `diff: true`. The first view is full; subsequent diffs mark `+` additions, `~` changes and `-` removals, or return `(no change)`. Streaming does this automatically. Reconnecting resets the baseline.

`tab_snapshot` and `POST /tabs/:tabId/snapshot` return `cacheHit`. A matching view can reuse the last AX read for up to 2,500 ms while CDP observation is active. Actions and document, frame or accessibility changes invalidate it. Set `forceRefresh: true` for a fresh read, including when a page may have changed without a CDP event. Set `SKYDIVE_BROWSER_SNAPSHOT_CACHE_TTL_MS` on the daemon to adjust the limit (`0` disables caching). Hits do not extend it.

In `/stream`, a `SHORT` observation binds `c e12`, `f e3 "text"` and `cxy 412 280` to that generation's single tab and epoch. Explicit commands remain valid everywhere. Stream observations can reuse the post-action AX read until invalidated. With `provider: "openai-realtime"`, the operator can send a candidate before requesting the next response; it confirms the candidate only if it still matches the current observation.

`metrics.timings` contains one entry per attempted round. Times are milliseconds; `null` means no text or executable line arrived. AX and screenshot work may overlap across tabs and with generation. `observeMs` includes foreground capture, `effectCheckMs` includes its AX read, and `drainWaitMs` measures the queue work still outstanding at stream end. Do not sum these as sequential latencies.

`stream_task` captures a ruled image when a page has no interactive AX controls, once per document or URL. It crops to a canvas when present. Two missing, obstructed or unchanged `click`, `type`, `select` or `hover` attempts trigger a viewport image on the next turn. Identical images are suppressed per tab.

Request `peek` for a viewport, ref or selector, or `peek_xy x y width height` for a closer crop. Both return JPEGs with viewport and clip geometry. Use the ruler labels directly as **viewport CSS pixels**, even on a scaled crop. Refresh after scrolling and peek again to verify visual changes.

## Playwright Actionability & Safety

Refs pin specific nodes, including controls in nested and cross-origin frames. Playwright waits for actionability and can use a visible label for a hidden checkbox or radio. The default AX budget is 150 nodes; clipping a ref does not retire it.

- On `STALE_EPOCH` or `AMBIGUOUS_OR_MISSING`, inspect the latest AX and check whether the action already took effect. Replacement refs match frame, role, name and landmark. Even a single candidate needs verification; the router never replays the action.
- `CUSTOM_DROPDOWN` suggests clicking the control and inspecting its options. `OCCLUDED_BY_OVERLAY` includes a best-effort diagnosis and recovery hint. Never accept consent on the user's behalf without authorization.
- A stationary scroll may suggest `scroll_xy` coordinates for inner panes. For `INVALID_PEEK_TARGET`, use `peek` for the viewport or the suggested `peek_xy` crop. Use `tab_console`, `tab_network` and `tab_check_layout` for diagnostics.
- The broker retries reads after a disconnect and avoids replaying uncertain mutations. Verify writes before retrying. Reuse a `run_dsl` `requestId` only for an identical request.
- **Commands execute immediately.** Confirm irreversible actions with the user before dispatch. Legacy `allowDestructive` and `approvalTokens` fields are ignored. `eval` executes page code; `upload` can send local files and requires an absolute path to a regular file outside protected locations.
- Never read password fields or credentials. AX redaction does not cover arbitrary scripts or images. Streaming shares observations, input values and captures with the provider. Limit it to authorized tabs.

## Providers

Direct DSL runs require no provider. For streaming, set `SKYDIVE_BROWSER_PROVIDER` or override `provider` and `model` per task. The default `auto` checks `OPENAI_API_KEY` (Responses), `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, then `OPENAI_COMPATIBLE_BASE_URL`, in that order. Otherwise it tries local OpenCode. When available, OpenCode also handles authentication, quota, connection or timeout failures in `auto`. Inspect `providerUsed` and `fallbackReason` in the result.

| Provider                                | Transport and default                     | Configuration                                                                                                       |
| --------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `openai`, `openai-responses`, `terra`   | `/v1/responses` WS → SSE, `gpt-6.1-terra` | `OPENAI_API_KEY`, `OPENAI_RESPONSES_MODEL`, `OPENAI_BASE_URL`, `SKYDIVE_TRANSPORT`                                  |
| `anthropic`, `claude`                   | Messages SSE, `claude-haiku-4-5`          | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL` (default `https://api.anthropic.com`)                  |
| `openai-compatible`, `chat-completions` | Chat Completions SSE, `gpt-4o-mini`       | `OPENAI_COMPATIBLE_BASE_URL` (required), `OPENAI_COMPATIBLE_API_KEY`, `OPENAI_COMPATIBLE_MODEL`                     |
| `opencode`                              | OpenCode Serve, `openai/gpt-6.1-terra`    | `SKYDIVE_BROWSER_OPENCODE_MODEL` (`provider/model`, also used for fallback), `opencode` on `PATH` or `OPENCODE_BIN` |
| `openai-realtime`                       | WebSocket, `gpt-realtime-2.1-mini`        | `OPENAI_API_KEY`, `OPENAI_REALTIME_MODEL`                                                                           |
| `gemini`                                | Gemini Live                               | `GEMINI_API_KEY`                                                                                                    |

With `SKYDIVE_TRANSPORT=auto` (default) or `ws`, the daemon preconnects one socket to the official OpenAI endpoint. Each task takes a fresh socket and starts its replacement. Unused sockets close after 50 seconds. By default the first request includes the DSL rules and initial AX together. Set `SKYDIVE_WS_WARMUP=1` to send the rules earlier in a separate `generate: false` request, which can increase input token usage.

OpenAI Responses requests (WS and SSE) default to 1,024 output tokens per response. Set `SKYDIVE_MAX_OUTPUT_TOKENS` to a positive integer to change the limit. Zero or invalid values restore the default.

Official OpenAI Responses requests (WS and SSE) try `SKYDIVE_SERVICE_TIER=priority` by default. **Priority can cost more.** Use `none` to omit the field, `default` for standard processing, `auto` for the project setting, or `flex` for flexible processing. Custom endpoints omit it unless explicitly configured. If a tiered request is rejected with a bad request or tier error before output, the process retries once and omits the field from subsequent requests.

The socket chains `store: false` responses and sends AX changes and results. Sparse AX, canvases and large embedded or SVG panels get an initial ruled JPEG. Coordinate actions trigger visual verification after the batch; identical frames are suppressed. Interruptions drop queued commands and steer the current response; unavailable steering starts a fresh socket. Upgrade failure, expiry or lost context resumes over SSE with full AX and no socket ID. Custom base URLs and `sse` use SSE directly.

The daemon reads `.config/skydive-browser/env` under your home directory or the file at `SKYDIVE_BROWSER_ENV_FILE`. Process environment values take precedence. On macOS or Linux with Bash, run `scripts/save-key.sh ANTHROPIC_API_KEY` from a checkout for a hidden prompt. It also accepts `OPENAI_API_KEY`, `GEMINI_API_KEY` and `OPENAI_COMPATIBLE_API_KEY`. `--clipboard` reads and clears the clipboard using macOS clipboard tools, Wayland's `wl-clipboard`, `xclip` or `xsel`. On Windows, set environment variables or edit the env file directly and restrict its permissions to your account.

For example, set these values in the daemon's env file (choose one setup):

```dotenv
# Claude: save ANTHROPIC_API_KEY first
SKYDIVE_BROWSER_PROVIDER=anthropic

# OpenRouter: save OPENAI_COMPATIBLE_API_KEY first
SKYDIVE_BROWSER_PROVIDER=openai-compatible
OPENAI_COMPATIBLE_BASE_URL=https://openrouter.ai/api/v1
OPENAI_COMPATIBLE_MODEL=openai/gpt-4o-mini

# Ollama: use an installed model
SKYDIVE_BROWSER_PROVIDER=openai-compatible
OPENAI_COMPATIBLE_BASE_URL=http://127.0.0.1:11434/v1
OPENAI_COMPATIBLE_MODEL=llama3.2
```

`openai-compatible` appends `/chat/completions` to its HTTP(S) base URL. Set `OPENAI_COMPATIBLE_API_KEY` for remote endpoints. The key is optional on loopback (`localhost`, `127.0.0.1` or `[::1]`). This provider never reads `OPENAI_BASE_URL` or `OPENAI_API_KEY`. With only an official OpenAI key, `/health` reports `openai: true` and `openaiCompatible: false`. Use a vision-capable model for JPEG peeks.

## Advanced: Optional Browser Host Hooks

Standard Chromium needs no hooks. Omit `profile` to open in the default context or list all contexts. Custom Chromium hosts can map names to browser contexts and provide a tab opener.

Use executable paths without shell arguments. On Windows, use native executables or Node.js scripts (`.js`, `.cjs`, `.mjs`) for the hooks and `OPENCODE_BIN`. If your OpenCode installation provides a command shim, point `OPENCODE_BIN` at the underlying executable.

- `SKYDIVE_BROWSER_PROFILES`: a static JSON map, e.g. `{"qa":"context-id"}`. Profile names match `[a-zA-Z0-9_-]{1,64}`. Use `open qa https://example.org` to select one.
- `SKYDIVE_BROWSER_PROFILE_RESOLVER`: executable that prints the same JSON once per CDP connection when no static map is set.
- `SKYDIVE_BROWSER_TAB_OPENER`: persistent executable for named contexts. Read one JSON line such as `{"profile":"qa","url":"about:blank"}` and reply with `{"targetId":"new-page-id"}` plus a newline. Reserve stdout for replies. The broker verifies the new target and its context before attaching.

`connected` in `/profiles` describes the CDP mapping. It does not check an external opener's connection. If the opener stops responding, `TAB_OPENER_FAILED` means creation is uncertain. Check the host's profile connection and list existing tabs before opening another one.

## Development & AI-Native Checks

See [AGENTS.md](AGENTS.md) for architecture, safety invariants and how to add a DSL action. `npm ci` installs dependencies and builds `dist/`.

| Command                                             | Checks                                                                |
| --------------------------------------------------- | --------------------------------------------------------------------- |
| `npm run check`                                     | Biome, full typecheck, clean build and fast tests                     |
| `npm run test:fast`                                 | Unit tests and scripted providers, no browser or API key              |
| `npx playwright-core install chromium --only-shell` | Install the pinned headless browser for the following checks          |
| `npm run test:browser`                              | Chromium actionability, frames, dialogs and visual feedback           |
| `npm run integration`                               | Disposable Chromium, local CDP, HTTP, downloads and concurrent agents |
| `node .github/smoke.mjs`                            | Source and built CLI, daemon and MCP entrypoints                      |

`npm test` runs both fast and browser tests. `npm run bench:models` and `npm run bench:realtime` use live providers and may incur charges. Set `OPENCODE_BENCH_MODELS` to a comma-separated list of OpenCode model IDs for `bench:models`.

`node bench/compare-transports.ts 8` runs eight paid trials per route in disposable Chromium. It compares Responses SSE, WS and WS with warmup on the same model, plus text-only Realtime on its own model. It reports pass counts and nearest-rank p50/p95 for successful runs: time from task start to first text, first action and completion, plus cached and uncached input tokens including warmup. No transport fallback is used during measurement.

[MIT License](LICENSE)
