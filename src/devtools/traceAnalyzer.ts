import type { CdpPerformanceMetrics } from "./cdp.js";

export interface ChromeTraceEvent {
  name: string;
  cat?: string;
  ph?: string;
  ts?: number;
  dur?: number;
  pid?: number;
  tid?: number;
  args?: Record<string, unknown>;
}

export interface LongTaskSummary {
  durationMs: number;
  startOffsetMs: number;
  culprit?: string;
}

export interface LayoutShiftSummary {
  value: number;
  startOffsetMs: number;
  hadRecentInput: boolean;
}

export type TraceInsightCategory =
  | "WebVitals"
  | "LongTasks"
  | "MainThreadBreakdown"
  | "LayoutShifts"
  | "CdpMetrics";

export interface TraceAnalysisResult {
  url: string;
  recordedAt: string;
  totalEvents: number;
  traceDurationMs: number;
  webVitals: {
    ttfbMs?: number;
    fcpMs?: number;
    lcpMs?: number;
    cls: number;
    tbtMs: number;
  };
  longTasks: LongTaskSummary[];
  mainThreadBreakdownMs: Record<string, number>;
  topScripts: Array<{ url: string; totalDurationMs: number; count: number }>;
  layoutShifts: LayoutShiftSummary[];
  cdpMetrics?: CdpPerformanceMetrics;
  savedFilePath?: string;
}

const CATEGORY_MAP: Record<string, string> = {
  EvaluateScript: "Scripting",
  FunctionCall: "Scripting",
  "v8.callFunction": "Scripting",
  RunMicrotasks: "Scripting",
  TimerFire: "Scripting",
  EventDispatch: "Scripting",
  "v8.compile": "Scripting",
  Layout: "Layout",
  UpdateLayoutTree: "Layout",
  ScheduleStyleRecalculation: "Layout",
  InvalidateLayout: "Layout",
  Paint: "Painting",
  CompositeLayers: "Painting",
  UpdateLayerTree: "Painting",
  RasterTask: "Painting",
  DecodeImage: "Painting",
  ParseHTML: "Parsing",
  ParseAuthorStyleSheet: "Parsing",
  MinorGC: "GC",
  MajorGC: "GC",
  "V8.GCCompactor": "GC",
  "V8.GCScavenger": "GC",
};

/**
 * Parses raw Chrome DevTools trace events and computes Core Web Vitals, Long Tasks,
 * Total Blocking Time (TBT), CLS, and main-thread category breakdown.
 */
