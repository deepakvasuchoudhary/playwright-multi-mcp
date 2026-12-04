import fs from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "./sessionManager.js";
import { registerAuditTools } from "./tools/audit.js";
import { registerDevtoolsTools } from "./tools/devtools.js";
import { registerInspectionTools } from "./tools/inspection.js";
import { registerInteractionTools } from "./tools/interaction.js";
import { registerNavigationTools } from "./tools/navigation.js";
import { registerSessionTools } from "./tools/sessions.js";
import { registerTabTools } from "./tools/tabs.js";

function getPackageVersion(): string {
  try {
    const raw = fs.readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "1.1.0";
  } catch {
    return "1.1.0";
  }
}

const PACKAGE_VERSION = getPackageVersion();

export function createPlaywrightMultiMcpServer(manager: SessionManager): McpServer {
  const server = new McpServer({
    name: "playwright-multi-mcp",
    version: PACKAGE_VERSION,
  });

  registerSessionTools(server, manager);
  registerNavigationTools(server, manager);
  registerTabTools(server, manager);
  registerInteractionTools(server, manager);
  registerInspectionTools(server, manager);
  registerAuditTools(server, manager);
  registerDevtoolsTools(server, manager);

  return server;
}
