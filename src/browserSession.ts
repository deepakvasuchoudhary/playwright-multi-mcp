import type { Browser, BrowserContext, CDPSession, ConsoleMessage, Dialog, Page, Request } from "playwright";
import type { EmulationOptions } from "./devtools/cdp.js";
import type { ChromeTraceEvent, TraceAnalysisResult } from "./devtools/traceAnalyzer.js";
import { captureSnapshot, resolveRefLocator } from "./snapshot.js";
import type {
  BrowserEngine,
  ConsoleEntry,
  ConsoleLevelFilter,
  CreateSessionOptions,
  NetworkEntry,
  PendingDialogInfo,
  SessionSummary,
  SnapshotResult,
  TabInfo,
} from "./types.js";
import { consoleMatchesLevel } from "./types.js";

const MAX_CONSOLE_ENTRIES = 500;
const MAX_NETWORK_ENTRIES = 500;

export class BrowserSession {
  public readonly sessionId: string;
  public readonly label?: string;
  public readonly browserEngine: BrowserEngine;
  public readonly channel?: string;
  public readonly headless: boolean;
  public readonly isPersistent: boolean;
  public readonly userDataDir?: string;
  public readonly createdAt: string;

  private readonly browser: Browser | null;
  private readonly context: BrowserContext;
  private readonly pages: Page[] = [];
  private activePageIndex = 0;
  private consoleMessages: ConsoleEntry[] = [];
  private networkRequests: NetworkEntry[] = [];
  private nextRequestId = 1;
  private readonly requestMap = new WeakMap<Request, NetworkEntry>();
  private readonly requestStartMap = new WeakMap<Request, number>();
  private readonly pendingSizePromises = new Map<number, Promise<void>>();
  private pendingDialog: PendingDialogInfo | null = null;
  private lastSnapshots = new WeakMap<Page, SnapshotResult>();
  private cdpSessions = new WeakMap<Page, CDPSession>();
  private emulationState: EmulationOptions = {};
  private readonly maxTabs: number;
  private activeTrace: {
    page: Page;
    cdp: CDPSession;
    url: string;
    events: ChromeTraceEvent[];
    droppedEvents: number;
    onData: (payload: { value: Array<Record<string, unknown>> }) => void;
    startedAt: number;
  } | null = null;
  private lastTraceAnalysis: TraceAnalysisResult | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly onCloseCallback?: (sessionId: string) => void;

  constructor(params: {
    sessionId: string;
    options: CreateSessionOptions;
    browserEngine: BrowserEngine;
    headless: boolean;
    browser: Browser | null;
    context: BrowserContext;
    maxTabs?: number;
    onClose?: (sessionId: string) => void;
  }) {
    this.sessionId = params.sessionId;
    this.label = params.options.label;
    this.browserEngine = params.browserEngine;
    this.channel = params.options.channel;
    this.headless = params.headless;
    this.isPersistent = Boolean(params.options.userDataDir);
    this.userDataDir = params.options.userDataDir;
    this.createdAt = new Date().toISOString();
    this.browser = params.browser;
    this.context = params.context;
    this.maxTabs = params.maxTabs ?? 20;
    this.onCloseCallback = params.onClose;

    for (const existingPage of this.context.pages()) {
      this.attachPage(existingPage, false);
    }

    this.context.on("page", (newPage) => {
      this.attachPage(newPage, true);
    });

    this.context.on("close", () => {
      if (!this.closed) {
        this.closed = true;
        this.cleanupInternalState();
        if (this.browser) {
          void this.browser.close().catch(() => undefined);
        }
        this.onCloseCallback?.(this.sessionId);
      }
    });
  }

