import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { validateNavigationUrl } from "../security.js";
import type { SessionManager } from "../sessionManager.js";
import { actionResult, sessionIdParam, withSession } from "./common.js";

export function registerNavigationTools(server: McpServer, manager: SessionManager): void {
  server.tool(
    "browser_navigate",
    "Navigate to a URL in the target browser session.",
    {
      sessionId: sessionIdParam,
      url: z.string().describe("The URL to navigate to."),
      waitUntil: z
        .enum(["load", "domcontentloaded", "networkidle", "commit"])
        .optional()
        .default("load")
        .describe("When to consider navigation succeeded (default: 'load')."),
    },
    async ({ sessionId, url, waitUntil }) =>
      withSession(manager, sessionId, async (session) => {
        await validateNavigationUrl(url, manager.getSecurityPolicy());
        const page = await session.ensureActivePage();
        await page.goto(url, { waitUntil });
        return actionResult(manager, session, `Navigated to ${url}`);
      }),
  );

  server.tool(
    "browser_navigate_back",
    "Go back to the previous page in the browser history.",
    {
      sessionId: sessionIdParam,
    },
    async ({ sessionId }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        await page.goBack();
        return actionResult(manager, session, "Navigated back");
      }),
  );
}
