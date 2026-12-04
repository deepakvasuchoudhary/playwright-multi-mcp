import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { validateNavigationUrl } from "../security.js";
import type { SessionManager } from "../sessionManager.js";
import { actionResult, errorResult, sessionIdParam, textResult, withSession } from "./common.js";

export function registerTabTools(server: McpServer, manager: SessionManager): void {
  server.tool(
    "browser_tabs",
    "List, create, close, or select tabs within a browser session.",
    {
      sessionId: sessionIdParam,
      action: z
        .enum(["list", "new", "close", "select"])
        .describe("Operation to perform on tabs within the target session."),
      index: z
        .number()
        .int()
        .nonnegative()
        .optional()
        .describe("Tab index for 'close' or 'select'. If omitted on 'close', closes the current tab."),
      url: z
        .string()
        .optional()
        .describe("Optional URL to open immediately when action is 'new'."),
    },
    async ({ sessionId, action, index, url }) =>
      withSession(manager, sessionId, async (session) => {
        switch (action) {
          case "list": {
            const tabs = await session.listTabs();
            const listText =
              tabs.length === 0
                ? "No open tabs."
                : tabs
                    .map((t) => `${t.isActive ? "*" : "-"} [${t.index}] ${t.title || "(untitled)"} — ${t.url}`)
                    .join("\n");
            return textResult(`Tabs in session "${session.sessionId}":\n${listText}`);
          }
          case "new": {
            if (url) {
              await validateNavigationUrl(url, manager.getSecurityPolicy());
            }
            await session.newTab(url);
            return actionResult(
              manager,
              session,
              `Opened new tab${url ? ` at ${url}` : ""}`,
              Boolean(url) && manager.getConfig().autoSnapshotOnAction,
            );
          }
          case "select": {
            if (index === undefined) {
              throw new Error("'index' is required when action is 'select'.");
            }
            await session.selectTab(index);
            return actionResult(manager, session, `Selected tab ${index}`);
          }
          case "close": {
            const result = await session.closeTab(index);
            if (result.remainingTabs === 0) {
              return textResult(`Closed tab ${result.closedIndex} in session "${session.sessionId}". No tabs remain open.`);
            }
            return actionResult(manager, session, `Closed tab ${result.closedIndex} (${result.remainingTabs} tab(s) remaining)`);
          }
        }
      }),
  );

  server.tool(
    "browser_resize",
    "Resize the active browser page viewport in the target session.",
    {
      sessionId: sessionIdParam,
      width: z.number().int().positive().describe("Viewport width in pixels."),
      height: z.number().int().positive().describe("Viewport height in pixels."),
    },
    async ({ sessionId, width, height }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        await page.setViewportSize({ width, height });
        return actionResult(manager, session, `Resized viewport to ${width}x${height}`);
      }),
  );

  server.tool(
    "browser_close",
    "Close the target browser session (alias of browser_session_close for single-session compatibility).",
    {
      sessionId: sessionIdParam,
    },
    async ({ sessionId }) => {
      try {
        const result = await manager.closeSession(sessionId);
        return textResult(
          `Closed browser session "${result.closedSessionId}". Remaining sessions: ${result.remainingCount}. Active session: ${result.activeSessionId ?? "(none)"}.`,
        );
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