  /**
   * Serializes operations within THIS session while allowing different sessions to run in parallel.
   */
  public runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`Browser session "${this.sessionId}" is already closed.`));
    }
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => undefined);
    return next;
  }

  public isClosed(): boolean {
    return this.closed;
  }

  public getContext(): BrowserContext {
    return this.context;
  }

  public getBrowser(): Browser | null {
    return this.browser;
  }

  public async ensureActivePage(): Promise<Page> {
    this.pruneClosedPages();
    if (this.pages.length === 0) {
      const page = await this.context.newPage();
      if (!this.pages.includes(page)) {
        this.attachPage(page, true);
      }
      this.activePageIndex = Math.max(0, this.pages.indexOf(page));
      return page;
    }
    if (this.activePageIndex >= this.pages.length || this.activePageIndex < 0) {
      this.activePageIndex = this.pages.length - 1;
    }
    return this.pages[this.activePageIndex];
  }

  public getActivePageOrThrow(): Page {
    this.pruneClosedPages();
    const page = this.pages[this.activePageIndex];
    if (!page) {
      throw new Error(`No open tabs in session "${this.sessionId}".`);
    }
    return page;
  }

  public async listTabs(): Promise<TabInfo[]> {
    this.pruneClosedPages();
    return Promise.all(
      this.pages.map(async (page, index) => {
        let title = "";
        try {
          title = await page.title();
        } catch {
          title = "";
        }
        return {
          index,
          url: page.url(),
          title,
          isActive: index === this.activePageIndex,
        };
      }),
    );
  }

  public async newTab(url?: string): Promise<Page> {
    this.pruneClosedPages();
    if (this.pages.length >= this.maxTabs) {
      throw new Error(`Maximum open tabs (${this.maxTabs}) reached in session "${this.sessionId}".`);
    }
    const page = await this.context.newPage();
    if (!this.pages.includes(page)) {
      this.attachPage(page, true);
    }
    this.activePageIndex = this.pages.indexOf(page);
    if (url) {
      await page.goto(url, { waitUntil: "domcontentloaded" });
    }
    return page;
  }

  public async selectTab(index: number): Promise<Page> {
    this.pruneClosedPages();
    if (index < 0 || index >= this.pages.length) {
      throw new Error(
        `Tab index ${index} out of range for session "${this.sessionId}" (open tabs: 0..${Math.max(0, this.pages.length - 1)}).`,
      );
    }
    this.activePageIndex = index;
    const page = this.pages[index];
    await page.bringToFront();
    return page;
  }

  public async closeTab(index?: number): Promise<{ closedIndex: number; remainingTabs: number }> {
    this.pruneClosedPages();
    if (this.pages.length === 0) {
      return { closedIndex: -1, remainingTabs: 0 };
    }
    const targetIdx = index ?? this.activePageIndex;
    if (targetIdx < 0 || targetIdx >= this.pages.length) {
      throw new Error(
        `Tab index ${targetIdx} out of range for session "${this.sessionId}" (open tabs: 0..${this.pages.length - 1}).`,
      );
    }
    const page = this.pages[targetIdx];
    await page.close();
    this.pruneClosedPages();
    return {
      closedIndex: targetIdx,
      remainingTabs: this.pages.length,
    };
  }

  public async capturePageSnapshot(maxChars?: number): Promise<SnapshotResult> {
    const page = await this.ensureActivePage();
    const result = await captureSnapshot(page, maxChars);
    this.lastSnapshots.set(page, result);
    return result;
  }

  public resolveRef(ref: string, elementDescription?: string) {
    const page = this.getActivePageOrThrow();
    const snapshot = this.lastSnapshots.get(page) ?? null;
    return resolveRefLocator(page, snapshot, ref, elementDescription);
  }

  public getConsoleMessages(level: ConsoleLevelFilter = "info", clear = false): ConsoleEntry[] {
    const filtered = this.consoleMessages.filter((entry) => consoleMatchesLevel(entry.type, level));
    if (clear) {
      this.consoleMessages = [];
    }
    return filtered;
  }

  public getNetworkRequests(
    includeStatic = false,
    clear = false,
    options?: { resourceTypes?: string[]; urlContains?: string },
  ): NetworkEntry[] {
    const staticTypes = new Set(["image", "stylesheet", "font", "media"]);
    let filtered = includeStatic
      ? [...this.networkRequests]
      : this.networkRequests.filter((entry) => !staticTypes.has(entry.resourceType));

    if (options?.resourceTypes && options.resourceTypes.length > 0) {
      const allowed = new Set(options.resourceTypes);
      filtered = filtered.filter((entry) => allowed.has(entry.resourceType));
    }
    if (options?.urlContains) {
      const needle = options.urlContains.toLowerCase();
      filtered = filtered.filter((entry) => entry.url.toLowerCase().includes(needle));
    }
    if (clear) {
      this.networkRequests = [];
      this.pendingSizePromises.clear();
    }
    return filtered;
  }

  public async getNetworkRequestById(requestId: number): Promise<NetworkEntry | undefined> {
    const pending = this.pendingSizePromises.get(requestId);
    if (pending) {
      await pending;
    }
    return this.networkRequests.find((entry) => entry.id === requestId);
  }

  public getPendingDialog(): PendingDialogInfo | null {
    return this.pendingDialog;
  }

  public async handleDialog(accept: boolean, promptText?: string): Promise<{ type: string; message: string; action: string }> {
    if (!this.pendingDialog) {
      throw new Error(`No pending JavaScript dialog in session "${this.sessionId}".`);
    }
    const { dialog, type, message } = this.pendingDialog;
    this.pendingDialog = null;
    if (accept) {
      await dialog.accept(promptText);
    } else {
      await dialog.dismiss();
    }
    return {
      type,
      message,
      action: accept ? "accepted" : "dismissed",
    };
  }

  public getEmulationState(): EmulationOptions {
    return { ...this.emulationState };
  }

  public mergeEmulationState(partial: EmulationOptions): void {
    const next: EmulationOptions = { ...this.emulationState };
    for (const [key, val] of Object.entries(partial) as Array<[keyof EmulationOptions, unknown]>) {
      if (val === undefined) {
        continue;
      }
      if (
        val === null ||
        (key === "networkConditions" && val === "none") ||
        (key === "cpuThrottlingRate" && val === 1) ||
        (key === "userAgent" && val === "") ||
        (key === "extraHttpHeaders" && typeof val === "object" && Object.keys(val).length === 0)
      ) {
        delete next[key];
      } else {
        (next as Record<string, unknown>)[key] = val;
      }
    }
    this.emulationState = next;
  }

  public async getCdpSession(page: Page): Promise<CDPSession> {
    if (this.browserEngine !== "chromium") {
      throw new Error(
        `CDP session is only supported on Chromium (session "${this.sessionId}" uses "${this.browserEngine}").`,
      );
    }
    const existing = this.cdpSessions.get(page);
    if (existing) {
      return existing;
    }
    const cdp = await this.context.newCDPSession(page);
    this.cdpSessions.set(page, cdp);
    page.once("close", () => {
      this.cdpSessions.delete(page);
    });
    return cdp;
  }

  public getActiveTrace() {
    return this.activeTrace;
  }

  public setActiveTrace(
    trace: {
      page: Page;
      cdp: CDPSession;
      url: string;
      events: ChromeTraceEvent[];
      droppedEvents: number;
      onData: (payload: { value: Array<Record<string, unknown>> }) => void;
      startedAt: number;
    } | null,
  ): void {
    this.activeTrace = trace;
  }

  public getLastTraceAnalysis(): TraceAnalysisResult | null {
    return this.lastTraceAnalysis;
  }

  public setLastTraceAnalysis(analysis: TraceAnalysisResult): void {
    this.lastTraceAnalysis = analysis;
  }

  public async getSummary(isActive: boolean): Promise<SessionSummary> {
    this.pruneClosedPages();
    const activePage = this.pages[this.activePageIndex];
    let currentUrl = "about:blank";
    let currentTitle = "";
    if (activePage) {
      currentUrl = activePage.url();
      try {
        currentTitle = await activePage.title();
      } catch {
        currentTitle = "";
      }
    }
    return {
      sessionId: this.sessionId,
      label: this.label,
      browser: this.browserEngine,
      channel: this.channel,
      headless: this.headless,
      isPersistent: this.isPersistent,
      userDataDir: this.userDataDir,
      isActive,
      tabCount: this.pages.length,
      activeTabIndex: this.activePageIndex,
      currentUrl,
      currentTitle,
      createdAt: this.createdAt,
    };
  }

  public async formatStateText(options: { includeSnapshot?: boolean; maxSnapshotChars?: number; prefix?: string } = {}): Promise<string> {
    const lines: string[] = [];
    if (options.prefix) {
      lines.push(options.prefix, "");
    }

    const tabs = await this.listTabs();
    const activeTab = tabs.find((t) => t.isActive);
    lines.push(`Session: ${this.sessionId} (${this.browserEngine}${this.label ? ` — ${this.label}` : ""})`);
    if (activeTab) {
      lines.push(`Page URL: ${activeTab.url}`);
      lines.push(`Page Title: ${activeTab.title || "(untitled)"}`);
    }
    if (tabs.length > 1) {
      lines.push(
        "Open Tabs:\n" +
          tabs.map((t) => `  ${t.isActive ? "*" : "-"} [${t.index}] ${t.title || "(untitled)"} (${t.url})`).join("\n"),
      );
    }
    if (this.pendingDialog) {
      lines.push(
        `Pending Dialog: [${this.pendingDialog.type}] "${this.pendingDialog.message}" — call browser_handle_dialog to accept or dismiss.`,
      );
    }

    if (options.includeSnapshot) {
      const snap = await this.capturePageSnapshot(options.maxSnapshotChars);
      lines.push("", "### Page Snapshot", "```yaml", snap.snapshot, "```");
    }

    return lines.join("\n");
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.cleanupInternalState();
    try {
      await this.context.close();
    } catch {
      // ignore if already closed
    }
    if (this.browser) {
      try {
        await this.browser.close();
      } catch {
        // ignore if already closed
      }
    }
    this.onCloseCallback?.(this.sessionId);
  }

  private cleanupInternalState(): void {
    if (this.activeTrace) {
      try {
        this.activeTrace.cdp.off("Tracing.dataCollected", this.activeTrace.onData);
      } catch {
        // ignore
      }
      this.activeTrace = null;
    }
    this.pendingDialog = null;
    this.pendingSizePromises.clear();
  }

  private attachPage(page: Page, makeActive: boolean): void {
    if (!this.pages.includes(page)) {
      this.pages.push(page);
    }
    if (makeActive) {
      this.activePageIndex = this.pages.indexOf(page);
    }

    page.on("console", (msg: ConsoleMessage) => {
      const loc = msg.location();
      const entry: ConsoleEntry = {
        timestamp: new Date().toISOString(),
        type: msg.type(),
        text: msg.text(),
        location: loc?.url ? `${loc.url}:${loc.lineNumber}` : undefined,
      };
      this.pushBounded(this.consoleMessages, entry, MAX_CONSOLE_ENTRIES);
    });

    page.on("pageerror", (err: Error) => {
      this.pushBounded(
        this.consoleMessages,
        {
          timestamp: new Date().toISOString(),
          type: "error",
          text: `Uncaught pageerror: ${err.message}`,
        },
        MAX_CONSOLE_ENTRIES,
      );
    });

    page.on("request", (req: Request) => {
      const entry: NetworkEntry = {
        id: this.nextRequestId++,
        timestamp: new Date().toISOString(),
        method: req.method(),
        url: req.url(),
        resourceType: req.resourceType(),
        requestHeaders: req.headers(),
      };
      this.requestMap.set(req, entry);
      this.requestStartMap.set(req, Date.now());
      const evicted = this.pushBounded(this.networkRequests, entry, MAX_NETWORK_ENTRIES);
      if (evicted) {
        this.pendingSizePromises.delete(evicted.id);
      }
    });

    page.on("response", (res) => {
      const entry = this.requestMap.get(res.request());
      if (entry) {
        entry.status = res.status();
        entry.statusText = res.statusText();
        entry.responseHeaders = res.headers();
      }
    });

    page.on("requestfinished", (req: Request) => {
      const entry = this.requestMap.get(req);
      const startedAt = this.requestStartMap.get(req);
      if (entry) {
        if (startedAt !== undefined) {
          entry.durationMs = Date.now() - startedAt;
        }
        const sizePromise = req
          .sizes()
          .then((sizes) => {
            entry.sizes = sizes;
          })
          .catch(() => undefined)
          .finally(() => {
            this.pendingSizePromises.delete(entry.id);
          });
        this.pendingSizePromises.set(entry.id, sizePromise);
      }
    });

    page.on("requestfailed", (req: Request) => {
      const entry = this.requestMap.get(req);
      const startedAt = this.requestStartMap.get(req);
      if (entry) {
        entry.failedReason = req.failure()?.errorText ?? "failed";
        if (startedAt !== undefined) {
          entry.durationMs = Date.now() - startedAt;
        }
      }
    });

    page.on("dialog", (dialog: Dialog) => {
      this.pendingDialog = {
        dialog,
        page,
        type: dialog.type(),
        message: dialog.message(),
        defaultValue: dialog.defaultValue(),
      };
    });

    page.on("close", () => {
      if (this.pendingDialog?.page === page) {
        this.pendingDialog = null;
      }
      this.pruneClosedPages();
    });
  }

  private pruneClosedPages(): void {
    const activePage = this.pages[this.activePageIndex];
    for (let i = this.pages.length - 1; i >= 0; i--) {
      if (this.pages[i].isClosed()) {
        this.pages.splice(i, 1);
      }
    }
    if (this.pages.length === 0) {
      this.activePageIndex = 0;
      return;
    }
    if (activePage && !activePage.isClosed()) {
      this.activePageIndex = this.pages.indexOf(activePage);
    } else if (this.activePageIndex >= this.pages.length) {
      this.activePageIndex = this.pages.length - 1;
    }
  }

  private pushBounded<T>(arr: T[], item: T, limit: number): T | undefined {
    arr.push(item);
    if (arr.length > limit) {
      return arr.shift();
    }
    return undefined;
  }
}
