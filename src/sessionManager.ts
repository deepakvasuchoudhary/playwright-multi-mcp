import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserType } from "playwright";
import { BrowserSession } from "./browserSession.js";
import type { BrowserEngine, CreateSessionOptions, ServerConfig, SessionSummary } from "./types.js";

export class SessionManager {
  private readonly config: ServerConfig;
  private readonly sessions = new Map<string, BrowserSession>();
  private activeSessionId: string | null = null;
  private counter = 0;

  constructor(config: ServerConfig) {
    this.config = config;
  }

  public getConfig(): ServerConfig {
    return this.config;
  }

  public getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  public async createSession(options: CreateSessionOptions = {}): Promise<BrowserSession> {
    const sessionId = options.sessionId?.trim() || this.generateSessionId();

    if (this.sessions.has(sessionId)) {
      throw new Error(
        `Session "${sessionId}" already exists. Choose a unique sessionId or close the existing session first.`,
      );
    }

    const engine: BrowserEngine = options.browser ?? this.config.defaultBrowser;
    const browserType = this.getBrowserType(engine);
    const headless = options.headless ?? this.config.headless;
    const channel = options.channel ?? (engine === this.config.defaultBrowser ? this.config.defaultChannel : undefined);
    const viewport = options.viewport === undefined ? this.config.defaultViewport : options.viewport;

    let browser: Browser | null = null;
    let context: BrowserContext;

    if (options.userDataDir) {
      context = await browserType.launchPersistentContext(options.userDataDir, {
        headless,
        channel,
        viewport: viewport ?? undefined,
        userAgent: options.userAgent,
        proxy: options.proxy,
        locale: options.locale,
        timezoneId: options.timezoneId,
        ignoreHTTPSErrors: options.ignoreHTTPSErrors,
      });
    } else {
      browser = await browserType.launch({
        headless,
        channel,
        proxy: options.proxy,
      });

      context = await browser.newContext({
        viewport: viewport ?? undefined,
        userAgent: options.userAgent,
        locale: options.locale,
        timezoneId: options.timezoneId,
        ignoreHTTPSErrors: options.ignoreHTTPSErrors,
        storageState: options.storageState,
      });
    }

    const session = new BrowserSession({
      sessionId,
      options: { ...options, channel },
      browserEngine: engine,
      headless,
      browser,
      context,
      onClose: (closedId) => {
        this.sessions.delete(closedId);
        if (this.activeSessionId === closedId) {
          const next = this.sessions.keys().next();
          this.activeSessionId = next.done ? null : next.value;
        }
      },
    });

    this.sessions.set(sessionId, session);

    if (options.setActive !== false || this.activeSessionId === null) {
      this.activeSessionId = sessionId;
    }

    // Ensure at least one page exists and optionally navigate to initialUrl
    try {
      const page = await session.ensureActivePage();
      if (options.initialUrl) {
        await page.goto(options.initialUrl, { waitUntil: "domcontentloaded" });
      }
    } catch (error) {
      await session.close();
      throw error;
    }

    return session;
  }

  /**
   * Resolves a session using the hybrid rule:
   * - If `sessionId` is supplied, target that exact session (throw if missing).
   * - If omitted, use the current active session, or auto-launch a default session if none exist.
   */
  public async resolveSession(sessionId?: string): Promise<BrowserSession> {
    if (sessionId !== undefined && sessionId !== "") {
      const target = this.sessions.get(sessionId);
      if (!target || target.isClosed()) {
        const available = [...this.sessions.keys()];
        throw new Error(
          `Browser session "${sessionId}" not found. Available sessions: ${available.length > 0 ? available.join(", ") : "(none)"}. Call browser_session_create to create one.`,
        );
      }
      return target;
    }

    if (this.activeSessionId) {
      const active = this.sessions.get(this.activeSessionId);
      if (active && !active.isClosed()) {
        return active;
      }
    }

    // Auto-create a default session for seamless drop-in single-session compatibility
    return this.createSession({ setActive: true });
  }

  public getExistingSession(sessionId?: string): BrowserSession {
    const targetId = sessionId || this.activeSessionId;
    if (!targetId) {
      throw new Error("No active browser sessions exist. Call browser_session_create first.");
    }
    const session = this.sessions.get(targetId);
    if (!session || session.isClosed()) {
      const available = [...this.sessions.keys()];
      throw new Error(
        `Browser session "${targetId}" not found. Available sessions: ${available.length > 0 ? available.join(", ") : "(none)"}.`,
      );
    }
    return session;
  }

  public switchSession(sessionId: string): BrowserSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.isClosed()) {
      const available = [...this.sessions.keys()];
      throw new Error(
        `Cannot switch to session "${sessionId}": not found. Available sessions: ${available.length > 0 ? available.join(", ") : "(none)"}.`,
      );
    }
    this.activeSessionId = sessionId;
    return session;
  }

  public async listSessions(): Promise<SessionSummary[]> {
    const summaries: SessionSummary[] = [];
    for (const [id, session] of this.sessions.entries()) {
      if (session.isClosed()) {
        continue;
      }
      summaries.push(await session.getSummary(id === this.activeSessionId));
    }
    return summaries;
  }

  public async closeSession(sessionId?: string): Promise<{
    closedSessionId: string;
    activeSessionId: string | null;
    remainingCount: number;
  }> {
    const target = this.getExistingSession(sessionId);
    const closedId = target.sessionId;
    await target.close();
    return {
      closedSessionId: closedId,
      activeSessionId: this.activeSessionId,
      remainingCount: this.sessions.size,
    };
  }

  public async closeAll(): Promise<number> {
    const all = [...this.sessions.values()];
    await Promise.allSettled(all.map((session) => session.close()));
    this.sessions.clear();
    this.activeSessionId = null;
    return all.length;
  }

  private generateSessionId(): string {
    let candidate: string;
    do {
      this.counter += 1;
      candidate = `session-${this.counter}`;
    } while (this.sessions.has(candidate));
    return candidate;
  }

  private getBrowserType(engine: BrowserEngine): BrowserType {
    switch (engine) {
      case "chromium":
        return chromium;
      case "firefox":
        return firefox;
      case "webkit":
        return webkit;
    }
  }
}
