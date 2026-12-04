import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { BrowserSession } from "../browserSession.js";
import {
  applyEmulation,
  assertChromiumSession,
  collectCdpPerformanceMetrics,
  inspectElementCssStyles,
} from "../devtools/cdp.js";
import {
  analyzeTraceEvents,
  formatTraceInsight,
  formatTraceSummary,
  type ChromeTraceEvent,
} from "../devtools/traceAnalyzer.js";
import { resolveSafePath, type SecurityPolicy } from "../security.js";
import type { SessionManager } from "../sessionManager.js";
import { sessionIdParam, textResult, withSession } from "./common.js";

const MAX_TRACE_EVENTS = 500_000;

const DEFAULT_TRACE_CATEGORIES = [
  "-*",
  "devtools.timeline",
  "v8.execute",
  "disabled-by-default-devtools.timeline",
  "disabled-by-default-devtools.timeline.frame",
  "disabled-by-default-devtools.timeline.stack",
  "blink.user_timing",
  "latencyInfo",
  "loading",
];

async function* generateTraceJsonChunks(events: ChromeTraceEvent[]): AsyncGenerator<string> {
  yield '{"traceEvents":[';
  for (let i = 0; i < events.length; i++) {
    yield i === 0 ? JSON.stringify(events[i]) : `,${JSON.stringify(events[i])}`;
  }
  yield "]}";
}

async function stopAndAnalyzeTrace(
  session: BrowserSession,
  securityPolicy: SecurityPolicy,
  filePath?: string,
): Promise<string> {
  const active = session.getActiveTrace();
  if (!active) {
    throw new Error(`No active performance trace running in session "${session.sessionId}".`);
  }

  const { cdp, events, onData, page, url } = active;
  session.setActiveTrace(null);

  try {
    const completed = new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cdp.off("Tracing.tracingComplete", done);
          resolve();
        }
      };
      const timer = setTimeout(done, 15_000);
      cdp.on("Tracing.tracingComplete", done);
    });

    await cdp.send("Tracing.end");
    await completed;
  } finally {
    cdp.off("Tracing.dataCollected", onData);
  }

  let savedFilePath: string | undefined;
  if (filePath) {
    const resolved = await resolveSafePath(filePath, securityPolicy);
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    const source = Readable.from(generateTraceJsonChunks(events));
    const destination = createWriteStream(resolved);
    if (resolved.endsWith(".gz")) {
      await pipeline(source, zlib.createGzip(), destination);
    } else {
      await pipeline(source, destination);
    }
    savedFilePath = resolved;
  }

  const cdpMetrics = await collectCdpPerformanceMetrics(session, page).catch(() => undefined);
  const analysis = analyzeTraceEvents(events, url, cdpMetrics, savedFilePath);
  session.setLastTraceAnalysis(analysis);
  const summary = formatTraceSummary(analysis);
  if (active.droppedEvents > 0) {
    return `${summary}\n\nNote: Trace exceeded ${MAX_TRACE_EVENTS} event cap (${active.droppedEvents} trailing events omitted to protect memory).`;
  }
  return summary;
}

