import { chromium, firefox, webkit, type Browser, type BrowserContext, type BrowserType } from "playwright";
import { BrowserSession } from "./browserSession.js";
import {
  createDefaultAllowedRoots,
  installNetworkPolicyRoute,
  resolveSafePath,
  validateNavigationUrl,
  type SecurityPolicy,
} from "./security.js";
import type { BrowserEngine, CreateSessionOptions, ServerConfig, SessionSummary } from "./types.js";

const DEFAULT_MAX_SESSIONS = 10;
const DEFAULT_MAX_TABS_PER_SESSION = 20;

export class SessionManager {
  private readonly config: ServerConfig;
  private readonly securityPolicy: SecurityPolicy;
  private readonly sessions = new Map<string, BrowserSession>();
  private readonly pendingCreations = new Map<string, Promise<BrowserSession>>();
  private pendingDefaultCreation: Promise<BrowserSession> | null = null;
  private activeSessionId: string | null = null;
  private counter = 0;

  constructor(config: ServerConfig) {
    this.config = config;
    this.securityPolicy = config.security ?? {
      allowedRoots: createDefaultAllowedRoots(),
      allowFileUrls: false,
      blockPrivateNetworks: false,
    };
  }

  public getConfig(): ServerConfig {
    return this.config;
  }

  public getSecurityPolicy(): SecurityPolicy {
    return this.securityPolicy;
  }

  public getActiveSessionId(): string | null {
    return this.activeSessionId;
  }

  public async createSession(options: CreateSessionOptions = {}): Promise<BrowserSession> {
    const sessionId = options.sessionId?.trim() || this.generateSessionId();

    if (this.sessions.has(sessionId) || this.pendingCreations.has(sessionId)) {
      throw new Error(
        `Session "${sessionId}" already exists. Choose a unique sessionId or close the existing session first.`,
      );
    }

    const maxSessions = this.config.maxSessions ?? DEFAULT_MAX_SESSIONS;
    if (this.sessions.size + this.pendingCreations.size >= maxSessions) {
      throw new Error(
        `Maximum concurrent browser sessions limit (${maxSessions}) reached. Close an existing session before creating a new one.`,
      );
    }

    const creationPromise = this.launchSessionInternal(sessionId, options);
    this.pendingCreations.set(sessionId, creationPromise);
    try {
      return await creationPromise;
    } finally {
      this.pendingCreations.delete(sessionId);
    }
  }

  private async launchSessionInternal(sessionId: string, options: CreateSessionOptions): Promise<BrowserSession> {
    const safeUserDataDir = options.userDataDir
      ? await resolveSafePath(options.userDataDir, this.securityPolicy)
      : undefined;
    const safeStorageState = options.storageState
      ? await resolveSafePath(options.storageState, this.securityPolicy)
      : undefined;

    if (options.initialUrl) {
      await validateNavigationUrl(options.initialUrl, this.securityPolicy);
    }

    const engine: BrowserEngine = options.browser ?? this.config.defaultBrowser;
    const browserType = this.getBrowserType(engine);
    const headless = options.headless ?? this.config.headless;
    const channel = options.channel ?? (engine === this.config.defaultBrowser ? this.config.defaultChannel : undefined);
    const viewport = options.viewport === undefined ? this.config.defaultViewport : options.viewport;

    let browser: Browser | null = null;
    let context: BrowserContext;

    if (safeUserDataDir) {
      context = await browserType.launchPersistentContext(safeUserDataDir, {
        headless,
        channel,
        viewport,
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

      try {
        context = await browser.newContext({
          viewport,
          userAgent: options.userAgent,
          locale: options.locale,
          timezoneId: options.timezoneId,
          ignoreHTTPSErrors: options.ignoreHTTPSErrors,
          storageState: safeStorageState,
        });
      } catch (error) {
        await browser.close().catch(() => undefined);
        throw error;
      }
    }

    try {
      await installNetworkPolicyRoute(context, this.securityPolicy);
    } catch (error) {
      await context.close().catch(() => undefined);
      await browser?.close().catch(() => undefined);
      throw error;
    }

    const session = new BrowserSession({
      sessionId,
      options: { ...options, userDataDir: safeUserDataDir, storageState: safeStorageState, channel },
      browserEngine: engine,
      headless,
      browser,
      context,
      maxTabs: this.config.maxTabsPerSession ?? DEFAULT_MAX_TABS_PER_SESSION,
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
      const pending = this.pendingCreations.get(sessionId);
      if (pending) {
        return pending;
      }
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

    // Serialize concurrent cold-start auto-creation so parallel calls share one default session
    if (!this.pendingDefaultCreation) {
      this.pendingDefaultCreation = this.createSession({ setActive: true }).finally(() => {
        this.pendingDefaultCreation = null;
      });
    }
    return this.pendingDefaultCreation;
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
    const entries = [...this.sessions.entries()].filter(([, session]) => !session.isClosed());
    return Promise.all(entries.map(([id, session]) => session.getSummary(id === this.activeSessionId)));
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
    if (this.pendingCreations.size > 0) {
      await Promise.allSettled([...this.pendingCreations.values()]);
    }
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
    } while (this.sessions.has(candidate) || this.pendingCreations.has(candidate));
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
