import type { Browser, BrowserContext, ConsoleMessage, Dialog, Page, Request } from "playwright";
import type { SecurityPolicy } from "./security.js";

export type BrowserEngine = "chromium" | "firefox" | "webkit";

export interface ServerConfig {
  defaultBrowser: BrowserEngine;
  defaultChannel?: string;
  headless: boolean;
  defaultViewport: { width: number; height: number } | null;
  transport: "stdio" | "http";
  host: string;
  port: number;
  snapshotMaxChars?: number;
  autoSnapshotOnAction: boolean;
  maxSessions?: number;
  maxTabsPerSession?: number;
  allowRunCode?: boolean;
  authToken?: string;
  allowUnauthenticatedHttp?: boolean;
  allowedOrigins?: string[];
  security?: SecurityPolicy;
}

export interface CreateSessionOptions {
  sessionId?: string;
  label?: string;
  browser?: BrowserEngine;
  channel?: string;
  headless?: boolean;
  userDataDir?: string;
  viewport?: { width: number; height: number } | null;
  userAgent?: string;
  proxy?: {
    server: string;
    username?: string;
    password?: string;
  };
  locale?: string;
  timezoneId?: string;
  ignoreHTTPSErrors?: boolean;
  storageState?: string;
  initialUrl?: string;
  setActive?: boolean;
}

export interface ConsoleEntry {
  timestamp: string;
  type: string;
  text: string;
  location?: string;
}

export interface NetworkEntry {
  id: number;
  timestamp: string;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  statusText?: string;
  failedReason?: string;
  durationMs?: number;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
  sizes?: {
    requestBodySize: number;
    requestHeadersSize: number;
    responseBodySize: number;
    responseHeadersSize: number;
  };
}

export interface PendingDialogInfo {
  dialog: Dialog;
  page: Page;
  type: string;
  message: string;
  defaultValue: string;
}

export interface SnapshotResult {
  snapshot: string;
  refMap: Map<string, SnapshotRefTarget>;
  url: string;
  title: string;
}

export interface SnapshotRefTarget {
  ref: string;
  role: string;
  name: string;
  nth: number;
  /** Native Playwright aria-ref string if produced by _snapshotForAI */
  nativeAriaRef?: string;
}

export interface TabInfo {
  index: number;
  url: string;
  title: string;
  isActive: boolean;
}

export interface SessionSummary {
  sessionId: string;
  label?: string;
  browser: BrowserEngine;
  channel?: string;
  headless: boolean;
  isPersistent: boolean;
  userDataDir?: string;
  isActive: boolean;
  tabCount: number;
  activeTabIndex: number;
  currentUrl: string;
  currentTitle: string;
  createdAt: string;
}

export interface InternalSessionHandle {
  sessionId: string;
  browser: Browser | null;
  context: BrowserContext;
  pages: Page[];
  activePageIndex: number;
  consoleMessages: ConsoleEntry[];
  networkRequests: NetworkEntry[];
  pendingDialog: PendingDialogInfo | null;
  lastSnapshot: SnapshotResult | null;
}

export type ConsoleLevelFilter = "error" | "warning" | "info" | "debug";

export function consoleMatchesLevel(msgType: string, minLevel: ConsoleLevelFilter): boolean {
  const rank: Record<string, number> = {
    error: 4,
    assert: 4,
    warning: 3,
    warn: 3,
    info: 2,
    log: 2,
    debug: 1,
    trace: 1,
  };
  const minRank: Record<ConsoleLevelFilter, number> = {
    error: 4,
    warning: 3,
    info: 2,
    debug: 1,
  };
  return (rank[msgType] ?? 2) >= minRank[minLevel];
}
