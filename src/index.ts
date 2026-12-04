#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseArgs } from "./cli.js";
import { startHttp, type HttpServerHandle } from "./httpServer.js";
import { logger } from "./logger.js";
import { createPlaywrightMultiMcpServer } from "./server.js";
import { SessionManager } from "./sessionManager.js";

async function startStdio(manager: SessionManager): Promise<void> {
  const server = createPlaywrightMultiMcpServer(manager);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logger.info("playwright-multi-mcp listening on stdio");
}

async function main(): Promise<void> {
  const config = parseArgs(process.argv.slice(2));
  const manager = new SessionManager(config);
  let httpHandle: HttpServerHandle | undefined;
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    await manager.closeAll();
    if (httpHandle) {
      await httpHandle.close();
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  if (config.transport === "http") {
    httpHandle = await startHttp(manager, config);
  } else {
    await startStdio(manager);
  }
}

main().catch((error) => {
  logger.error("Fatal startup error", { error });
  process.exit(1);
});
