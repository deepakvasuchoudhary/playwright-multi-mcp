import fs from "node:fs/promises";
import path from "node:path";
import type { CDPSession } from "playwright";
import type { BrowserSession } from "../browserSession.js";
import { validateNavigationUrl, writeFileSafe, type SecurityPolicy } from "../security.js";
import {
  DEVICE_PROFILES,
  NETWORK_PRESETS,
  applyEmulation,
  collectCdpPerformanceMetrics,
  type CdpPerformanceMetrics,
} from "./cdp.js";

export type AuditCategory = "performance" | "accessibility" | "best-practices" | "seo";
export type AuditDevice = "mobile" | "desktop";
export type AuditMode = "navigation" | "snapshot";

export interface AuditNodeDetail {
  selector: string;
  snippet: string;
  label?: string;
}

export interface AuditItemResult {
  id: string;
  title: string;
  category: AuditCategory;
  score: number;
  displayValue?: string;
  description: string;
  nodes?: AuditNodeDetail[];
  totalNodes?: number;
}

export interface MetricResult {
  title: string;
  numericValue: number | null;
  displayValue: string;
  score: number | null;
}

export interface CategoryScoreSummary {
  title: string;
  score: number;
  passedAudits: number;
  failedAudits: number;
}

export interface PageAuditReport {
  url: string;
  fetchTime: string;
  mode: AuditMode;
  device: AuditDevice;
  throttling: boolean;
  engine: string;
  scores: Partial<Record<AuditCategory, CategoryScoreSummary>>;
  metrics: Record<string, MetricResult>;
  opportunities: Array<{ id: string; title: string; detail: string }>;
  failedAudits: AuditItemResult[];
  cdpMetrics?: CdpPerformanceMetrics;
  savedReportPath?: string;
}

export interface RunPageAuditOptions {
  url?: string;
  mode?: AuditMode;
  categories?: AuditCategory[];
  device?: AuditDevice;
  throttling?: boolean;
  savePath?: string;
  waitAfterLoadMs?: number;
  securityPolicy?: SecurityPolicy;
}

const MAX_NODES_PER_AUDIT = 10;

const OBSERVER_INIT_SCRIPT = `(() => {
  if (window.__pwMultiMetrics) return;
  const state = {
    fcpMs: null,
    lcpMs: null,
    cls: 0,
    tbtMs: 0,
    longTasks: [],
    layoutShifts: []
  };
  window.__pwMultiMetrics = state;

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === 'first-contentful-paint' && state.fcpMs === null) {
          state.fcpMs = entry.startTime;
        }
      }
    }).observe({ type: 'paint', buffered: true });
  } catch {}

  try {
    new PerformanceObserver((list) => {
      const entries = list.getEntries();
      const last = entries[entries.length - 1];
      if (last) state.lcpMs = last.startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (!entry.hadRecentInput) {
          state.cls += entry.value;
          state.layoutShifts.push({ value: entry.value, startTime: entry.startTime });
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration > 50) {
          const blocking = entry.duration - 50;
          state.tbtMs += blocking;
          state.longTasks.push({ duration: entry.duration, startTime: entry.startTime });
        }
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
})();`;

export function validateAuditUrl(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Only http:// and https:// URLs are supported for audits (received "${url.protocol}").`);
  }
  if (url.username || url.password) {
    throw new Error("URLs with embedded credentials are not allowed for audits.");
  }
  return url;
}

/**
 * Log-normal scoring curve (0 to 1) parameterized by p10 (score 0.9) and median (score 0.5).
 */
export function scoreLogNormal(value: number, p10: number, median: number): number {
  if (value <= 0) return 1;
  const mu = Math.log(median);
  const sigma = Math.abs(Math.log(p10) - mu) / (Math.SQRT2 * 0.9061938024368232);
  if (sigma === 0) return value <= median ? 1 : 0;
  const z = (Math.log(value) - mu) / (sigma * Math.SQRT2);
  const score = 0.5 * (1 - erf(z));
  return Math.max(0, Math.min(1, Math.round(score * 100) / 100));
}

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * absX);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) *
      Math.exp(-absX * absX);
  return sign * y;
}

