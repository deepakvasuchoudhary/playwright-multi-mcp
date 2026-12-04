import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { runPageAudit } from "../devtools/pageAudit.js";
import type { SessionManager } from "../sessionManager.js";
import { sessionIdParam, textResult, withSession } from "./common.js";

const categoryEnum = z.enum(["performance", "accessibility", "best-practices", "seo"]);
const deviceEnum = z.enum(["mobile", "desktop"]);

export function registerAuditTools(server: McpServer, manager: SessionManager): void {
  server.tool(
    "browser_audit",
    "Run a comprehensive page audit (Performance, Accessibility, Best Practices, SEO) on the target session's page or a given URL with mobile/desktop emulation and optional network/CPU throttling.",
    {
      sessionId: sessionIdParam,
      url: z
        .string()
        .optional()
        .describe("Optional HTTP(S) URL to navigate to and audit. If omitted, audits the session's current page."),
      mode: z
        .enum(["navigation", "snapshot"])
        .optional()
        .default("navigation")
        .describe("'navigation' reloads/navigates with observers & optional throttling; 'snapshot' audits current page state."),
      categories: z
        .array(categoryEnum)
        .min(1)
        .max(4)
        .optional()
        .describe("Audit categories to run (defaults to all: performance, accessibility, best-practices, seo)."),
      device: deviceEnum
        .optional()
        .default("mobile")
        .describe("Device profile to emulate ('mobile' or 'desktop', default: 'mobile')."),
      throttling: z
        .boolean()
        .optional()
        .default(true)
        .describe("Apply Slow 4G network and 4x CPU throttling during navigation audit on Chromium (default: true)."),
      savePath: z
        .string()
        .optional()
        .describe("Optional file path to save the full JSON audit report."),
    },
    async ({ sessionId, url, mode, categories, device, throttling, savePath }) =>
      withSession(manager, sessionId, async (session) => {
        const report = await runPageAudit(session, {
          url,
          mode,
          categories,
          device,
          throttling,
          savePath,
          securityPolicy: manager.getSecurityPolicy(),
        });
        return textResult(
          `Page audit completed for session "${session.sessionId}" (${report.url}):\n${JSON.stringify(report, null, 2)}`,
        );
      }),
  );

  server.tool(
    "browser_performance_score",
    "Measure a focused performance score (0-1), Core Web Vitals (FCP, LCP, TBT, CLS, TTFB), and optimization opportunities for the current page or a target URL.",
    {
      sessionId: sessionIdParam,
      url: z
        .string()
        .optional()
        .describe("Optional HTTP(S) URL to navigate to and measure. If omitted, measures the session's current page."),
      mode: z
        .enum(["navigation", "snapshot"])
        .optional()
        .default("navigation")
        .describe("'navigation' reloads/navigates to measure cold load; 'snapshot' inspects current page state."),
      device: deviceEnum
        .optional()
        .default("mobile")
        .describe("Device profile to emulate ('mobile' or 'desktop', default: 'mobile')."),
      throttling: z
        .boolean()
        .optional()
        .default(true)
        .describe("Apply Slow 4G network and 4x CPU throttling during navigation audit on Chromium (default: true)."),
    },
    async ({ sessionId, url, mode, device, throttling }) =>
      withSession(manager, sessionId, async (session) => {
        const report = await runPageAudit(session, {
          url,
          mode,
          categories: ["performance"],
          device,
          throttling,
          securityPolicy: manager.getSecurityPolicy(),
        });
        const payload = {
          sessionId: session.sessionId,
          url: report.url,
          device: report.device,
          throttling: report.throttling,
          performanceScore: report.scores.performance?.score ?? null,
          metrics: report.metrics,
          opportunities: report.opportunities,
        };
        return textResult(JSON.stringify(payload, null, 2));
      }),
  );
}
