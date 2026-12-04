import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

let server: http.Server;
let baseUrl: string;

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/app") {
      const account = url.searchParams.get("account") ?? "default";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html>
        <html>
          <head><title>App (${account})</title></head>
          <body>
            <h1>Account: ${account}</h1>
            <input type="text" aria-label="Message" />
            <button type="button" onclick="console.log('sent from ${account}'); document.getElementById('status').textContent = document.querySelector('input').value;">Send</button>
            <p id="status">idle</p>
          </body>
        </html>`);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>ok</body></html>");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind E2E test server");
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("MCP E2E: controls multiple browser sessions concurrently over stdio", async () => {
  const entryPath = path.resolve(process.cwd(), "dist/index.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entryPath, "--headless"],
  });

  const client = new Client({ name: "e2e-test-client", version: "1.0.0" });
  await client.connect(transport);

  try {
    const toolsList = await client.listTools();
    const toolNames = new Set(toolsList.tools.map((t) => t.name));
    for (const expected of [
      "browser_session_create",
      "browser_session_list",
      "browser_session_switch",
      "browser_session_close",
      "browser_session_storage_state",
      "browser_navigate",
      "browser_snapshot",
      "browser_click",
      "browser_type",
      "browser_tabs",
      "browser_evaluate",
      "browser_console_messages",
      "browser_network_requests",
      "browser_take_screenshot",
    ]) {
      assert.ok(toolNames.has(expected), `Missing expected tool: ${expected}`);
    }

    // Create two distinct browser sessions
    const aliceRes = await client.callTool({
      name: "browser_session_create",
      arguments: {
        sessionId: "alice",
        label: "Admin",
        initialUrl: `${baseUrl}/app?account=alice`,
      },
    });
    const aliceText = getTextContent(aliceRes);
    assert.match(aliceText, /Session: alice/);
    assert.match(aliceText, /Account: alice/);

    const bobRes = await client.callTool({
      name: "browser_session_create",
      arguments: {
        sessionId: "bob",
        label: "Customer",
        initialUrl: `${baseUrl}/app?account=bob`,
        setActive: false,
      },
    });
    const bobText = getTextContent(bobRes);
    assert.match(bobText, /Session: bob/);
    assert.match(bobText, /Account: bob/);

    // Verify list shows both sessions with alice active
    const listRes = await client.callTool({ name: "browser_session_list", arguments: {} });
    const listText = getTextContent(listRes);
    assert.match(listText, /\* \[ACTIVE\] alice/);
    assert.match(listText, /- bob/);

    // Interact with bob explicitly while alice remains active
    const bobInputRef = findRefForRole(bobText, "textbox");
    const bobBtnRef = findRefForRole(bobText, "button");
    assert.ok(bobInputRef && bobBtnRef, "Expected textbox and button refs in bob snapshot");

    await client.callTool({
      name: "browser_type",
      arguments: { sessionId: "bob", ref: bobInputRef, text: "Hello from Bob" },
    });
    const bobAfterClick = await client.callTool({
      name: "browser_click",
      arguments: { sessionId: "bob", ref: bobBtnRef },
    });
    assert.match(getTextContent(bobAfterClick), /Hello from Bob/);

    // Verify alice remained untouched ("idle") by calling browser_evaluate without sessionId (uses active 'alice')
    const aliceStatus = await client.callTool({
      name: "browser_evaluate",
      arguments: { function: "() => document.getElementById('status').textContent" },
    });
    assert.match(getTextContent(aliceStatus), /idle/);

    // Verify bob's console message was captured only in bob's session
    const bobConsole = await client.callTool({
      name: "browser_console_messages",
      arguments: { sessionId: "bob" },
    });
    assert.match(getTextContent(bobConsole), /sent from bob/);

    const aliceConsole = await client.callTool({
      name: "browser_console_messages",
      arguments: { sessionId: "alice" },
    });
    assert.match(getTextContent(aliceConsole), /No console messages/);

    // Take screenshot of bob
    const shotRes = await client.callTool({
      name: "browser_take_screenshot",
      arguments: { sessionId: "bob" },
    });
    const hasImage = (shotRes.content as Array<{ type: string }>).some((c) => c.type === "image");
    assert.ok(hasImage, "Expected image content in screenshot response");

    // Close all sessions cleanly
    const closeAllRes = await client.callTool({
      name: "browser_session_close",
      arguments: { all: true },
    });
    assert.match(getTextContent(closeAllRes), /Closed all browser sessions \(2 closed\)/);
  } finally {
    await client.close();
  }
});

function getTextContent(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content
    .filter((item) => item.type === "text" && typeof item.text === "string")
    .map((item) => item.text!)
    .join("\n");
}

function findRefForRole(snapshotText: string, role: string): string | undefined {
  for (const line of snapshotText.split("\n")) {
    if (line.includes(`- ${role}`) && line.includes("[ref=")) {
      const match = line.match(/\[ref=([^\]]+)\]/);
      if (match) {
        return match[1];
      }
    }
  }
  return undefined;
}