export function registerDevtoolsTools(server: McpServer, manager: SessionManager): void {
  server.tool(
    "browser_trace_start",
    "Start a Chrome DevTools CDP performance trace on the target session to measure Core Web Vitals, Long Tasks, TBT, and main-thread breakdown.",
    {
      sessionId: sessionIdParam,
      reload: z
        .boolean()
        .optional()
        .default(true)
        .describe("Clear state via about:blank and reload the current URL once tracing begins (default: true)."),
      ignoreCache: z
        .boolean()
        .optional()
        .default(false)
        .describe("Disable HTTP cache during reload when reload=true (default: false)."),
      autoStop: z
        .boolean()
        .optional()
        .default(true)
        .describe("Automatically stop tracing after waitAfterLoadMs and return the parsed insights (default: true)."),
      waitAfterLoadMs: z
        .number()
        .int()
        .min(0)
        .max(30_000)
        .optional()
        .default(1500)
        .describe("Milliseconds to wait after load/start before auto-stopping trace (default: 1500)."),
      includeScreenshots: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include DevTools timeline screenshots in trace categories (default: false)."),
      filePath: z
        .string()
        .optional()
        .describe("Optional path to save raw Chrome DevTools trace data (.json or .json.gz) when autoStop=true."),
    },
    async ({ sessionId, reload, ignoreCache, autoStop, waitAfterLoadMs, includeScreenshots, filePath }) =>
      withSession(manager, sessionId, async (session) => {
        assertChromiumSession(session, "Performance tracing");
        if (session.getActiveTrace()) {
          throw new Error(
            `A performance trace is already running in session "${session.sessionId}". Call browser_trace_stop first.`,
          );
        }

        const page = await session.ensureActivePage();
        const targetUrl = page.url();
        if (reload && (!targetUrl || targetUrl === "about:blank")) {
          throw new Error("Navigate to a URL before starting a reload trace, or pass reload: false.");
        }

        const cdp = await session.getCdpSession(page);
        const events: ChromeTraceEvent[] = [];
        const traceState = {
          page,
          cdp,
          url: targetUrl,
          events,
          droppedEvents: 0,
          onData: (payload: { value: Array<Record<string, unknown>> }) => {
            if (!Array.isArray(payload?.value)) {
              return;
            }
            for (const item of payload.value) {
              if (events.length < MAX_TRACE_EVENTS) {
                events.push(item as unknown as ChromeTraceEvent);
              } else {
                traceState.droppedEvents += 1;
              }
            }
          },
          startedAt: Date.now(),
        };

        const categories = includeScreenshots
          ? [...DEFAULT_TRACE_CATEGORIES, "disabled-by-default-devtools.screenshot"]
          : DEFAULT_TRACE_CATEGORIES;

        if (reload) {
          await page.goto("about:blank", { waitUntil: "load" });
        }

        cdp.on("Tracing.dataCollected", traceState.onData);
        session.setActiveTrace(traceState);

        try {
          await cdp.send("Tracing.start", {
            categories: categories.join(","),
            transferMode: "ReportEvents",
          });

          if (reload) {
            if (ignoreCache) {
              await cdp.send("Network.enable");
              await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
            }
            try {
              await page.goto(targetUrl, { waitUntil: "load" });
            } finally {
              if (ignoreCache) {
                await cdp.send("Network.setCacheDisabled", { cacheDisabled: false }).catch(() => undefined);
              }
            }
          }

          if (autoStop) {
            if (waitAfterLoadMs > 0) {
              await page.waitForTimeout(waitAfterLoadMs);
            }
            const summary = await stopAndAnalyzeTrace(session, manager.getSecurityPolicy(), filePath);
            return textResult(summary);
          }

          return textResult(
            `Performance trace started for session "${session.sessionId}" (${targetUrl}). Call browser_trace_stop to stop and analyze it.`,
          );
        } catch (error) {
          if (session.getActiveTrace()) {
            session.setActiveTrace(null);
            cdp.off("Tracing.dataCollected", traceState.onData);
            await cdp.send("Tracing.end").catch(() => undefined);
          }
          throw error;
        }
      }),
  );

  server.tool(
    "browser_trace_stop",
    "Stop an active performance trace in the target session, optionally save the raw trace file, and return analyzed performance insights.",
    {
      sessionId: sessionIdParam,
      filePath: z
        .string()
        .optional()
        .describe("Optional path to save the raw Chrome DevTools trace (.json or .json.gz)."),
    },
    async ({ sessionId, filePath }) =>
      withSession(manager, sessionId, async (session) => {
        const summary = await stopAndAnalyzeTrace(session, manager.getSecurityPolicy(), filePath);
        return textResult(summary);
      }),
  );

  server.tool(
    "browser_trace_insight",
    "Inspect detailed metrics for a specific insight category from the most recent recorded trace in the target session.",
    {
      sessionId: sessionIdParam,
      insight: z
        .enum(["WebVitals", "LongTasks", "MainThreadBreakdown", "LayoutShifts", "CdpMetrics"])
        .describe("Insight category to inspect from the latest recorded trace."),
    },
    async ({ sessionId, insight }) =>
      withSession(manager, sessionId, async (session) => {
        const analysis = session.getLastTraceAnalysis();
        if (!analysis) {
          throw new Error(
            `No recorded trace found in session "${session.sessionId}". Run browser_trace_start first.`,
          );
        }
        return textResult(formatTraceInsight(analysis, insight));
      }),
  );

  server.tool(
    "browser_performance_metrics",
    "Capture live Chromium DevTools performance metrics (JS heap usage, DOM nodes, layout/recalc counts, script duration) and current navigation/paint timings without reloading.",
    {
      sessionId: sessionIdParam,
    },
    async ({ sessionId }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        const cdpMetrics =
          session.browserEngine === "chromium"
            ? await collectCdpPerformanceMetrics(session, page)
            : undefined;
        const pageTimings = await page.evaluate(() => {
          const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
          const paints = performance.getEntriesByType("paint");
          const fcp = paints.find((p) => p.name === "first-contentful-paint");
          return {
            url: window.location.href,
            domNodes: document.querySelectorAll("*").length,
            ttfbMs: nav ? Math.round(nav.responseStart - nav.requestStart) : null,
            domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
            loadMs: nav ? Math.round(nav.loadEventEnd) : null,
            fcpMs: fcp ? Math.round(fcp.startTime) : null,
            resourceCount: performance.getEntriesByType("resource").length,
          };
        });
        return textResult(
          JSON.stringify(
            {
              sessionId: session.sessionId,
              engine: session.browserEngine,
              pageTimings,
              cdpMetrics: cdpMetrics ?? null,
            },
            null,
            2,
          ),
        );
      }),
  );

  server.tool(
    "browser_emulate",
    "Emulate network conditions, CPU throttling, viewport/mobile device metrics, userAgent, geolocation, CSS media features (colorScheme, reducedMotion, forcedColors, contrast), or extra HTTP headers on a session.",
    {
      sessionId: sessionIdParam,
      networkConditions: z
        .enum(["none", "Offline", "Slow 3G", "Fast 3G", "Slow 4G", "Fast 4G"])
        .optional()
        .describe("Network throttling preset ('none' clears throttling; requires Chromium)."),
      cpuThrottlingRate: z
        .number()
        .min(1)
        .max(20)
        .optional()
        .describe("CPU slowdown factor 1..20 (1 disables throttling; requires Chromium)."),
      viewport: z
        .object({
          width: z.number().int().positive(),
          height: z.number().int().positive(),
          deviceScaleFactor: z.number().positive().optional(),
          isMobile: z.boolean().optional(),
          hasTouch: z.boolean().optional(),
        })
        .nullable()
        .optional()
        .describe("Device viewport override, or null to clear device metrics override."),
      userAgent: z
        .string()
        .optional()
        .describe("User-Agent override string, or empty string '' to reset (Chromium)."),
      geolocation: z
        .object({
          latitude: z.number().min(-90).max(90),
          longitude: z.number().min(-180).max(180),
          accuracy: z.number().nonnegative().optional(),
        })
        .nullable()
        .optional()
        .describe("Geolocation override, or null to clear."),
      colorScheme: z.enum(["dark", "light", "no-preference"]).optional().describe("Emulate prefers-color-scheme."),
      reducedMotion: z.enum(["reduce", "no-preference"]).optional().describe("Emulate prefers-reduced-motion."),
      forcedColors: z.enum(["active", "none"]).optional().describe("Emulate forced-colors media feature."),
      contrast: z.enum(["more", "no-preference"]).optional().describe("Emulate prefers-contrast media feature."),
      extraHttpHeaders: z
        .record(z.string(), z.string())
        .optional()
        .describe("Extra HTTP headers sent on requests in this session's context (pass {} to clear)."),
    },
    async ({
      sessionId,
      networkConditions,
      cpuThrottlingRate,
      viewport,
      userAgent,
      geolocation,
      colorScheme,
      reducedMotion,
      forcedColors,
      contrast,
      extraHttpHeaders,
    }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        const emulationOpts = {
          networkConditions,
          cpuThrottlingRate,
          viewport,
          userAgent,
          geolocation,
          colorScheme,
          reducedMotion,
          forcedColors,
          contrast,
          extraHttpHeaders,
        };
        const applied = await applyEmulation(session, page, emulationOpts);
        session.mergeEmulationState(emulationOpts);
        if (applied.length === 0) {
          return textResult(`No emulation options supplied for session "${session.sessionId}".`);
        }
        return textResult(`Applied emulation on session "${session.sessionId}": ${applied.join(", ")}`);
      }),
  );

  server.tool(
    "browser_css_styles",
    "Inspect computed CSS styles, inline styles, and matched CSS cascade rules for an element ref from browser_snapshot.",
    {
      sessionId: sessionIdParam,
      ref: z.string().describe("Element ref from browser_snapshot (e.g. 'e3')."),
      element: z.string().optional().describe("Human-readable description of the target element."),
      computedProperties: z
        .array(z.string())
        .optional()
        .describe("Additional kebab-case CSS property names to include in computed styles."),
      includeMatchedRules: z
        .boolean()
        .optional()
        .default(true)
        .describe("Include matched CSS selector rules from stylesheets via CDP (default: true)."),
      maxRules: z
        .number()
        .int()
        .positive()
        .optional()
        .default(25)
        .describe("Maximum number of matched CSS rules to return (default: 25)."),
    },
    async ({ sessionId, ref, element, computedProperties, includeMatchedRules, maxRules }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        const locator = session.resolveRef(ref, element);
        const styles = await inspectElementCssStyles(session, page, locator, {
          computedProperties,
          includeMatchedRules,
          maxRules,
        });
        return textResult(
          `CSS styles for [${ref}] in session "${session.sessionId}":\n${JSON.stringify(styles, null, 2)}`,
        );
      }),
  );
}