export function analyzeTraceEvents(
  events: ChromeTraceEvent[],
  url: string,
  cdpMetrics?: CdpPerformanceMetrics,
  savedFilePath?: string,
): TraceAnalysisResult {
  let minTs = Infinity;
  let maxTs = -Infinity;
  let navStartTs: number | undefined;
  let firstResponseTs: number | undefined;
  let fcpTs: number | undefined;
  let lcpTs: number | undefined;

  const longTasks: LongTaskSummary[] = [];
  const layoutShifts: LayoutShiftSummary[] = [];
  const mainThreadBreakdownMs: Record<string, number> = {
    Scripting: 0,
    Layout: 0,
    Painting: 0,
    Parsing: 0,
    GC: 0,
    Other: 0,
  };
  const scriptMap = new Map<string, { totalDurationMs: number; count: number }>();

  for (const evt of events) {
    if (typeof evt.ts === "number" && evt.ts > 0) {
      if (evt.ts < minTs) minTs = evt.ts;
      const endTs = evt.ts + (typeof evt.dur === "number" ? evt.dur : 0);
      if (endTs > maxTs) maxTs = endTs;
    }

    if (evt.name === "navigationStart" && typeof evt.ts === "number") {
      navStartTs = evt.ts;
    } else if (evt.name === "ResourceReceiveResponse" && firstResponseTs === undefined && typeof evt.ts === "number") {
      firstResponseTs = evt.ts;
    } else if (evt.name === "firstContentfulPaint" && typeof evt.ts === "number") {
      fcpTs = evt.ts;
    } else if (evt.name === "largestContentfulPaint::Candidate" && typeof evt.ts === "number") {
      lcpTs = evt.ts;
    } else if (evt.name === "LayoutShift" && evt.args && typeof evt.args.data === "object" && evt.args.data !== null) {
      const data = evt.args.data as Record<string, unknown>;
      const score = typeof data.score === "number" ? data.score : 0;
      const hadRecentInput = Boolean(data.had_recent_input);
      if (score > 0 && typeof evt.ts === "number") {
        layoutShifts.push({
          value: round2(score, 4),
          startOffsetMs: round2((evt.ts - (navStartTs ?? minTs)) / 1000, 1),
          hadRecentInput,
        });
      }
    }
  }

  const originTs = navStartTs ?? (Number.isFinite(minTs) ? minTs : 0);
  const traceDurationMs = Number.isFinite(minTs) && Number.isFinite(maxTs) ? round2((maxTs - minTs) / 1000, 1) : 0;

  let tbtMs = 0;

  interface CompleteSlice {
    name: string;
    ts: number;
    endTs: number;
    dur: number;
    culprit?: string;
  }

  const slicesByThread = new Map<string, CompleteSlice[]>();

  for (const evt of events) {
    if (evt.ph !== "X" || typeof evt.dur !== "number" || typeof evt.ts !== "number") {
      continue;
    }

    const threadKey = `${evt.pid ?? 0}:${evt.tid ?? 0}`;
    let list = slicesByThread.get(threadKey);
    if (!list) {
      list = [];
      slicesByThread.set(threadKey, list);
    }

    const data = evt.args?.data as Record<string, unknown> | undefined;
    const scriptUrl = typeof data?.url === "string" && data.url ? data.url : undefined;
    const fnName = typeof data?.functionName === "string" && data.functionName ? data.functionName : undefined;
    const culprit = scriptUrl ?? fnName;

    list.push({
      name: evt.name,
      ts: evt.ts,
      endTs: evt.ts + evt.dur,
      dur: evt.dur,
      culprit,
    });

    if (evt.name === "EvaluateScript" || evt.name === "v8.compile") {
      const urlLabel = scriptUrl ?? "(inline/eval)";
      const durMs = evt.dur / 1000;
      const prev = scriptMap.get(urlLabel) ?? { totalDurationMs: 0, count: 0 };
      prev.totalDurationMs += durMs;
      prev.count += 1;
      scriptMap.set(urlLabel, prev);
    }
  }

  // Compute exclusive self-time per thread stack so nested child slices are never double-counted,
  // and attribute each Long Task (> 50 ms) to its heaviest nested culprit.
  for (const threadSlices of slicesByThread.values()) {
    threadSlices.sort((a, b) => a.ts - b.ts || b.dur - a.dur);

    interface StackFrame {
      slice: CompleteSlice;
      childDurUs: number;
      topChildLabel?: string;
      topChildDurUs: number;
    }

    const stack: StackFrame[] = [];

    const popFrame = (frame: StackFrame) => {
      const selfUs = Math.max(0, frame.slice.dur - frame.childDurUs);
      const selfMs = selfUs / 1000;
      const isRunTask = frame.slice.name === "RunTask" || frame.slice.name === "ThreadControllerImpl::RunTask";

      if (isRunTask) {
        const durMs = frame.slice.dur / 1000;
        if (durMs > 50) {
          tbtMs += durMs - 50;
          longTasks.push({
            durationMs: round2(durMs, 1),
            startOffsetMs: round2((frame.slice.ts - originTs) / 1000, 1),
            culprit: frame.topChildLabel,
          });
        }
        if (selfMs > 0) {
          mainThreadBreakdownMs.Other = round2(mainThreadBreakdownMs.Other + selfMs, 2);
        }
      } else {
        const bucket = CATEGORY_MAP[frame.slice.name];
        if (bucket && selfMs > 0) {
          mainThreadBreakdownMs[bucket] = round2(mainThreadBreakdownMs[bucket] + selfMs, 2);
        }
      }

      const parent = stack[stack.length - 1];
      if (parent) {
        parent.childDurUs += frame.slice.dur;
        const label = frame.slice.culprit ?? (CATEGORY_MAP[frame.slice.name] ? frame.slice.name : frame.topChildLabel);
        if (label && frame.slice.dur > parent.topChildDurUs) {
          parent.topChildDurUs = frame.slice.dur;
          parent.topChildLabel = label;
        }
      }
    };

    for (const slice of threadSlices) {
      while (stack.length > 0 && stack[stack.length - 1].slice.endTs <= slice.ts) {
        const finished = stack.pop()!;
        popFrame(finished);
      }
      stack.push({
        slice,
        childDurUs: 0,
        topChildLabel: slice.culprit,
        topChildDurUs: 0,
      });
    }

    while (stack.length > 0) {
      popFrame(stack.pop()!);
    }
  }

  longTasks.sort((a, b) => b.durationMs - a.durationMs);

  const topScripts = [...scriptMap.entries()]
    .map(([scriptUrl, stats]) => ({
      url: scriptUrl,
      totalDurationMs: round2(stats.totalDurationMs, 2),
      count: stats.count,
    }))
    .sort((a, b) => b.totalDurationMs - a.totalDurationMs)
    .slice(0, 10);

  const cls = round2(
    layoutShifts.filter((s) => !s.hadRecentInput).reduce((acc, item) => acc + item.value, 0),
    4,
  );

  return {
    url,
    recordedAt: new Date().toISOString(),
    totalEvents: events.length,
    traceDurationMs,
    webVitals: {
      ttfbMs: firstResponseTs !== undefined && navStartTs !== undefined ? round2((firstResponseTs - navStartTs) / 1000, 1) : undefined,
      fcpMs: fcpTs !== undefined ? round2((fcpTs - originTs) / 1000, 1) : undefined,
      lcpMs: lcpTs !== undefined ? round2((lcpTs - originTs) / 1000, 1) : undefined,
      cls,
      tbtMs: round2(tbtMs, 1),
    },
    longTasks: longTasks.slice(0, 15),
    mainThreadBreakdownMs,
    topScripts,
    layoutShifts: layoutShifts.slice(0, 15),
    cdpMetrics,
    savedFilePath,
  };
}

