import crypto from "node:crypto";
import http from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { logger } from "./logger.js";
import { isLoopbackHost, normalizeHostname } from "./security.js";
import { createPlaywrightMultiMcpServer } from "./server.js";
import type { SessionManager } from "./sessionManager.js";
import type { ServerConfig } from "./types.js";

const MAX_JSON_BODY_BYTES = 4 * 1024 * 1024;
const MAX_HTTP_TRANSPORTS = 100;
const HTTP_IDLE_TTL_MS = 30 * 60 * 1000;
const HTTP_SWEEP_INTERVAL_MS = 60 * 1000;

interface TrackedTransport {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  lastActiveAt: number;
}

class HttpRequestError extends Error {
  public readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpRequestError(413, `Request body exceeded ${MAX_JSON_BODY_BYTES} bytes limit.`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpRequestError(400, "Malformed JSON request body.");
  }
}

function timingSafeBearerMatch(headerValue: string | undefined, expectedToken: string): boolean {
  if (!headerValue) {
    return false;
  }
  const match = headerValue.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return false;
  }
  const actualBuf = Buffer.from(match[1], "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function isAllowedHostHeader(hostHeader: string | undefined, config: ServerConfig): boolean {
  if (!hostHeader) {
    return false;
  }
  let parsedHost: string;
  try {
    const u = new URL(`http://${hostHeader}`);
    parsedHost = normalizeHostname(u.hostname);
  } catch {
    return false;
  }
  if (isLoopbackHost(config.host)) {
    return isLoopbackHost(parsedHost);
  }
  return parsedHost === normalizeHostname(config.host);
}

function isAllowedOriginHeader(originHeader: string | undefined, config: ServerConfig): boolean {
  if (!originHeader) {
    return true;
  }
  if (config.allowedOrigins && config.allowedOrigins.length > 0) {
    return config.allowedOrigins.includes(originHeader);
  }
  try {
    const originUrl = new URL(originHeader);
    if (isLoopbackHost(config.host)) {
      return isLoopbackHost(originUrl.hostname);
    }
    return normalizeHostname(originUrl.hostname) === normalizeHostname(config.host);
  } catch {
    return false;
  }
}

export interface HttpServerHandle {
  httpServer: http.Server;
  port: number;
  close: () => Promise<void>;
}

export async function startHttp(manager: SessionManager, config: ServerConfig): Promise<HttpServerHandle> {
  const transports = new Map<string, TrackedTransport>();

  const closeTracked = async (id: string, entry: TrackedTransport) => {
    transports.delete(id);
    await Promise.allSettled([entry.transport.close(), entry.server.close()]);
  };

  const sweepTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of transports.entries()) {
      if (now - entry.lastActiveAt > HTTP_IDLE_TTL_MS) {
        logger.info("Evicting idle HTTP MCP transport", { mcpSessionId: id });
        void closeTracked(id, entry);
      }
    }
  }, HTTP_SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  const httpServer = http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers.host;
      if (!isAllowedHostHeader(hostHeader, config)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden Host header." }));
        return;
      }

      const originHeader = Array.isArray(req.headers.origin) ? req.headers.origin[0] : req.headers.origin;
      if (!isAllowedOriginHeader(originHeader, config)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Forbidden Origin header." }));
        return;
      }

      const reqUrl = new URL(req.url ?? "/", `http://${hostHeader ?? "127.0.0.1"}`);

      if (reqUrl.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (reqUrl.pathname !== "/mcp") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Not found. Use /mcp or /health." }));
        return;
      }

      if (config.authToken) {
        const authHeader = Array.isArray(req.headers.authorization)
          ? req.headers.authorization[0]
          : req.headers.authorization;
        if (!timingSafeBearerMatch(authHeader, config.authToken)) {
          res.writeHead(401, {
            "content-type": "application/json",
            "www-authenticate": 'Bearer realm="playwright-multi-mcp"',
          });
          res.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
      }

      const sessionHeader = req.headers["mcp-session-id"];
      const mcpSessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

      if (req.method === "POST") {
        const contentType = req.headers["content-type"] ?? "";
        if (!contentType.toLowerCase().includes("application/json")) {
          throw new HttpRequestError(415, "Unsupported Media Type: expected application/json.");
        }

        const parsedBody = await readJsonBody(req);
        let tracked = mcpSessionId ? transports.get(mcpSessionId) : undefined;

        if (!tracked) {
          if (!mcpSessionId && isInitializeRequest(parsedBody)) {
            if (transports.size >= MAX_HTTP_TRANSPORTS) {
              throw new HttpRequestError(503, "Too many active HTTP MCP sessions.");
            }
            const server = createPlaywrightMultiMcpServer(manager);
            let entryRef: TrackedTransport | undefined;
            const transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => crypto.randomUUID(),
              onsessioninitialized: (id) => {
                if (entryRef) {
                  transports.set(id, entryRef);
                }
              },
            });
            entryRef = { transport, server, lastActiveAt: Date.now() };
            transport.onclose = () => {
              if (transport.sessionId) {
                const existing = transports.get(transport.sessionId);
                transports.delete(transport.sessionId);
                if (existing) {
                  void existing.server.close().catch(() => undefined);
                }
              }
            };
            await server.connect(transport);
            tracked = entryRef;
          } else {
            res.writeHead(400, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32000, message: "Bad Request: No valid mcp-session-id header." },
                id: null,
              }),
            );
            return;
          }
        }

        tracked.lastActiveAt = Date.now();
        await tracked.transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        const tracked = mcpSessionId ? transports.get(mcpSessionId) : undefined;
        if (!tracked) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Unknown mcp-session-id" }));
          return;
        }
        tracked.lastActiveAt = Date.now();
        await tracked.transport.handleRequest(req, res);
        return;
      }

      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
    } catch (error) {
      const status = error instanceof HttpRequestError ? error.statusCode : 500;
      logger.error("HTTP MCP request error", { status, error });
      if (!res.headersSent) {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    }
  });

  httpServer.requestTimeout = 120_000;
  httpServer.headersTimeout = 15_000;
  httpServer.keepAliveTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(config.port, config.host);
  });

  const addr = httpServer.address();
  const actualPort = addr && typeof addr !== "string" ? addr.port : config.port;
  logger.info("HTTP MCP server listening", { host: config.host, port: actualPort });

  const close = async () => {
    clearInterval(sweepTimer);
    await Promise.allSettled([...transports.entries()].map(([id, entry]) => closeTracked(id, entry)));
    httpServer.closeAllConnections?.();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };

  return { httpServer, port: actualPort, close };
}