export async function runPageAudit(
  session: BrowserSession,
  options: RunPageAuditOptions = {},
): Promise<PageAuditReport> {
  const page = await session.ensureActivePage();
  const mode: AuditMode = options.mode ?? "navigation";
  const device: AuditDevice = options.device ?? "mobile";
  const throttling = options.throttling ?? true;
  const categories: AuditCategory[] =
    options.categories && options.categories.length > 0
      ? options.categories
      : ["performance", "accessibility", "best-practices", "seo"];

  if (options.url) {
    validateAuditUrl(options.url);
    if (options.securityPolicy) {
      await validateNavigationUrl(options.url, options.securityPolicy);
    }
  }

  const targetUrl = options.url ?? page.url();
  if (mode === "navigation" && (!targetUrl || targetUrl === "about:blank")) {
    throw new Error("No target URL to audit. Pass `url` or navigate to a page before running a navigation audit.");
  }

  const profile = DEVICE_PROFILES[device];
  const previousViewport = page.viewportSize();
  const previousEmulation = session.getEmulationState();
  let cdp: CDPSession | null = null;
  let injectedScriptId: string | undefined;

  if (session.browserEngine === "chromium") {
    cdp = await session.getCdpSession(page);
  }

  try {
    await page.setViewportSize({ width: profile.width, height: profile.height });
    if (cdp) {
      await cdp.send("Emulation.setDeviceMetricsOverride", {
        width: profile.width,
        height: profile.height,
        deviceScaleFactor: profile.deviceScaleFactor,
        mobile: profile.isMobile,
      });
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: profile.hasTouch });
      await cdp.send("Emulation.setUserAgentOverride", { userAgent: profile.userAgent });

      if (throttling && mode === "navigation") {
        await cdp.send("Network.enable");
        await cdp.send("Network.emulateNetworkConditions", NETWORK_PRESETS["Slow 4G"]);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
      }
    }

    if (mode === "navigation") {
      if (cdp) {
        const added = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
          source: OBSERVER_INIT_SCRIPT,
        });
        injectedScriptId = added.identifier;
      }

      await page.goto(targetUrl, { waitUntil: "load" });
      await page.waitForTimeout(options.waitAfterLoadMs ?? 400);
    } else {
      await page.evaluate(OBSERVER_INIT_SCRIPT);
      await page.waitForTimeout(100);
    }

    const domData = await page.evaluate((maxNodes) => {
      const cssEscape = (val: string) =>
        typeof CSS !== "undefined" && typeof CSS.escape === "function"
          ? CSS.escape(val)
          : val.replace(/[^a-zA-Z0-9_-]/g, "\\$&");

      const getSelector = (el: Element): string => {
        if (el.id) return `#${cssEscape(el.id)}`;
        const parts: string[] = [];
        let cur: Element | null = el;
        while (cur && cur.nodeType === 1 && parts.length < 4) {
          let sel = cur.tagName.toLowerCase();
          if (cur.classList.length > 0) {
            sel += "." + [...cur.classList].slice(0, 2).map(cssEscape).join(".");
          }
          parts.unshift(sel);
          cur = cur.parentElement;
        }
        return parts.join(" > ");
      };

      const toNode = (el: Element, label?: string) => ({
        selector: getSelector(el),
        snippet: el.outerHTML.slice(0, 140),
        label,
      });

      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      const paints = performance.getEntriesByType("paint");
      const fcpPaint = paints.find((p) => p.name === "first-contentful-paint");
      const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const obs = (window as unknown as {
        __pwMultiMetrics?: {
          fcpMs: number | null;
          lcpMs: number | null;
          cls: number;
          tbtMs: number;
        };
      }).__pwMultiMetrics;

      const ttfbMs = nav ? Math.max(0, nav.responseStart - nav.requestStart) : null;
      const domContentLoadedMs = nav ? Math.max(0, nav.domContentLoadedEventEnd) : null;
      const loadMs = nav ? Math.max(0, nav.loadEventEnd) : null;
      const fcpMs = obs?.fcpMs ?? (fcpPaint ? fcpPaint.startTime : null);
      const lcpMs = obs?.lcpMs ?? null;
      const cls = obs?.cls ?? 0;
      const tbtMs = obs?.tbtMs ?? null;

      const totalTransferBytes = resources.reduce((sum, r) => sum + (r.transferSize || 0), 0);
      const renderBlockingScripts = [...document.querySelectorAll("head script[src]:not([async]):not([defer]):not([type='module'])")];
      const largeResources = resources
        .filter((r) => (r.transferSize || 0) > 150 * 1024)
        .map((r) => ({ name: r.name, transferBytes: r.transferSize, initiatorType: r.initiatorType }));
      const domNodesCount = document.querySelectorAll("*").length;

      const allImages = [...document.querySelectorAll("img")];
      const imgsNoAlt = allImages.filter((img) => !img.hasAttribute("alt"));
      const imgsNoDimensions = allImages.filter(
        (img) => !img.hasAttribute("width") || !img.hasAttribute("height"),
      );

      const titleText = document.title.trim();
      const htmlLang = document.documentElement.getAttribute("lang")?.trim() ?? "";
      const viewportMeta = document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "";
      const viewportDisablesZoom = /user-scalable\s*=\s*no|maximum-scale\s*=\s*1(\.0+)?\b/i.test(viewportMeta);

      const hasAriaLabelledBy = (el: Element): boolean => {
        const ids = (el.getAttribute("aria-labelledby") ?? "").trim().split(/\s+/).filter(Boolean);
        return ids.some((id) => Boolean(document.getElementById(id)?.textContent?.trim()));
      };

      const buttonsWithoutName = [...document.querySelectorAll("button, [role='button']")].filter((el) => {
        const text = (el.textContent ?? "").trim();
        const aria = el.getAttribute("aria-label")?.trim() ?? "";
        const title = el.getAttribute("title")?.trim() ?? "";
        const imgAlt = el.querySelector("img[alt]")?.getAttribute("alt")?.trim() ?? "";
        return !text && !aria && !title && !imgAlt && !hasAriaLabelledBy(el);
      });

      const linksWithoutName = [...document.querySelectorAll("a[href]")].filter((el) => {
        const text = (el.textContent ?? "").trim();
        const aria = el.getAttribute("aria-label")?.trim() ?? "";
        const title = el.getAttribute("title")?.trim() ?? "";
        const imgAlt = el.querySelector("img[alt]")?.getAttribute("alt")?.trim() ?? "";
        return !text && !aria && !title && !imgAlt && !hasAriaLabelledBy(el);
      });

      const labeledForIds = new Set(
        [...document.querySelectorAll("label[for]")]
          .map((lbl) => lbl.getAttribute("for") ?? "")
          .filter(Boolean),
      );
      const inputsWithoutLabel = [...document.querySelectorAll("input, select, textarea")].filter((el) => {
        const type = (el.getAttribute("type") ?? "").toLowerCase();
        if (["hidden", "submit", "button", "reset", "image"].includes(type)) return false;
        const id = el.getAttribute("id");
        const hasForLabel = id ? labeledForIds.has(id) : false;
        const wrappedInLabel = Boolean(el.closest("label"));
        const aria = el.getAttribute("aria-label")?.trim() || el.getAttribute("aria-labelledby")?.trim() || el.getAttribute("title")?.trim();
        return !hasForLabel && !wrappedInLabel && !aria;
      });

      const idCounts = new Map<string, Element[]>();
      for (const el of document.querySelectorAll("[id]")) {
        const id = el.getAttribute("id") ?? "";
        if (!id) continue;
        const list = idCounts.get(id) ?? [];
        list.push(el);
        idCounts.set(id, list);
      }
      const duplicateIdElements: Element[] = [];
      for (const list of idCounts.values()) {
        if (list.length > 1) duplicateIdElements.push(...list.slice(1));
      }

      const headings = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")];
      const skippedHeadings: Element[] = [];
      let prevLevel = 0;
      for (const h of headings) {
        const level = Number(h.tagName.slice(1));
        if (prevLevel > 0 && level > prevLevel + 1) {
          skippedHeadings.push(h);
        }
        prevLevel = level;
      }

      const hasDoctype = document.doctype !== null;
      const unsafeBlankLinks = [...document.querySelectorAll('a[target="_blank"]')].filter((a) => {
        const rel = (a.getAttribute("rel") ?? "").toLowerCase();
        return !rel.includes("noopener") && !rel.includes("noreferrer");
      });
      const hasMetaRefresh = Boolean(document.querySelector('meta[http-equiv="refresh" i]'));
      const hasHorizontalOverflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      const metaDescription = document.querySelector('meta[name="description"]')?.getAttribute("content")?.trim() ?? "";
      const robotsMeta = document.querySelector('meta[name="robots"]')?.getAttribute("content")?.toLowerCase() ?? "";
      const h1Count = document.querySelectorAll("h1").length;
      const uncrawlableLinks = [...document.querySelectorAll("a")].filter((a) => {
        const href = a.getAttribute("href")?.trim() ?? "";
        return !href || href.toLowerCase().startsWith("javascript:");
      });

      return {
        url: window.location.href,
        protocol: window.location.protocol,
        hostname: window.location.hostname,
        perf: {
          ttfbMs,
          fcpMs,
          lcpMs,
          cls,
          tbtMs,
          domContentLoadedMs,
          loadMs,
          resourceCount: resources.length,
          totalTransferBytes,
          domNodesCount,
          renderBlockingScriptsCount: renderBlockingScripts.length,
          renderBlockingScripts: renderBlockingScripts.slice(0, maxNodes).map((el) => toNode(el)),
          largeResources: largeResources.slice(0, maxNodes),
          imgsNoDimensionsCount: imgsNoDimensions.length,
          imgsNoDimensions: imgsNoDimensions.slice(0, maxNodes).map((el) => toNode(el)),
        },
        a11y: {
          titleText,
          htmlLang,
          viewportMeta,
          viewportDisablesZoom,
          imgsNoAltCount: imgsNoAlt.length,
          imgsNoAlt: imgsNoAlt.slice(0, maxNodes).map((el) => toNode(el)),
          buttonsWithoutNameCount: buttonsWithoutName.length,
          buttonsWithoutName: buttonsWithoutName.slice(0, maxNodes).map((el) => toNode(el)),
          linksWithoutNameCount: linksWithoutName.length,
          linksWithoutName: linksWithoutName.slice(0, maxNodes).map((el) => toNode(el)),
          inputsWithoutLabelCount: inputsWithoutLabel.length,
          inputsWithoutLabel: inputsWithoutLabel.slice(0, maxNodes).map((el) => toNode(el)),
          duplicateIdCount: duplicateIdElements.length,
          duplicateIdElements: duplicateIdElements.slice(0, maxNodes).map((el) => toNode(el)),
          skippedHeadingCount: skippedHeadings.length,
          skippedHeadings: skippedHeadings.slice(0, maxNodes).map((el) => toNode(el)),
        },
        bestPractices: {
          hasDoctype,
          unsafeBlankLinksCount: unsafeBlankLinks.length,
          unsafeBlankLinks: unsafeBlankLinks.slice(0, maxNodes).map((el) => toNode(el)),
          hasMetaRefresh,
          hasHorizontalOverflow,
        },
        seo: {
          titleText,
          metaDescription,
          viewportMeta,
          robotsMeta,
          h1Count,
          uncrawlableLinksCount: uncrawlableLinks.length,
          uncrawlableLinks: uncrawlableLinks.slice(0, maxNodes).map((el) => toNode(el)),
        },
      };
    }, MAX_NODES_PER_AUDIT);

    const cdpMetrics = cdp ? await collectCdpPerformanceMetrics(session, page).catch(() => undefined) : undefined;

    const fcpThresholds = device === "mobile" ? { p10: 1800, median: 3000 } : { p10: 934, median: 1600 };
    const lcpThresholds = device === "mobile" ? { p10: 2500, median: 4000 } : { p10: 1200, median: 2400 };
    const tbtThresholds = device === "mobile" ? { p10: 200, median: 600 } : { p10: 150, median: 350 };

    const effectiveTbtMs = mode === "navigation" ? (domData.perf.tbtMs ?? 0) : null;
    const fcpScore = domData.perf.fcpMs !== null ? scoreLogNormal(domData.perf.fcpMs, fcpThresholds.p10, fcpThresholds.median) : null;
    const lcpScore = domData.perf.lcpMs !== null ? scoreLogNormal(domData.perf.lcpMs, lcpThresholds.p10, lcpThresholds.median) : null;
    const tbtScore = effectiveTbtMs !== null ? scoreLogNormal(effectiveTbtMs, tbtThresholds.p10, tbtThresholds.median) : null;
    const clsScore = scoreLogNormal(domData.perf.cls, 0.1, 0.25);
    const ttfbScore = domData.perf.ttfbMs !== null ? scoreLogNormal(domData.perf.ttfbMs, 800, 1800) : null;

    const metrics: Record<string, MetricResult> = {
      "first-contentful-paint": {
        title: "First Contentful Paint",
        numericValue: roundVal(domData.perf.fcpMs, 1),
        displayValue: domData.perf.fcpMs !== null ? `${Math.round(domData.perf.fcpMs)} ms` : "n/a",
        score: fcpScore,
      },
      "largest-contentful-paint": {
        title: "Largest Contentful Paint",
        numericValue: roundVal(domData.perf.lcpMs, 1),
        displayValue: domData.perf.lcpMs !== null ? `${Math.round(domData.perf.lcpMs)} ms` : "n/a",
        score: lcpScore,
      },
      "total-blocking-time": {
        title: "Total Blocking Time",
        numericValue: roundVal(effectiveTbtMs, 1),
        displayValue: effectiveTbtMs !== null ? `${Math.round(effectiveTbtMs)} ms` : "n/a (requires navigation mode)",
        score: tbtScore,
      },
      "cumulative-layout-shift": {
        title: "Cumulative Layout Shift",
        numericValue: roundVal(domData.perf.cls, 4),
        displayValue: `${roundVal(domData.perf.cls, 4)}`,
        score: clsScore,
      },
      "time-to-first-byte": {
        title: "Time to First Byte",
        numericValue: roundVal(domData.perf.ttfbMs, 1),
        displayValue: domData.perf.ttfbMs !== null ? `${Math.round(domData.perf.ttfbMs)} ms` : "n/a",
        score: ttfbScore,
      },
      "dom-content-loaded": {
        title: "DOMContentLoaded",
        numericValue: roundVal(domData.perf.domContentLoadedMs, 1),
        displayValue: domData.perf.domContentLoadedMs !== null ? `${Math.round(domData.perf.domContentLoadedMs)} ms` : "n/a",
        score: null,
      },
      "load-event": {
        title: "Page Load",
        numericValue: roundVal(domData.perf.loadMs, 1),
        displayValue: domData.perf.loadMs !== null ? `${Math.round(domData.perf.loadMs)} ms` : "n/a",
        score: null,
      },
      "total-byte-weight": {
        title: "Total Network Transfer",
        numericValue: domData.perf.totalTransferBytes,
        displayValue: `${(domData.perf.totalTransferBytes / 1024).toFixed(1)} KiB (${domData.perf.resourceCount} requests)`,
        score: null,
      },
    };

    const weightedParts: Array<{ score: number; weight: number }> = [
      { score: clsScore, weight: 0.25 },
    ];
    if (tbtScore !== null) weightedParts.push({ score: tbtScore, weight: 0.3 });
    if (lcpScore !== null) weightedParts.push({ score: lcpScore, weight: 0.25 });
    if (fcpScore !== null) weightedParts.push({ score: fcpScore, weight: 0.1 });
    if (ttfbScore !== null) weightedParts.push({ score: ttfbScore, weight: 0.1 });
    const totalWeight = weightedParts.reduce((s, p) => s + p.weight, 0);
    const perfScore = Math.round((weightedParts.reduce((s, p) => s + p.score * p.weight, 0) / totalWeight) * 100) / 100;

    const opportunities: Array<{ id: string; title: string; detail: string }> = [];
    if (domData.perf.renderBlockingScriptsCount > 0) {
      opportunities.push({
        id: "render-blocking-resources",
        title: "Eliminate render-blocking scripts in <head>",
        detail: `${domData.perf.renderBlockingScriptsCount} synchronous <script src> tag(s) block initial render; add defer or async.`,
      });
    }
    if (domData.perf.largeResources.length > 0) {
      opportunities.push({
        id: "large-network-payloads",
        title: "Reduce large network payloads (> 150 KiB)",
        detail: domData.perf.largeResources
          .map((r) => `${r.name} (${(r.transferBytes / 1024).toFixed(1)} KiB)`)
          .join(", "),
      });
    }
    if (domData.perf.imgsNoDimensionsCount > 0) {
      opportunities.push({
        id: "unsized-images",
        title: "Image elements do not have explicit width and height",
        detail: `${domData.perf.imgsNoDimensionsCount} image(s) lack width/height attributes, increasing CLS risk.`,
      });
    }
    if (domData.perf.domNodesCount > 1500) {
      opportunities.push({
        id: "dom-size",
        title: "Avoid an excessive DOM size",
        detail: `Document has ${domData.perf.domNodesCount} DOM nodes (recommended <= 1500).`,
      });
    }

    const auditsByCategory: Record<AuditCategory, AuditItemResult[]> = {
      performance: [
        {
          id: "render-blocking-scripts",
          title: "Eliminate render-blocking scripts",
          category: "performance",
          score: domData.perf.renderBlockingScriptsCount === 0 ? 1 : 0,
          displayValue: `${domData.perf.renderBlockingScriptsCount} script(s)`,
          description: "Synchronous scripts in <head> delay first paint.",
          nodes: domData.perf.renderBlockingScripts,
          totalNodes: domData.perf.renderBlockingScriptsCount,
        },
        {
          id: "unsized-images",
          title: "Image elements have explicit width and height",
          category: "performance",
          score: domData.perf.imgsNoDimensionsCount === 0 ? 1 : 0,
          displayValue: `${domData.perf.imgsNoDimensionsCount} unsized image(s)`,
          description: "Set explicit width and height on image elements to reduce layout shifts (CLS).",
          nodes: domData.perf.imgsNoDimensions,
          totalNodes: domData.perf.imgsNoDimensionsCount,
        },
        {
          id: "dom-size",
          title: "Avoid an excessive DOM size",
          category: "performance",
          score: domData.perf.domNodesCount <= 1500 ? 1 : 0,
          displayValue: `${domData.perf.domNodesCount} elements`,
          description: "Large DOM trees increase memory usage and style/layout calculation cost.",
        },
      ],
      accessibility: [
        {
          id: "document-title",
          title: "Document has a <title> element",
          category: "accessibility",
          score: domData.a11y.titleText.length > 0 ? 1 : 0,
          description: "Screen readers rely on page titles to announce context.",
        },
        {
          id: "html-has-lang",
          title: "<html> element has a [lang] attribute",
          category: "accessibility",
          score: domData.a11y.htmlLang.length > 0 ? 1 : 0,
          description: "Specifying lang allows screen readers to select the right pronunciation.",
        },
        {
          id: "meta-viewport",
          title: "[user-scalable='no'] is not used in <meta name='viewport'>",
          category: "accessibility",
          score: !domData.a11y.viewportDisablesZoom ? 1 : 0,
          description: "Disabling pinch-to-zoom prevents users with low vision from enlarging content.",
        },
        {
          id: "image-alt",
          title: "Image elements have [alt] attributes",
          category: "accessibility",
          score: domData.a11y.imgsNoAltCount === 0 ? 1 : 0,
          displayValue: `${domData.a11y.imgsNoAltCount} missing alt`,
          description: "Informative elements should aim for short, descriptive alternate text.",
          nodes: domData.a11y.imgsNoAlt,
          totalNodes: domData.a11y.imgsNoAltCount,
        },
        {
          id: "button-name",
          title: "Buttons have an accessible name",
          category: "accessibility",
          score: domData.a11y.buttonsWithoutNameCount === 0 ? 1 : 0,
          displayValue: `${domData.a11y.buttonsWithoutNameCount} unnamed button(s)`,
          description: "Buttons without text or aria-label are unannounced to screen readers.",
          nodes: domData.a11y.buttonsWithoutName,
          totalNodes: domData.a11y.buttonsWithoutNameCount,
        },
        {
          id: "link-name",
          title: "Links have a discernible name",
          category: "accessibility",
          score: domData.a11y.linksWithoutNameCount === 0 ? 1 : 0,
          displayValue: `${domData.a11y.linksWithoutNameCount} unnamed link(s)`,
          description: "Link text helps users understand navigation destinations.",
          nodes: domData.a11y.linksWithoutName,
          totalNodes: domData.a11y.linksWithoutNameCount,
        },
        {
          id: "label",
          title: "Form elements have associated labels",
          category: "accessibility",
          score: domData.a11y.inputsWithoutLabelCount === 0 ? 1 : 0,
          displayValue: `${domData.a11y.inputsWithoutLabelCount} unlabeled control(s)`,
          description: "Labels ensure form controls are announced properly by assistive tech.",
          nodes: domData.a11y.inputsWithoutLabel,
          totalNodes: domData.a11y.inputsWithoutLabelCount,
        },
        {
          id: "duplicate-id-aria",
          title: "[id] attributes are unique",
          category: "accessibility",
          score: domData.a11y.duplicateIdCount === 0 ? 1 : 0,
          displayValue: `${domData.a11y.duplicateIdCount} duplicate(s)`,
          description: "Duplicate IDs break ARIA references and form label associations.",
          nodes: domData.a11y.duplicateIdElements,
          totalNodes: domData.a11y.duplicateIdCount,
        },
        {
          id: "heading-order",
          title: "Heading elements appear in a sequentially-descending order",
          category: "accessibility",
          score: domData.a11y.skippedHeadingCount === 0 ? 1 : 0,
          displayValue: `${domData.a11y.skippedHeadingCount} skipped level(s)`,
          description: "Properly ordered headings convey logical document structure.",
          nodes: domData.a11y.skippedHeadings,
          totalNodes: domData.a11y.skippedHeadingCount,
        },
      ],
      "best-practices": [
        {
          id: "doctype",
          title: "Page has the HTML doctype",
          category: "best-practices",
          score: domData.bestPractices.hasDoctype ? 1 : 0,
          description: "Specifying <!DOCTYPE html> prevents browsers from rendering in quirks mode.",
        },
        {
          id: "is-on-https",
          title: "Uses HTTPS",
          category: "best-practices",
          score:
            domData.protocol === "https:" ||
            domData.hostname === "localhost" ||
            domData.hostname === "127.0.0.1"
              ? 1
              : 0,
          description: "HTTPS protects user traffic from tampering and eavesdropping.",
        },
        {
          id: "errors-in-console",
          title: "No browser errors logged to the console",
          category: "best-practices",
          score: session.getConsoleMessages("error", false).length === 0 ? 1 : 0,
          displayValue: `${session.getConsoleMessages("error", false).length} console error(s)`,
          description: "Console errors indicate runtime exceptions or failed resources.",
        },
        {
          id: "external-anchors-use-rel-noopener",
          title: "Links to cross-origin destinations use rel='noopener'",
          category: "best-practices",
          score: domData.bestPractices.unsafeBlankLinksCount === 0 ? 1 : 0,
          displayValue: `${domData.bestPractices.unsafeBlankLinksCount} link(s)`,
          description: "Add rel='noopener noreferrer' to target='_blank' anchors.",
          nodes: domData.bestPractices.unsafeBlankLinks,
          totalNodes: domData.bestPractices.unsafeBlankLinksCount,
        },
        {
          id: "viewport-width-overflow",
          title: "Content is sized correctly for the viewport",
          category: "best-practices",
          score: !domData.bestPractices.hasHorizontalOverflow ? 1 : 0,
          description: "Horizontal overflow indicates layout sizing issues at the emulated viewport.",
        },
        {
          id: "meta-refresh",
          title: "Avoids <meta http-equiv='refresh'>",
          category: "best-practices",
          score: !domData.bestPractices.hasMetaRefresh ? 1 : 0,
          description: "Meta refresh redirects degrade usability and accessibility.",
        },
      ],
      seo: [
        {
          id: "document-title",
          title: "Document has a <title> element",
          category: "seo",
          score: domData.seo.titleText.length > 0 ? 1 : 0,
          description: "Search engines display the title in search results.",
        },
        {
          id: "meta-description",
          title: "Document has a meta description",
          category: "seo",
          score: domData.seo.metaDescription.length > 0 ? 1 : 0,
          description: "Meta descriptions summarize page content for search snippets.",
        },
        {
          id: "viewport",
          title: "Has a <meta name='viewport'> tag",
          category: "seo",
          score: domData.seo.viewportMeta.length > 0 ? 1 : 0,
          description: "Viewport metadata signals mobile-friendly rendering to search engines.",
        },
        {
          id: "is-crawlable",
          title: "Page isn't blocked from indexing",
          category: "seo",
          score: !domData.seo.robotsMeta.includes("noindex") ? 1 : 0,
          description: "Check meta[name='robots'] if you intend search engines to index this page.",
        },
        {
          id: "crawlable-anchors",
          title: "Links are crawlable",
          category: "seo",
          score: domData.seo.uncrawlableLinksCount === 0 ? 1 : 0,
          displayValue: `${domData.seo.uncrawlableLinksCount} uncrawlable link(s)`,
          description: "Use standard <a href='...'> URLs instead of empty or javascript: links.",
          nodes: domData.seo.uncrawlableLinks,
          totalNodes: domData.seo.uncrawlableLinksCount,
        },
        {
          id: "h1-present",
          title: "Document has an <h1> heading",
          category: "seo",
          score: domData.seo.h1Count > 0 ? 1 : 0,
          description: "An <h1> heading clarifies the primary topic of the page.",
        },
      ],
    };

    const categoryTitles: Record<AuditCategory, string> = {
      performance: "Performance",
      accessibility: "Accessibility",
      "best-practices": "Best Practices",
      seo: "SEO",
    };

    const scores: Partial<Record<AuditCategory, CategoryScoreSummary>> = {};
    const failedAudits: AuditItemResult[] = [];

    for (const cat of categories) {
      const items = auditsByCategory[cat];
      const passedCount = items.filter((a) => a.score >= 1).length;
      const failed = items.filter((a) => a.score < 1);
      failedAudits.push(...failed);

      const score =
        cat === "performance"
          ? perfScore
          : Math.round((passedCount / Math.max(1, items.length)) * 100) / 100;

      scores[cat] = {
        title: categoryTitles[cat],
        score,
        passedAudits: passedCount,
        failedAudits: failed.length,
      };
    }

    const report: PageAuditReport = {
      url: domData.url,
      fetchTime: new Date().toISOString(),
      mode,
      device,
      throttling: throttling && mode === "navigation",
      engine: session.browserEngine,
      scores,
      metrics,
      opportunities,
      failedAudits,
      cdpMetrics,
    };

    if (options.savePath) {
      const json = JSON.stringify(report, null, 2);
      if (options.securityPolicy) {
        report.savedReportPath = await writeFileSafe(options.savePath, json, options.securityPolicy);
      } else {
        const resolved = path.resolve(options.savePath);
        await fs.mkdir(path.dirname(resolved), { recursive: true });
        await fs.writeFile(resolved, json, "utf8");
        report.savedReportPath = resolved;
      }
    }

    return report;
  } finally {
    if (cdp) {
      if (injectedScriptId) {
        await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: injectedScriptId }).catch(() => undefined);
      }
      if (throttling && mode === "navigation") {
        await cdp
          .send("Network.emulateNetworkConditions", {
            offline: false,
            latency: 0,
            downloadThroughput: -1,
            uploadThroughput: -1,
          })
          .catch(() => undefined);
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 }).catch(() => undefined);
      }
      await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => undefined);
      await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => undefined);
      await cdp.send("Emulation.setUserAgentOverride", { userAgent: "" }).catch(() => undefined);
    }
    if (previousViewport) {
      await page.setViewportSize(previousViewport).catch(() => undefined);
    }
    if (Object.keys(previousEmulation).length > 0) {
      await applyEmulation(session, page, previousEmulation).catch(() => undefined);
    }
  }
}

function roundVal(value: number | null, decimals: number): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}
