import type { CDPSession, ElementHandle, Locator, Page } from "playwright";
import type { BrowserSession } from "../browserSession.js";

export type NetworkConditionPreset = "none" | "Offline" | "Slow 3G" | "Fast 3G" | "Slow 4G" | "Fast 4G";

export interface NetworkConditionConfig {
  offline: boolean;
  latency: number;
  downloadThroughput: number;
  uploadThroughput: number;
}

/**
 * Standard mobile/broadband network throttling presets (bytes/sec).
 * Throughput values are in bytes/sec.
 */
export const NETWORK_PRESETS: Record<Exclude<NetworkConditionPreset, "none">, NetworkConditionConfig> = {
  Offline: {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  },
  "Slow 3G": {
    offline: false,
    latency: 2000,
    downloadThroughput: (500 * 1024) / 8,
    uploadThroughput: (500 * 1024) / 8,
  },
  "Fast 3G": {
    offline: false,
    latency: 562.5,
    downloadThroughput: (1.6 * 1024 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
  },
  "Slow 4G": {
    offline: false,
    latency: 150,
    downloadThroughput: (1638.4 * 1024) / 8,
    uploadThroughput: (750 * 1024) / 8,
  },
  "Fast 4G": {
    offline: false,
    latency: 20,
    downloadThroughput: (10 * 1024 * 1024) / 8,
    uploadThroughput: (10 * 1024 * 1024) / 8,
  },
};

export interface DeviceProfile {
  formFactor: "mobile" | "desktop";
  width: number;
  height: number;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
  userAgent: string;
}

export const DEVICE_PROFILES: Record<"mobile" | "desktop", DeviceProfile> = {
  mobile: {
    formFactor: "mobile",
    width: 412,
    height: 823,
    deviceScaleFactor: 1.75,
    isMobile: true,
    hasTouch: true,
    userAgent:
      "Mozilla/5.0 (Linux; Android 11; moto g power (2022)) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36",
  },
  desktop: {
    formFactor: "desktop",
    width: 1350,
    height: 940,
    deviceScaleFactor: 1,
    isMobile: false,
    hasTouch: false,
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36",
  },
};

export interface EmulationOptions {
  networkConditions?: NetworkConditionPreset;
  cpuThrottlingRate?: number;
  viewport?: {
    width: number;
    height: number;
    deviceScaleFactor?: number;
    isMobile?: boolean;
    hasTouch?: boolean;
  } | null;
  userAgent?: string;
  geolocation?: {
    latitude: number;
    longitude: number;
    accuracy?: number;
  } | null;
  colorScheme?: "dark" | "light" | "no-preference";
  reducedMotion?: "reduce" | "no-preference";
  forcedColors?: "active" | "none";
  contrast?: "more" | "no-preference";
  extraHttpHeaders?: Record<string, string>;
}

export interface CdpPerformanceMetrics {
  metrics: Record<string, number>;
  heapUsage?: {
    usedSizeBytes: number;
    totalSizeBytes: number;
  };
}

export interface CssMatchedRule {
  selector: string;
  origin: string;
  source?: string;
  declarations: Array<{ name: string; value: string; important?: boolean }>;
}

export interface ElementCssStylesResult {
  engine: string;
  computed: Record<string, string>;
  inline: Array<{ name: string; value: string }>;
  matchedRules: CssMatchedRule[];
}

export function assertChromiumSession(session: BrowserSession, featureName: string): void {
  if (session.browserEngine !== "chromium") {
    throw new Error(
      `${featureName} requires a Chromium session (session "${session.sessionId}" is running "${session.browserEngine}").`,
    );
  }
}

export async function applyEmulation(
  session: BrowserSession,
  page: Page,
  options: EmulationOptions,
): Promise<string[]> {
  const applied: string[] = [];
  const isChromium = session.browserEngine === "chromium";

  let cdp: CDPSession | null = null;
  const ensureCdp = async (): Promise<CDPSession> => {
    assertChromiumSession(session, "CDP emulation");
    if (!cdp) {
      cdp = await session.getCdpSession(page);
    }
    return cdp;
  };

  if (options.networkConditions !== undefined) {
    const client = await ensureCdp();
    await client.send("Network.enable");
    if (options.networkConditions === "none") {
      await client.send("Network.emulateNetworkConditions", {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      });
      applied.push("network=unthrottled");
    } else {
      const preset = NETWORK_PRESETS[options.networkConditions];
      await client.send("Network.emulateNetworkConditions", preset);
      applied.push(`network=${options.networkConditions}`);
    }
  }

  if (options.cpuThrottlingRate !== undefined) {
    const client = await ensureCdp();
    await client.send("Emulation.setCPUThrottlingRate", {
      rate: options.cpuThrottlingRate,
    });
    applied.push(`cpu=${options.cpuThrottlingRate}x`);
  }

  if (options.userAgent !== undefined) {
    if (isChromium) {
      const client = await ensureCdp();
      await client.send("Emulation.setUserAgentOverride", {
        userAgent: options.userAgent,
      });
      applied.push(options.userAgent === "" ? "userAgent=reset" : `userAgent="${options.userAgent}"`);
    } else {
      throw new Error(`Runtime userAgent override via browser_emulate requires Chromium; pass userAgent to browser_session_create instead.`);
    }
  }

  if (options.viewport !== undefined) {
    if (options.viewport === null) {
      if (isChromium) {
        const client = await ensureCdp();
        await client.send("Emulation.clearDeviceMetricsOverride");
        await client.send("Emulation.setTouchEmulationEnabled", { enabled: false });
      }
      applied.push("viewport=reset");
    } else {
      const { width, height, deviceScaleFactor = 1, isMobile = false, hasTouch = false } = options.viewport;
      await page.setViewportSize({ width, height });
      if (isChromium) {
        const client = await ensureCdp();
        await client.send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          deviceScaleFactor,
          mobile: isMobile,
        });
        await client.send("Emulation.setTouchEmulationEnabled", { enabled: hasTouch });
      }
      applied.push(`viewport=${width}x${height}@${deviceScaleFactor}x${isMobile ? ",mobile" : ""}${hasTouch ? ",touch" : ""}`);
    }
  }

  if (options.geolocation !== undefined) {
    const context = session.getContext();
    if (options.geolocation === null) {
      await context.setGeolocation(null);
      applied.push("geolocation=cleared");
    } else {
      await context.grantPermissions(["geolocation"]).catch(() => undefined);
      await context.setGeolocation(options.geolocation);
      applied.push(`geolocation=${options.geolocation.latitude},${options.geolocation.longitude}`);
    }
  }

  if (
    options.colorScheme !== undefined ||
    options.reducedMotion !== undefined ||
    options.forcedColors !== undefined ||
    options.contrast !== undefined
  ) {
    await page.emulateMedia({
      colorScheme: options.colorScheme,
      reducedMotion: options.reducedMotion,
      forcedColors: options.forcedColors,
      contrast: options.contrast,
    });
    if (options.colorScheme) applied.push(`colorScheme=${options.colorScheme}`);
    if (options.reducedMotion) applied.push(`reducedMotion=${options.reducedMotion}`);
    if (options.forcedColors) applied.push(`forcedColors=${options.forcedColors}`);
    if (options.contrast) applied.push(`contrast=${options.contrast}`);
  }

  if (options.extraHttpHeaders !== undefined) {
    await session.getContext().setExtraHTTPHeaders(options.extraHttpHeaders);
    const count = Object.keys(options.extraHttpHeaders).length;
    applied.push(count === 0 ? "extraHttpHeaders=cleared" : `extraHttpHeaders=${count}`);
  }

  return applied;
}

