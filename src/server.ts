import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SessionManager } from "./sessionManager.js";
import { registerInspectionTools } from "./tools/inspection.js";
import { registerInteractionTools } from "./tools/interaction.js";
import { registerNavigationTools } from "./tools/navigation.js";
import { registerSessionTools } from "./tools/sessions.js";
import { registerTabTools } from "./tools/tabs.js";

export function createPlaywrightMultiMcpServer(manager: SessionManager): McpServer {
  const server = new McpServer({
    name: "playwright-multi-mcp",
    version: "1.0.0",
  });

  registerSessionTools(server, manager);
  registerNavigationTools(server, manager);
  registerTabTools(server, manager);
  registerInteractionTools(server, manager);
  registerInspectionTools(server, manager);

  return server;
}
