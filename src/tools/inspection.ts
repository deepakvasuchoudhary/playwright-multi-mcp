import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { writeFileSafe } from "../security.js";
import type { SessionManager } from "../sessionManager.js";
import { actionResult, sessionIdParam, textResult, withSession } from "./common.js";

function safeSerializeResult(value: unknown): string {
  if (value === undefined) {
    return "undefined";
  }
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(
      value,
      (_key, val) => {
        if (typeof val === "bigint") {
          return `${val.toString()}n`;
        }
        if (typeof val === "object" && val !== null) {
          if (seen.has(val)) {
            return "[Circular]";
          }
          seen.add(val);
        }
        return val;
      },
      2,
    );
  } catch {
    return String(value);
  }
}

export function registerInspectionTools(server: McpServer, manager: SessionManager): void {
  server.tool(
    "browser_snapshot",
    "Capture an accessibility tree snapshot of the current page with element refs (e.g. [ref=e5]). Prefer this over screenshots for reasoning and element targeting.",
    {
      sessionId: sessionIdParam,
      filename: z
        .string()
        .optional()
        .describe("Optional file path to save the snapshot text to instead of returning it inline."),
    },
    async ({ sessionId, filename }) =>
      withSession(manager, sessionId, async (session) => {
        if (filename) {
          const snap = await session.capturePageSnapshot(manager.getConfig().snapshotMaxChars);
          const resolved = await writeFileSafe(filename, snap.snapshot, manager.getSecurityPolicy());
          return textResult(`Saved accessibility snapshot for session "${session.sessionId}" (${snap.url}) to ${resolved}`);
        }
        const state = await session.formatStateText({
          includeSnapshot: true,
          maxSnapshotChars: manager.getConfig().snapshotMaxChars,
        });
        return textResult(state);
      }),
  );

  server.tool(
    "browser_take_screenshot",
    "Take a visual screenshot of the current page or a specific element.",
    {
      sessionId: sessionIdParam,
      type: z.enum(["png", "jpeg"]).optional().default("png").describe("Image format (default: 'png')."),
      fullPage: z.boolean().optional().default(false).describe("Capture the full scrollable page."),
      ref: z.string().optional().describe("Optional element ref from snapshot to screenshot only that element."),
      element: z.string().optional().describe("Human-readable description of the element if ref is specified."),
      filename: z.string().optional().describe("Optional file path to write the image to."),
    },
    async ({ sessionId, type, fullPage, ref, element, filename }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        let buffer: Buffer;

        if (ref) {
          const locator = session.resolveRef(ref, element);
          buffer = await locator.screenshot({ type });
        } else {
          buffer = await page.screenshot({ type, fullPage });
        }

        let savedTo: string | undefined;
        if (filename) {
          savedTo = await writeFileSafe(filename, buffer, manager.getSecurityPolicy());
        }

        const mimeType = type === "jpeg" ? "image/jpeg" : "image/png";
        const note = savedTo
          ? `Captured screenshot for session "${session.sessionId}" and saved to ${savedTo}.`
          : `Captured screenshot for session "${session.sessionId}" (${page.url()}).`;

        return {
          content: [
            { type: "text", text: note },
            { type: "image", data: buffer.toString("base64"), mimeType },
          ],
        };
      }),
  );

  server.tool(
    "browser_console_messages",
    "Retrieve captured browser console messages (logs, warnings, errors) for the target session.",
    {
      sessionId: sessionIdParam,
      level: z
        .enum(["error", "warning", "info", "debug"])
        .optional()
        .default("info")
        .describe("Minimum log severity level to return (default: 'info')."),
      clear: z.boolean().optional().default(false).describe("Clear buffered console messages after reading."),
    },
    async ({ sessionId, level, clear }) =>
      withSession(manager, sessionId, async (session) => {
        const entries = session.getConsoleMessages(level, clear);
        if (entries.length === 0) {
          return textResult(`No console messages (>= ${level}) in session "${session.sessionId}".`);
        }
        const formatted = entries
          .map((e) => `[${e.timestamp}] [${e.type.toUpperCase()}] ${e.text}${e.location ? ` (${e.location})` : ""}`)
          .join("\n");
        return textResult(`Console messages for session "${session.sessionId}" (${entries.length}):\n${formatted}`);
      }),
  );

  server.tool(
    "browser_network_requests",
    "List HTTP network requests observed in the target browser session, with optional resource type and URL substring filters.",
    {
      sessionId: sessionIdParam,
      includeStatic: z
        .boolean()
        .optional()
        .default(false)
        .describe("Include static assets (images, stylesheets, fonts, media)."),
      resourceTypes: z
        .array(z.string())
        .optional()
        .describe("Optional filter of Playwright resource types (e.g. ['xhr', 'fetch', 'document'])."),
      urlContains: z
        .string()
        .optional()
        .describe("Optional case-insensitive URL substring filter."),
      clear: z.boolean().optional().default(false).describe("Clear buffered network requests after reading."),
    },
    async ({ sessionId, includeStatic, resourceTypes, urlContains, clear }) =>
      withSession(manager, sessionId, async (session) => {
        const entries = session.getNetworkRequests(includeStatic, clear, { resourceTypes, urlContains });
        if (entries.length === 0) {
          return textResult(`No network requests recorded in session "${session.sessionId}".`);
        }
        const formatted = entries
          .map((e) => {
            const status = e.failedReason
              ? `FAILED (${e.failedReason})`
              : e.status !== undefined
                ? `${e.status} ${e.statusText ?? ""}`.trim()
                : "PENDING";
            const timing = e.durationMs !== undefined ? ` (${e.durationMs} ms)` : "";
            return `[#${e.id}] [${e.method}] ${e.url} (${e.resourceType}) -> ${status}${timing}`;
          })
          .join("\n");
        return textResult(`Network requests for session "${session.sessionId}" (${entries.length}):\n${formatted}`);
      }),
  );

  server.tool(
    "browser_network_details",
    "Inspect full request/response headers, status, timing, and byte sizes for a specific request ID returned by browser_network_requests.",
    {
      sessionId: sessionIdParam,
      requestId: z.number().int().positive().describe("Numeric request ID (e.g. 1) shown by browser_network_requests."),
    },
    async ({ sessionId, requestId }) =>
      withSession(manager, sessionId, async (session) => {
        const entry = await session.getNetworkRequestById(requestId);
        if (!entry) {
          throw new Error(
            `Network request #${requestId} not found in session "${session.sessionId}". Call browser_network_requests to list available IDs.`,
          );
        }
        return textResult(JSON.stringify(entry, null, 2));
      }),
  );

  server.tool(
    "browser_wait_for",
    "Wait for text to appear, text to disappear, or a specified number of seconds in the target session.",
    {
      sessionId: sessionIdParam,
      time: z.number().nonnegative().optional().describe("Time to wait in seconds."),
      text: z.string().optional().describe("Text to wait for to appear on the page."),
      textGone: z.string().optional().describe("Text to wait for to disappear from the page."),
      timeoutMs: z.number().int().positive().optional().default(15000).describe("Timeout in milliseconds (default: 15000)."),
    },
    async ({ sessionId, time, text, textGone, timeoutMs }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        const waited: string[] = [];

        if (time !== undefined) {
          await page.waitForTimeout(time * 1000);
          waited.push(`${time}s`);
        }
        if (text !== undefined) {
          await page.getByText(text).first().waitFor({ state: "visible", timeout: timeoutMs });
          waited.push(`text "${text}" visible`);
        }
        if (textGone !== undefined) {
          await page.getByText(textGone).first().waitFor({ state: "hidden", timeout: timeoutMs });
          waited.push(`text "${textGone}" gone`);
        }

        if (waited.length === 0) {
          throw new Error("Provide at least one of 'time', 'text', or 'textGone'.");
        }

        return actionResult(manager, session, `Waited for ${waited.join(", ")}`);
      }),
  );

  server.tool(
    "browser_evaluate",
    "Evaluate a JavaScript expression or function in the browser page context (or on a specific element ref).",
    {
      sessionId: sessionIdParam,
      function: z
        .string()
        .describe("JavaScript function or expression string, e.g. '() => document.title' or '(el) => el.textContent'."),
      ref: z.string().optional().describe("Optional element ref to pass as the first argument to the function."),
      element: z.string().optional().describe("Human-readable description of the element if ref is specified."),
    },
    async ({ sessionId, function: fnSource, ref, element }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        let evalResult: unknown;

        const normalizedSource = fnSource.trim().replace(/;+\s*$/, "");

        if (ref) {
          const locator = session.resolveRef(ref, element);
          evalResult = await locator.evaluate((el, code) => {
            try {
              const compiled = (0, eval)(`(${code})`);
              return typeof compiled === "function" ? compiled(el) : compiled;
            } catch {
              const fn = new Function("el", code) as (el: Element) => unknown;
              return fn(el);
            }
          }, normalizedSource);
        } else {
          evalResult = await page.evaluate((code) => {
            try {
              const compiled = (0, eval)(`(${code})`);
              return typeof compiled === "function" ? compiled() : compiled;
            } catch {
              const fn = new Function(code) as () => unknown;
              return fn();
            }
          }, normalizedSource);
        }

        const serialized = safeSerializeResult(evalResult);
        return textResult(`Evaluation result (session "${session.sessionId}"):\n${serialized}`);
      }),
  );

  const allowRunCode = manager.getConfig().allowRunCode ?? manager.getConfig().transport === "stdio";
  if (!allowRunCode) {
    return;
  }

  server.tool(
    "browser_run_code",
    "Run a custom async Playwright snippet with `page`, `context`, and `sessionId` in scope.",
    {
      sessionId: sessionIdParam,
      code: z
        .string()
        .describe("Async JavaScript body or arrow function receiving `{ page, context, sessionId }`, e.g. 'async ({ page }) => await page.title()'."),
    },
    async ({ sessionId, code }) =>
      withSession(manager, sessionId, async (session) => {
        const page = await session.ensureActivePage();
        const context = session.getContext();
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
          ...args: string[]
        ) => (arg: { page: typeof page; context: typeof context; sessionId: string }) => Promise<unknown>;

        const trimmed = code.trim();
        let result: unknown;
        if (trimmed.startsWith("async") || trimmed.startsWith("(") || trimmed.startsWith("function")) {
          const fn = new AsyncFunction("arg", `const fn = (${trimmed}); return await fn(arg);`);
          result = await fn({ page, context, sessionId: session.sessionId });
        } else {
          const fn = new AsyncFunction("{ page, context, sessionId }", trimmed);
          result = await fn({ page, context, sessionId: session.sessionId });
        }

        const serialized = safeSerializeResult(result);
        return textResult(`Executed code in session "${session.sessionId}". Return value:\n${serialized}`);
      }),
  );
}