export async function collectCdpPerformanceMetrics(session: BrowserSession, page: Page): Promise<CdpPerformanceMetrics> {
  assertChromiumSession(session, "CDP performance metrics");
  const cdp = await session.getCdpSession(page);
  await cdp.send("Performance.enable");
  const [{ metrics }, heap] = await Promise.all([
    cdp.send("Performance.getMetrics"),
    cdp.send("Runtime.getHeapUsage").catch(() => undefined),
  ]);

  const metricMap: Record<string, number> = {};
  for (const item of metrics) {
    metricMap[item.name] = item.value;
  }

  return {
    metrics: metricMap,
    heapUsage: heap
      ? {
          usedSizeBytes: heap.usedSize,
          totalSizeBytes: heap.totalSize,
        }
      : undefined,
  };
}

export async function inspectElementCssStyles(
  session: BrowserSession,
  page: Page,
  locator: Locator,
  options: {
    computedProperties?: string[];
    includeMatchedRules?: boolean;
    maxRules?: number;
  } = {},
): Promise<ElementCssStylesResult> {
  const handle = await locator.elementHandle({ timeout: 5000 });
  if (!handle) {
    throw new Error("Could not resolve element handle for CSS inspection.");
  }

  try {
    if (session.browserEngine !== "chromium") {
      return await inspectCssViaDomFallback(page, handle, session.browserEngine, options.computedProperties);
    }

    const cdp = await session.getCdpSession(page);
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    await cdp.send("DOM.getDocument", { depth: 0 });

    const remote = await handle.evaluateHandle((el) => el);
    let nodeId = 0;
    try {
      // Playwright ElementHandle wraps a remote object in page; resolve its DOM nodeId via Runtime.evaluate/DOM.requestNode
      // Note: CDP DOM.requestNode requires the CDP Runtime objectId, which we obtain by tagging temporarily or resolving via DOM.
      nodeId = await resolveCdpNodeId(cdp, handle);
    } finally {
      await remote.dispose().catch(() => undefined);
    }

    const [computedRes, inlineRes, matchedRes] = await Promise.all([
      cdp.send("CSS.getComputedStyleForNode", { nodeId }),
      cdp.send("CSS.getInlineStylesForNode", { nodeId }).catch(() => ({ inlineStyle: undefined })),
      options.includeMatchedRules !== false
        ? cdp.send("CSS.getMatchedStylesForNode", { nodeId }).catch(() => undefined)
        : Promise.resolve(undefined),
    ]);

    const allComputed = new Map<string, string>();
    for (const entry of computedRes.computedStyle) {
      allComputed.set(entry.name, entry.value);
    }

    const defaultProps = [
      "display",
      "position",
      "width",
      "height",
      "margin",
      "padding",
      "color",
      "background-color",
      "font-family",
      "font-size",
      "font-weight",
      "line-height",
      "z-index",
      "overflow",
      "opacity",
      "visibility",
    ];
    const requestedProps = new Set([...defaultProps, ...(options.computedProperties ?? [])]);
    const computed: Record<string, string> = {};
    for (const prop of requestedProps) {
      const val = allComputed.get(prop);
      if (val !== undefined) {
        computed[prop] = val;
      }
    }

    const inline: Array<{ name: string; value: string }> = [];
    for (const prop of inlineRes.inlineStyle?.cssProperties ?? []) {
      if (prop.name && prop.value) {
        inline.push({ name: prop.name, value: prop.value });
      }
    }

    const matchedRules: CssMatchedRule[] = [];
    const maxRules = options.maxRules ?? 25;
    const ruleMatches = matchedRes?.matchedCSSRules ?? [];
    for (let i = ruleMatches.length - 1; i >= 0 && matchedRules.length < maxRules; i--) {
      const match = ruleMatches[i];
      const rule = match.rule;
      if (!rule || rule.origin === "user-agent") {
        continue;
      }
      const declarations = (rule.style?.cssProperties ?? [])
        .filter((p) => p.name && p.value && !p.disabled)
        .map((p) => ({
          name: p.name,
          value: p.value,
          important: p.important || undefined,
        }));
      if (declarations.length === 0) {
        continue;
      }
      const startLine = rule.style?.range?.startLine;
      const source = rule.styleSheetId
        ? `${rule.origin}${startLine !== undefined ? `:${startLine + 1}` : ""}`
        : rule.origin;
      matchedRules.push({
        selector: rule.selectorList?.text ?? "(rule)",
        origin: rule.origin,
        source,
        declarations,
      });
    }

    return {
      engine: "chromium",
      computed,
      inline,
      matchedRules,
    };
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}

async function resolveCdpNodeId(cdp: CDPSession, handle: ElementHandle<SVGElement | HTMLElement>): Promise<number> {
  const marker = `__pw_multi_cdp_${Date.now()}_${Math.random().toString(36).slice(2)}`;
  await handle.evaluate((el, id) => {
    (window as unknown as Record<string, Element>)[id] = el;
  }, marker);

  try {
    const evalRes = await cdp.send("Runtime.evaluate", {
      expression: `window[${JSON.stringify(marker)}]`,
      returnByValue: false,
    });
    const objectId = evalRes.result.objectId;
    if (!objectId) {
      throw new Error("Failed to obtain CDP RemoteObject for target element.");
    }
    const { nodeId } = await cdp.send("DOM.requestNode", { objectId });
    if (!nodeId) {
      throw new Error("CDP DOM.requestNode returned invalid nodeId 0.");
    }
    return nodeId;
  } finally {
    await handle
      .evaluate((_el, id) => {
        delete (window as unknown as Record<string, unknown>)[id];
      }, marker)
      .catch(() => undefined);
  }
}

async function inspectCssViaDomFallback(
  _page: Page,
  handle: ElementHandle<SVGElement | HTMLElement>,
  engine: string,
  extraProps?: string[],
): Promise<ElementCssStylesResult> {
  return handle.evaluate((el, extra) => {
    const style = window.getComputedStyle(el);
    const props = [
      "display",
      "position",
      "width",
      "height",
      "margin",
      "padding",
      "color",
      "background-color",
      "font-family",
      "font-size",
      "font-weight",
      "line-height",
      "z-index",
      "overflow",
      "opacity",
      "visibility",
      ...(extra ?? []),
    ];
    const computed: Record<string, string> = {};
    for (const p of props) {
      computed[p] = style.getPropertyValue(p);
    }
    const inline: Array<{ name: string; value: string }> = [];
    for (let i = 0; i < el.style.length; i++) {
      const name = el.style[i];
      inline.push({ name, value: el.style.getPropertyValue(name) });
    }
    return {
      engine,
      computed,
      inline,
      matchedRules: [],
    };
  }, extraProps);
}