export function formatTraceSummary(analysis: TraceAnalysisResult): string {
  const lines: string[] = [
    `Performance Trace Summary for ${analysis.url}`,
    `Recorded: ${analysis.recordedAt} | Events: ${analysis.totalEvents} | Trace Duration: ${analysis.traceDurationMs} ms`,
  ];
  if (analysis.savedFilePath) {
    lines.push(`Saved raw trace: ${analysis.savedFilePath}`);
  }
  lines.push(
    "",
    "### Core Web Vitals & Timings",
    `- TTFB: ${analysis.webVitals.ttfbMs !== undefined ? `${analysis.webVitals.ttfbMs} ms` : "n/a"}`,
    `- FCP: ${analysis.webVitals.fcpMs !== undefined ? `${analysis.webVitals.fcpMs} ms` : "n/a"}`,
    `- LCP: ${analysis.webVitals.lcpMs !== undefined ? `${analysis.webVitals.lcpMs} ms` : "n/a"}`,
    `- TBT: ${analysis.webVitals.tbtMs} ms (${analysis.longTasks.length} long task(s) > 50 ms)`,
    `- CLS: ${analysis.webVitals.cls}`,
    "",
    "### Main-Thread Breakdown",
    ...Object.entries(analysis.mainThreadBreakdownMs)
      .filter(([, ms]) => ms > 0)
      .map(([cat, ms]) => `- ${cat}: ${round2(ms, 1)} ms`),
    "",
    "Available insights for browser_trace_insight: WebVitals, LongTasks, MainThreadBreakdown, LayoutShifts, CdpMetrics",
  );
  return lines.join("\n");
}

export function formatTraceInsight(analysis: TraceAnalysisResult, insight: TraceInsightCategory): string {
  switch (insight) {
    case "WebVitals":
      return JSON.stringify({ url: analysis.url, webVitals: analysis.webVitals }, null, 2);
    case "LongTasks":
      return JSON.stringify(
        {
          url: analysis.url,
          tbtMs: analysis.webVitals.tbtMs,
          longTasks: analysis.longTasks,
          topScripts: analysis.topScripts,
        },
        null,
        2,
      );
    case "MainThreadBreakdown":
      return JSON.stringify(
        {
          url: analysis.url,
          mainThreadBreakdownMs: analysis.mainThreadBreakdownMs,
          topScripts: analysis.topScripts,
        },
        null,
        2,
      );
    case "LayoutShifts":
      return JSON.stringify(
        {
          url: analysis.url,
          cls: analysis.webVitals.cls,
          layoutShifts: analysis.layoutShifts,
        },
        null,
        2,
      );
    case "CdpMetrics":
      return JSON.stringify(
        {
          url: analysis.url,
          cdpMetrics: analysis.cdpMetrics ?? null,
        },
        null,
        2,
      );
  }
}

function round2(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
