import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { scoreLogNormal, validateAuditUrl } from "../src/devtools/pageAudit.js";
import { analyzeTraceEvents, formatTraceInsight, formatTraceSummary } from "../src/devtools/traceAnalyzer.js";

test("scoreLogNormal and validateAuditUrl follow log-normal scoring and HTTP(S) validation", () => {
  assert.equal(scoreLogNormal(0, 1800, 3000), 1);
  const atP10 = scoreLogNormal(1800, 1800, 3000);
  assert.ok(atP10 >= 0.89 && atP10 <= 0.91, `Expected ~0.9 at p10, got ${atP10}`);
  const atMedian = scoreLogNormal(3000, 1800, 3000);
  assert.ok(atMedian >= 0.49 && atMedian <= 0.51, `Expected ~0.5 at median, got ${atMedian}`);
  const verySlow = scoreLogNormal(12000, 1800, 3000);
  assert.ok(verySlow < 0.1, `Expected < 0.1 for slow value, got ${verySlow}`);

  assert.equal(validateAuditUrl("https://example.com/path").hostname, "example.com");
  assert.throws(() => validateAuditUrl("file:///etc/passwd"), /Only http:\/\/ and https:\/\//);
  assert.throws(() => validateAuditUrl("https://user:pass@example.com"), /embedded credentials/i);
});

test("analyzeTraceEvents computes Web Vitals, Long Tasks, TBT, CLS, and insights", () => {
  const events = [
    { name: "navigationStart", ph: "R", ts: 1_000_000 },
    { name: "ResourceReceiveResponse", ph: "I", ts: 1_120_000 },
    { name: "firstContentfulPaint", ph: "I", ts: 1_350_000 },
    { name: "largestContentfulPaint::Candidate", ph: "I", ts: 1_850_000 },
    { name: "RunTask", ph: "X", ts: 1_400_000, dur: 140_000 },
    { name: "EvaluateScript", ph: "X", ts: 1_410_000, dur: 75_000, args: { data: { url: "https://cdn.test/app.js" } } },
    { name: "FunctionCall", ph: "X", ts: 1_420_000, dur: 20_000, args: { data: { functionName: "renderApp" } } },
    { name: "Layout", ph: "X", ts: 1_500_000, dur: 25_000 },
    { name: "LayoutShift", ph: "I", ts: 1_600_000, args: { data: { score: 0.08, had_recent_input: false } } },
    { name: "LayoutShift", ph: "I", ts: 1_700_000, args: { data: { score: 0.25, had_recent_input: true } } },
  ];

  const analysis = analyzeTraceEvents(events, "https://example.test/");
  assert.equal(analysis.webVitals.ttfbMs, 120);
  assert.equal(analysis.webVitals.fcpMs, 350);
  assert.equal(analysis.webVitals.lcpMs, 850);
  assert.equal(analysis.webVitals.tbtMs, 90);
  assert.equal(analysis.webVitals.cls, 0.08);
  assert.equal(analysis.longTasks.length, 1);
  assert.equal(analysis.longTasks[0]?.culprit, "https://cdn.test/app.js");
  assert.equal(analysis.topScripts[0]?.url, "https://cdn.test/app.js");
  // FunctionCall (20ms) nested inside EvaluateScript (75ms) must not double-count Scripting
  assert.equal(analysis.mainThreadBreakdownMs.Scripting, 75);
  assert.equal(analysis.mainThreadBreakdownMs.Layout, 25);
  assert.equal(analysis.mainThreadBreakdownMs.Other, 40);

  const summary = formatTraceSummary(analysis);
  assert.match(summary, /FCP: 350 ms/);
  assert.match(summary, /TBT: 90 ms/);

  const longTasksJson = JSON.parse(formatTraceInsight(analysis, "LongTasks"));
  assert.equal(longTasksJson.longTasks[0].durationMs, 140);
});

let server: http.Server;
let baseUrl: string;

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/perf") {
      res.writeHead(200, { "content-type": "text/html", "x-test-header": "perf-ok" });
      res.end(`<!doctype html>
        <html lang="en">
          <head>
            <meta charset="utf-8" />
            <meta name="viewport" content="width=device-width, initial-scale=1" />
            <meta name="description" content="Performance test page" />
            <title>Perf Test Page</title>
            <style>
              .hero-btn { color: rgb(255, 255, 255); background-color: rgb(10, 80, 200); padding: 12px; }
              @media (prefers-color-scheme: dark) {
                body { background-color: rgb(18, 18, 18); }
              }
            </style>
          </head>
          <body>
            <h1>Performance Benchmark</h1>
            <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
            <button id="cta" class="hero-btn" style="border-radius: 6px;" onclick="alert('confirmed'); document.getElementById('dialog-out').textContent='accepted';">Run Action</button>
            <p id="dialog-out">pending</p>
          </body>
        </html>`);
      return;
    }

    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><html><head><title>OK</title></head><body><h1>OK</h1></body></html>");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind DevTools test HTTP server");
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("MCP E2E: page audit, performance score, trace insights, emulate, CSS styles, and network details", async () => {
  const entryPath = path.resolve(process.cwd(), "dist/index.js");
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pw-multi-devtools-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath, "--headless", "--allowed-roots", `${process.cwd()},${tmpDir}`],
  });

  const client = new Client({ name: "devtools-e2e-client", version: "1.0.0" });
  await client.connect(transport);

  try {
    const toolsList = await client.listTools();
    const names = new Set(toolsList.tools.map((t) => t.name));
    for (const expected of [
      "browser_audit",
      "browser_performance_score",
      "browser_trace_start",
      "browser_trace_stop",
      "browser_trace_insight",
      "browser_performance_metrics",
      "browser_emulate",
      "browser_css_styles",
      "browser_network_requests",
      "browser_network_details",
    ]) {
      assert.ok(names.has(expected), `Missing tool: ${expected}`);
    }

    const createRes = await client.callTool({
      name: "browser_session_create",
      arguments: { sessionId: "perf-session", initialUrl: `${baseUrl}/perf` },
    });
    assert.match(getText(createRes), /Session: perf-session/);

    // 1. Network requests list & detailed header inspection
    const netListRes = await client.callTool({
      name: "browser_network_requests",
      arguments: { sessionId: "perf-session", urlContains: "/perf" },
    });
    const netListText = getText(netListRes);
    const reqIdMatch = netListText.match(/\[#(\d+)\]/);
    assert.ok(reqIdMatch, `Expected request ID in network list: ${netListText}`);
    const netDetailsRes = await client.callTool({
      name: "browser_network_details",
      arguments: { sessionId: "perf-session", requestId: Number(reqIdMatch[1]) },
    });
    const netDetailsJson = JSON.parse(getText(netDetailsRes));
    assert.equal(netDetailsJson.responseHeaders?.["x-test-header"], "perf-ok");
    assert.ok(netDetailsJson.sizes && netDetailsJson.sizes.responseHeadersSize > 0, "Expected resolved network sizes");

    // 2. Page audit detects missing img[alt] and unsized image while scoring all 4 categories
    const auditRes = await client.callTool({
      name: "browser_audit",
      arguments: {
        sessionId: "perf-session",
        device: "desktop",
        throttling: false,
      },
    });
    const auditText = getText(auditRes);
    assert.match(auditText, /"performance"/);
    assert.match(auditText, /"accessibility"/);
    assert.match(auditText, /"best-practices"/);
    assert.match(auditText, /"seo"/);
    assert.match(auditText, /image-alt/);

    // 3. Performance score tool
    const scoreRes = await client.callTool({
      name: "browser_performance_score",
      arguments: {
        sessionId: "perf-session",
        mode: "snapshot",
        device: "mobile",
      },
    });
    const scoreJson = JSON.parse(getText(scoreRes));
    assert.equal(typeof scoreJson.performanceScore, "number");
    assert.ok(scoreJson.metrics["first-contentful-paint"]);

    // 4. CDP live performance metrics
    const metricsRes = await client.callTool({
      name: "browser_performance_metrics",
      arguments: { sessionId: "perf-session" },
    });
    const metricsJson = JSON.parse(getText(metricsRes));
    assert.ok(metricsJson.cdpMetrics?.metrics?.Nodes > 0);

    // 5. Performance trace start/stop + save .json.gz + analyze insight
    const traceFile = path.join(tmpDir, "trace.json.gz");
    const traceRes = await client.callTool({
      name: "browser_trace_start",
      arguments: {
        sessionId: "perf-session",
        reload: true,
        autoStop: true,
        waitAfterLoadMs: 300,
        filePath: traceFile,
      },
    });
    const traceText = getText(traceRes);
    assert.match(traceText, /Performance Trace Summary/);
    const stat = await fs.stat(traceFile);
    assert.ok(stat.size > 0, "Expected compressed trace file to be non-empty");

    const insightRes = await client.callTool({
      name: "browser_trace_insight",
      arguments: {
        sessionId: "perf-session",
        insight: "MainThreadBreakdown",
      },
    });
    const insightJson = JSON.parse(getText(insightRes));
    assert.ok(insightJson.mainThreadBreakdownMs);

    // 6. Emulate dark mode + viewport + CSS inspection
    const emulateRes = await client.callTool({
      name: "browser_emulate",
      arguments: {
        sessionId: "perf-session",
        colorScheme: "dark",
        viewport: { width: 800, height: 600 },
      },
    });
    assert.match(getText(emulateRes), /colorScheme=dark/);

    const snapRes = await client.callTool({
      name: "browser_snapshot",
      arguments: { sessionId: "perf-session" },
    });
    const btnRef = findRefForRole(getText(snapRes), "button");
    assert.ok(btnRef, "Expected button ref in snapshot");

    const cssRes = await client.callTool({
      name: "browser_css_styles",
      arguments: {
        sessionId: "perf-session",
        ref: btnRef,
        computedProperties: ["border-radius"],
      },
    });
    const cssText = getText(cssRes);
    assert.match(cssText, /hero-btn/);
    assert.match(cssText, /border-radius/);
    assert.match(cssText, /6px/);

    // 7. Evaluation trailing-semicolon & BigInt safety
    const evalRes = await client.callTool({
      name: "browser_evaluate",
      arguments: { sessionId: "perf-session", function: "() => document.title;" },
    });
    assert.match(getText(evalRes), /Perf Test Page/);

    const runCodeRes = await client.callTool({
      name: "browser_run_code",
      arguments: { sessionId: "perf-session", code: "async () => ({ count: 42n })" },
    });
    assert.match(getText(runCodeRes), /42n/);

    // 8. Dialog triggered by click must be handleable without deadlocking runExclusive
    const clickPromise = client.callTool({
      name: "browser_click",
      arguments: { sessionId: "perf-session", ref: btnRef },
    });
    await new Promise((r) => setTimeout(r, 250));
    const dialogRes = await client.callTool({
      name: "browser_handle_dialog",
      arguments: { sessionId: "perf-session", accept: true },
    });
    assert.match(getText(dialogRes), /accepted alert dialog/);
    const clickResult = await clickPromise;
    assert.match(getText(clickResult), /accepted/);

    await client.callTool({ name: "browser_session_close", arguments: { all: true } });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    await client.close();
  }
});

function getText(res: unknown): string {
  const result = res as { content?: Array<{ type: string; text?: string }>; isError?: boolean };
  const text = (result.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
  if (result.isError) {
    throw new Error(`Tool call failed: ${text}`);
  }
  return text;
}

function findRefForRole(snapshotText: string, role: string): string | null {
  const re = new RegExp(`-\\s+${role}\\b[^\\n]*\\[ref=(e\\d+)\\]`, "i");
  return snapshotText.match(re)?.[1] ?? null;
}
