#!/usr/bin/env node
import crypto from "node:crypto";
import http from "node:http";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { createPlaywrightMultiMcpServer } from "./server.js";
import { SessionManager } from "./sessionManager.js";
import type { BrowserEngine, ServerConfig } from "./types.js";

function parseArgs(argv: string[]): ServerConfig {
  const config: ServerConfig = {
    defaultBrowser: "chromium",
    headless: true,
    defaultViewport: { width: 1280, height: 720 },
    transport: "stdio",
    host: "127.0.0.1",
    port: 8931,
    autoSnapshotOnAction: true,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];

    switch (arg) {
      case "--browser":
        if (next === "chromium" || next === "firefox" || next === "webkit") {
          config.defaultBrowser = next as BrowserEngine;
          i++;
        } else {
          throw new Error(`Invalid --browser value "${next}". Expected chromium | firefox | webkit.`);
        }
        break;
      case "--channel":
        if (next) {
          config.defaultChannel = next;
          i++;
        }
        break;
      case "--headed":
        config.headless = false;
        break;
      case "--headless":
        config.headless = true;
        break;
      case "--viewport-size":
        if (next) {
          const [w, h] = next.split(/[x,]/).map(Number);
          if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
            throw new Error(`Invalid --viewport-size "${next}". Expected WIDTHxHEIGHT, e.g. 1280x720.`);
          }
          config.defaultViewport = { width: w, height: h };
          i++;
        }
        break;
      case "--port":
        if (next) {
          const port = Number(next);
          if (!Number.isInteger(port) || port <= 0 || port > 65535) {
            throw new Error(`Invalid --port "${next}".`);
          }
          config.port = port;
          config.transport = "http";
          i++;
        }
        break;
      case "--host":
        if (next) {
          config.host = next;
          i++;
        }
        break;
      case "--no-auto-snapshot":
        config.autoSnapshotOnAction = false;
        break;
      case "--snapshot-max-chars":
        if (next) {
          const max = Number(next);
          if (!Number.isInteger(max) || max <= 0) {
            throw new Error(`Invalid --snapshot-max-chars "${next}".`);
          }
          config.snapshotMaxChars = max;
          i++;
        }
        break;
      case "--help":
      case "-h":
        printHelpAndExit(0);
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`Unknown CLI option "${arg}". Run with --help for usage.`);
        }
        break;
    }
  }

  return config;
}

function printHelpAndExit(code: number): never {
  console.error(`playwright-multi-mcp — Multi-Browser Playwright MCP Server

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
  --no-auto-snapshot                   Do not automatically include snapshots after actions
  --snapshot-max-chars <n>             Truncate accessibility snapshots above N characters
  -h, --help                           Show this help message
`);
  process.exit(code);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return undefined;
  }
  return JSON.parse(raw);
}

async function startStdio(manager: SessionManager): Promise<void> {
  const server = createPlaywrightMultiMcpServer(manager);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("playwright-multi-mcp listening on stdio");
}

async function startHttp(manager: SessionManager, config: ServerConfig): Promise<http.Server> {
  const transports = new Map<string, StreamableHTTPServerTransport>();

  const httpServer = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (reqUrl.pathname === "/health") {
      const sessions = await manager.listSessions();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, activeSessions: sessions.length }));
      return;
    }

    if (reqUrl.pathname !== "/mcp") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found. Use /mcp or /health." }));
      return;
    }

    try {
      const sessionHeader = req.headers["mcp-session-id"];
      const mcpSessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

      if (req.method === "POST") {
        const parsedBody = await readJsonBody(req);
        let transport = mcpSessionId ? transports.get(mcpSessionId) : undefined;

        if (!transport) {
          if (!mcpSessionId && isInitializeRequest(parsedBody)) {
            const server = createPlaywrightMultiMcpServer(manager);
            transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => crypto.randomUUID(),
              onsessioninitialized: (id) => {
                transports.set(id, transport!);
              },
            });
            transport.onclose = () => {
              if (transport?.sessionId) {
                transports.delete(transport.sessionId);
              }
            };
            await server.connect(transport);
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

        await transport.handleRequest(req, res, parsedBody);
        return;
      }

      if (req.method === "GET" || req.method === "DELETE") {
        const transport = mcpSessionId ? transports.get(mcpSessionId) : undefined;
        if (!transport) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Unknown mcp-session-id" }));
          return;
        }
        await transport.handleRequest(req, res);
        return;
      }

      res.writeHead(405, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Method not allowed" }));
    } catch (error) {
      console.error("HTTP MCP error:", error);
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(config.port, config.host, resolve);
  });
  console.error(`playwright-multi-mcp listening on http://${config.host}:${config.port}/mcp`);
  return httpServer;
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  const manager = new SessionManager(config);
  let httpServer: http.Server | undefined;

  const shutdown = async () => {
    await manager.closeAll();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (config.transport === "http") {
    httpServer = await startHttp(manager, config);
  } else {
    await startStdio(manager);
  }
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
