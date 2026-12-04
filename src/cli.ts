import { createDefaultAllowedRoots, isLoopbackHost, type SecurityPolicy } from "./security.js";
import type { BrowserEngine, ServerConfig } from "./types.js";

export const DEFAULT_MAX_SESSIONS = 10;
export const DEFAULT_MAX_TABS_PER_SESSION = 20;

function requireArgValue(argv: string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("-")) {
    throw new Error(`Option ${flag} requires a value.`);
  }
  return value;
}

function parseIntInRange(raw: string, flag: string, min: number, max?: number): number {
  const val = Number(raw);
  if (!Number.isInteger(val) || val < min || (max !== undefined && val > max)) {
    throw new Error(`Invalid ${flag} value "${raw}".`);
  }
  return val;
}

export function getHelpText(): string {
  return `playwright-multi-mcp — Multi-Browser Automation, Auditing & DevTools MCP Server

Usage:
  playwright-multi-mcp [options]

Options:
  --browser <chromium|firefox|webkit>  Default browser engine (default: chromium)
  --channel <name>                     Browser channel (e.g. chrome, msedge)
  --headed                             Launch browsers with visible UI (default: headless)
  --headless                           Launch browsers in headless mode (default)
  --viewport-size <WxH>                Default viewport size (default: 1280x720)
  --port <port>                        Run Streamable HTTP MCP server on port (default transport: stdio)
  --host <host>                        Bind host for HTTP transport (default: 127.0.0.1)
  --auth-token <token>                 Bearer token required for HTTP transport (or set MCP_AUTH_TOKEN)
  --allow-unauthenticated-http         Allow non-loopback HTTP without auth token (unsafe)
  --allowed-origins <list>             Comma-separated allowed Origin values for HTTP requests
  --allowed-roots <dirs>               Comma-separated allowed directories for file reads/writes (default: cwd + tmpdir)
  --allow-any-path                     Disable path root confinement (unsafe for untrusted callers)
  --allow-file-urls                    Allow file:// URL navigation (disabled by default)
  --block-private-networks             Block loopback/private RFC1918 networks via DNS & route checks
  --allow-run-code                     Enable browser_run_code tool in HTTP mode (enabled by default in stdio)
  --disable-run-code                   Disable browser_run_code tool in all modes
  --max-sessions <n>                   Maximum concurrent browser sessions (default: ${DEFAULT_MAX_SESSIONS})
  --max-tabs <n>                       Maximum tabs per session (default: ${DEFAULT_MAX_TABS_PER_SESSION})
  --no-auto-snapshot                   Do not automatically include snapshots after actions
  --snapshot-max-chars <n>             Truncate accessibility snapshots above N characters
  -h, --help                           Show this help message
`;
}

export function parseArgs(argv: string[], env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const security: SecurityPolicy = {
    allowedRoots: createDefaultAllowedRoots(),
    allowFileUrls: false,
    blockPrivateNetworks: false,
  };

  let explicitRunCode: boolean | undefined;
  let explicitBlockPrivate: boolean | undefined;

  const config: ServerConfig = {
    defaultBrowser: "chromium",
    headless: true,
    defaultViewport: { width: 1280, height: 720 },
    transport: "stdio",
    host: "127.0.0.1",
    port: 8931,
    autoSnapshotOnAction: true,
    maxSessions: DEFAULT_MAX_SESSIONS,
    maxTabsPerSession: DEFAULT_MAX_TABS_PER_SESSION,
    authToken: env.MCP_AUTH_TOKEN || undefined,
    security,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    switch (arg) {
      case "--browser": {
        const next = requireArgValue(argv, i, arg);
        if (next === "chromium" || next === "firefox" || next === "webkit") {
          config.defaultBrowser = next as BrowserEngine;
          i++;
        } else {
          throw new Error(`Invalid --browser value "${next}". Expected chromium | firefox | webkit.`);
        }
        break;
      }
      case "--channel":
        config.defaultChannel = requireArgValue(argv, i, arg);
        i++;
        break;
      case "--headed":
        config.headless = false;
        break;
      case "--headless":
        config.headless = true;
        break;
      case "--viewport-size": {
        const next = requireArgValue(argv, i, arg);
        const [w, h] = next.split(/[x,]/).map(Number);
        if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
          throw new Error(`Invalid --viewport-size "${next}". Expected WIDTHxHEIGHT, e.g. 1280x720.`);
        }
        config.defaultViewport = { width: w, height: h };
        i++;
        break;
      }
      case "--port":
        config.port = parseIntInRange(requireArgValue(argv, i, arg), arg, 0, 65535);
        config.transport = "http";
        i++;
        break;
      case "--host":
        config.host = requireArgValue(argv, i, arg);
        i++;
        break;
      case "--auth-token":
        config.authToken = requireArgValue(argv, i, arg);
        i++;
        break;
      case "--allow-unauthenticated-http":
        config.allowUnauthenticatedHttp = true;
        break;
      case "--allowed-origins":
        config.allowedOrigins = requireArgValue(argv, i, arg)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i++;
        break;
      case "--allowed-roots":
        security.allowedRoots = requireArgValue(argv, i, arg)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        i++;
        break;
      case "--allow-any-path":
        security.allowedRoots = null;
        break;
      case "--allow-file-urls":
        security.allowFileUrls = true;
        break;
      case "--block-private-networks":
        explicitBlockPrivate = true;
        break;
      case "--allow-private-networks":
        explicitBlockPrivate = false;
        break;
      case "--allow-run-code":
        explicitRunCode = true;
        break;
      case "--disable-run-code":
        explicitRunCode = false;
        break;
      case "--max-sessions":
        config.maxSessions = parseIntInRange(requireArgValue(argv, i, arg), arg, 1, 200);
        i++;
        break;
      case "--max-tabs":
        config.maxTabsPerSession = parseIntInRange(requireArgValue(argv, i, arg), arg, 1, 200);
        i++;
        break;
      case "--no-auto-snapshot":
        config.autoSnapshotOnAction = false;
        break;
      case "--snapshot-max-chars":
        config.snapshotMaxChars = parseIntInRange(requireArgValue(argv, i, arg), arg, 1);
        i++;
        break;
      case "--help":
      case "-h":
        process.stderr.write(getHelpText());
        process.exit(0);
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown CLI option "${arg}". Run with --help for usage.`);
        }
        break;
    }
  }

  config.allowRunCode = explicitRunCode ?? config.transport === "stdio";
  security.blockPrivateNetworks =
    explicitBlockPrivate ?? (config.transport === "http" && !isLoopbackHost(config.host));

  if (
    config.transport === "http" &&
    !isLoopbackHost(config.host) &&
    !config.authToken &&
    !config.allowUnauthenticatedHttp
  ) {
    throw new Error(
      `Refusing to bind HTTP server to non-loopback host "${config.host}" without --auth-token or MCP_AUTH_TOKEN. Pass --allow-unauthenticated-http only if protected by an external gateway.`,
    );
  }

  return config;
}
