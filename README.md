# playwright-multi-mcp

A **multi-browser Model Context Protocol (MCP) server** built on Playwright and inspired by [`microsoft/playwright-mcp`](https://github.com/microsoft/playwright-mcp).

Unlike the single-instance native Playwright MCP server, `playwright-multi-mcp` lets AI agents launch, isolate, and **concurrently control multiple independent browser sessions** (separate browser processes/contexts, cookies, `localStorage`, proxies, viewports, browser engines, and optional persistent `userDataDir` profiles) while remaining drop-in compatible with standard `browser_*` workflows.

---

## Features

- **True Multi-Browser Session Management**:
  - `browser_session_create`: Launch isolated `chromium`, `firefox`, or `webkit` instances with custom `sessionId`, `label`, `userDataDir`, `proxy`, `viewport`, `userAgent`, `locale`, `timezoneId`, `storageState`, `headless`/`headed`, and `initialUrl`.
  - `browser_session_list`: Inspect all active sessions, engines, labels, tabs, and URLs.
  - `browser_session_switch`: Change the default active session.
  - `browser_session_close`: Close a specific session, the active session, or `all: true`.
  - `browser_session_storage_state`: Export cookies & `localStorage` from a session (or save to disk) to inspect or clone auth state into another session.
- **Hybrid Session Targeting**:
  - Every `browser_*` tool accepts an optional `sessionId`.
  - Pass `sessionId` to operate on a specific browser directly (even concurrently across multiple sessions!).
  - Omit `sessionId` to target the currently active session—or auto-launch a default session if none exist yet.
- **Structured Accessibility Snapshots (`[ref=eN]`)**:
  - Uses Playwright accessibility snapshots with deterministic element refs (`e1`, `e2`, ...) so LLMs reason over structured UI trees instead of heavy pixel coordinates.
- **Full Core Toolset**:
  - Navigation: `browser_navigate`, `browser_navigate_back`
  - Interaction: `browser_click`, `browser_type`, `browser_fill_form`, `browser_select_option`, `browser_hover`, `browser_drag`, `browser_press_key`, `browser_file_upload`, `browser_handle_dialog`
  - Inspection: `browser_snapshot`, `browser_take_screenshot`, `browser_console_messages`, `browser_network_requests`, `browser_wait_for`, `browser_evaluate`, `browser_run_code`
  - Tabs & Window: `browser_tabs`, `browser_resize`, `browser_close`
- **Dual Transports**:
  - **Stdio** (default, for Claude Desktop, Cursor, Windsurf, Antigravity, VS Code)
  - **Streamable HTTP** (`--port 8931`, with `/mcp` and `/health` endpoints)

---

## Installation

```bash
npm install -g playwright-multi-mcp
npx playwright install chromium
```

Or run directly without global installation using `npx -y playwright-multi-mcp` (ensure Playwright Chromium is installed via `npx playwright install chromium`).

*(Optional: run `npx playwright install firefox webkit` if you plan to launch Firefox or WebKit sessions.)*

---

## MCP Client Configuration

### Stdio (Claude Desktop / Cursor / Windsurf / Antigravity)

```json
{
  "mcpServers": {
    "playwright-multi": {
      "command": "npx",
      "args": [
        "-y",
        "playwright-multi-mcp"
      ]
    }
  }
}
```

Pass `--headed` in `args` if you want to watch multiple browser windows side-by-side:

```json
{
  "mcpServers": {
    "playwright-multi": {
      "command": "npx",
      "args": [
        "-y",
        "playwright-multi-mcp",
        "--headed"
      ]
    }
  }
}
```

### Streamable HTTP Mode

```bash
npx -y playwright-multi-mcp --port 8931 --host 127.0.0.1
```

Connect your MCP client to `http://127.0.0.1:8931/mcp`.

---

## CLI Options

| Flag | Description | Default |
|---|---|---|
| `--browser <chromium\|firefox\|webkit>` | Default browser engine | `chromium` |
| `--channel <name>` | Browser channel (e.g. `chrome`, `msedge`) | unset |
| `--headed` | Show visible browser windows | `false` |
| `--headless` | Run browsers headlessly | `true` |
| `--viewport-size <WxH>` | Default viewport dimensions | `1280x720` |
| `--port <port>` | Start Streamable HTTP server on port | stdio |
| `--host <host>` | HTTP bind host | `127.0.0.1` |
| `--no-auto-snapshot` | Disable automatic snapshots after actions | `false` |
| `--snapshot-max-chars <n>` | Truncate snapshots above N characters | unlimited |

---

## Example Multi-Browser Agent Workflow

1. Create two isolated sessions:
   - `browser_session_create({ sessionId: "admin", label: "Admin portal", initialUrl: "https://app.example.com/login" })`
   - `browser_session_create({ sessionId: "buyer", label: "Buyer storefront", initialUrl: "https://app.example.com/shop", setActive: false })`
2. Target each session explicitly without losing state or cookies:
   - `browser_type({ sessionId: "admin", ref: "e4", text: "admin@example.com" })`
   - `browser_click({ sessionId: "buyer", ref: "e12" })`
3. Inspect all open sessions at any time:
   - `browser_session_list()`
4. Clean up when finished:
   - `browser_session_close({ all: true })`

---

## Development & Tests

```bash
npm run typecheck
npm run build
npm run test:build
```
