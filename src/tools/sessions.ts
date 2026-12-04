import fs from "node:fs/promises";
import path from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SessionManager } from "../sessionManager.js";
import { errorResult, sessionIdParam, textResult } from "./common.js";

export function registerSessionTools(server: McpServer, manager: SessionManager): void {
  server.tool(
    "browser_session_create",
    "Launch a new isolated browser session (instance + context). Use this to run multiple independent browsers, accounts, engines, or proxies concurrently.",
    {
      sessionId: z
        .string()
        .optional()
        .describe("Custom session identifier/alias (e.g. 'admin', 'buyer', 'firefox-1'). Auto-generated if omitted."),
      label: z.string().optional().describe("Optional human-readable description or tag for this session."),
      browser: z
        .enum(["chromium", "firefox", "webkit"])
        .optional()
        .describe("Browser engine to launch (defaults to server default, usually chromium)."),
      channel: z
        .string()
        .optional()
        .describe("Optional browser distribution channel (e.g. 'chrome', 'msedge', 'chromium')."),
      headless: z.boolean().optional().describe("Run browser headlessly (defaults to server configuration)."),
      userDataDir: z
        .string()
        .optional()
        .describe("Optional directory for a persistent browser profile (cookies, localStorage, cache saved on disk)."),
      viewport: z
        .object({
          width: z.number().int().positive(),
          height: z.number().int().positive(),
        })
        .nullable()
        .optional()
        .describe("Optional viewport size { width, height }, or null for default window size."),
      userAgent: z.string().optional().describe("Optional custom User-Agent string for this session."),
      proxy: z
        .object({
          server: z.string(),
          username: z.string().optional(),
          password: z.string().optional(),
        })
        .optional()
        .describe("Optional per-session proxy configuration."),
      locale: z.string().optional().describe("Optional browser locale, e.g. 'en-US'."),
      timezoneId: z.string().optional().describe("Optional IANA timezone ID, e.g. 'America/New_York'."),
      ignoreHTTPSErrors: z.boolean().optional().describe("Whether to ignore HTTPS certificate errors."),
      storageState: z
        .string()
        .optional()
        .describe("Optional path to a Playwright storageState JSON file to pre-load cookies and localStorage."),
      initialUrl: z.string().optional().describe("Optional URL to open immediately in the new session."),
      setActive: z
        .boolean()
        .optional()
        .default(true)
        .describe("Set this new session as the default active session (default: true)."),
    },
    async (args) => {
      try {
        const session = await manager.createSession(args);
        const state = await session.runExclusive(() =>
          session.formatStateText({
            includeSnapshot: Boolean(args.initialUrl),
            maxSnapshotChars: manager.getConfig().snapshotMaxChars,
            prefix: `Created browser session "${session.sessionId}".`,
          }),
        );
        return textResult(state);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "browser_session_list",
    "List all open browser sessions with their IDs, labels, engines, active status, tab counts, and current URLs.",
    {},
    async () => {
      try {
        const sessions = await manager.listSessions();
        if (sessions.length === 0) {
          return textResult("No browser sessions are currently open. Call browser_session_create (or browser_navigate) to start one.");
        }
        const formatted = sessions
          .map((s) => {
            const marker = s.isActive ? "* [ACTIVE]" : "-";
            const label = s.label ? ` (${s.label})` : "";
            const persistent = s.isPersistent ? `, persistent: ${s.userDataDir}` : "";
            return `${marker} ${s.sessionId}${label} — ${s.browser}${s.channel ? `/${s.channel}` : ""}, headless=${s.headless}${persistent}, tabs=${s.tabCount} (active=#${s.activeTabIndex}), url=${s.currentUrl}`;
          })
          .join("\n");
        return textResult(`Open Browser Sessions (${sessions.length}):\n${formatted}`);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "browser_session_switch",
    "Switch the default active browser session used when sessionId is omitted from subsequent tool calls.",
    {
      sessionId: z.string().describe("ID of the existing browser session to make active."),
    },
    async ({ sessionId }) => {
      try {
        const session = manager.switchSession(sessionId);
        const state = await session.runExclusive(() =>
          session.formatStateText({
            includeSnapshot: false,
            prefix: `Switched active browser session to "${session.sessionId}".`,
          }),
        );
        return textResult(state);
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "browser_session_close",
    "Close a specific browser session, the active session, or all open browser sessions.",
    {
      sessionId: sessionIdParam,
      all: z.boolean().optional().default(false).describe("If true, closes every open browser session."),
    },
    async ({ sessionId, all }) => {
      try {
        if (all) {
          const count = await manager.closeAll();
          return textResult(`Closed all browser sessions (${count} closed).`);
        }
        const result = await manager.closeSession(sessionId);
        return textResult(
          `Closed browser session "${result.closedSessionId}". Remaining sessions: ${result.remainingCount}. Active session: ${result.activeSessionId ?? "(none)"}.`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.tool(
    "browser_session_storage_state",
    "Export cookies and localStorage from a browser session (optionally saving to a file) so auth state can be inspected or cloned into another session.",
    {
      sessionId: sessionIdParam,
      savePath: z
        .string()
        .optional()
        .describe("Optional file path where the Playwright storageState JSON should be written."),
    },
    async ({ sessionId, savePath }) => {
      try {
        const session = manager.getExistingSession(sessionId);
        const state = await session.runExclusive(async () => {
          const storage = await session.getContext().storageState();
          if (savePath) {
            const resolved = path.resolve(savePath);
            await fs.mkdir(path.dirname(resolved), { recursive: true });
            await fs.writeFile(resolved, JSON.stringify(storage, null, 2), "utf8");
            return { storage, savedTo: resolved };
          }
          return { storage, savedTo: undefined };
        });

        if (state.savedTo) {
          return textResult(
            `Saved storageState for session "${session.sessionId}" (${state.storage.cookies.length} cookies, ${state.storage.origins.length} origins) to ${state.savedTo}.`,
          );
        }
        return textResult(JSON.stringify(state.storage, null, 2));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
