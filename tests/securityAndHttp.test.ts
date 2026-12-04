import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parseArgs } from "../src/cli.js";
import { runPageAudit } from "../src/devtools/pageAudit.js";
import { startHttp } from "../src/httpServer.js";
import { isPrivateOrReservedIp, resolveSafePath, validateNavigationUrl, type SecurityPolicy } from "../src/security.js";
import { SessionManager } from "../src/sessionManager.js";
import type { ServerConfig } from "../src/types.js";

test("CLI parseArgs validates required values, quotas, and HTTP non-loopback auth policy", () => {
  assert.throws(() => parseArgs(["--port"]), /requires a value/);
  assert.throws(() => parseArgs(["--channel", "--headed"]), /requires a value/);
  assert.throws(() => parseArgs(["--browser", "opera"]), /Invalid --browser/);
  assert.throws(() => parseArgs(["--viewport-size", "0x720"]), /Invalid --viewport-size/);

  // Non-loopback HTTP requires auth token by default
  assert.throws(() => parseArgs(["--port", "8931", "--host", "0.0.0.0"]), /Refusing to bind HTTP server/);

  const httpCfg = parseArgs([
    "--port",
    "8931",
    "--host",
    "0.0.0.0",
    "--auth-token",
    "secret-123",
    "--max-sessions",
    "4",
    "--max-tabs",
    "6",
  ]);
  assert.equal(httpCfg.transport, "http");
  assert.equal(httpCfg.allowRunCode, false);
  assert.equal(httpCfg.security?.blockPrivateNetworks, true);
  assert.equal(httpCfg.maxSessions, 4);
  assert.equal(httpCfg.maxTabsPerSession, 6);

  const stdioCfg = parseArgs([]);
  assert.equal(stdioCfg.transport, "stdio");
  assert.equal(stdioCfg.allowRunCode, true);
  assert.equal(stdioCfg.security?.blockPrivateNetworks, false);
});

test("Security policy enforces symlink-safe path confinement and SSRF/metadata blocking", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pw-sec-root-"));
  const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "pw-sec-out-"));
  try {
    const policy: SecurityPolicy = {
      allowedRoots: [tmpRoot],
      allowFileUrls: false,
      blockPrivateNetworks: true,
    };

    const okPath = await resolveSafePath(path.join(tmpRoot, "nested", "trace.json"), policy);
    assert.ok(okPath.endsWith(path.join("nested", "trace.json")));

    await assert.rejects(() => resolveSafePath(path.join(outsideDir, "secret.txt"), policy), /Access denied/);
    await assert.rejects(() => resolveSafePath(path.join(tmpRoot, "..", "etc", "passwd"), policy), /Access denied/);

    // Symlink escape inside allowed root pointing outside must be blocked
    const linkPath = path.join(tmpRoot, "escape-link");
    await fs.symlink(outsideDir, linkPath);
    await assert.rejects(() => resolveSafePath(path.join(linkPath, "pwn.txt"), policy), /Access denied/);

    // URL validation
    await assert.rejects(() => validateNavigationUrl("file:///etc/passwd", policy), /file:\/\/ URLs are blocked/);
    await assert.rejects(() => validateNavigationUrl("http://169.254.169.254/latest/meta-data/", policy), /metadata/);
    await assert.rejects(() => validateNavigationUrl("http://[::ffff:169.254.169.254]/", policy), /metadata/);
    await assert.rejects(() => validateNavigationUrl("http://127.0.0.1:8080/", policy), /Private or reserved IP/);
    await assert.rejects(() => validateNavigationUrl("http://localhost:3000/", policy), /Local hostname/);

    assert.equal(isPrivateOrReservedIp("10.0.0.5"), true);
    assert.equal(isPrivateOrReservedIp("172.16.5.1"), true);
    assert.equal(isPrivateOrReservedIp("192.168.1.10"), true);
    assert.equal(isPrivateOrReservedIp("::ffff:127.0.0.1"), true);
    assert.equal(isPrivateOrReservedIp("8.8.8.8"), false);

    // Public DNS mocked lookup allowed, private DNS mocked lookup blocked
    const parsedPublic = await validateNavigationUrl("https://example.com/", policy, (async () => [
      { address: "93.184.216.34", family: 4 },
    ]) as unknown as typeof import("node:dns/promises").lookup);
    assert.equal(parsedPublic.hostname, "example.com");

    await assert.rejects(
      () =>
        validateNavigationUrl("https://rebind.test/", policy, (async () => [
          { address: "192.168.0.10", family: 4 },
        ]) as unknown as typeof import("node:dns/promises").lookup),
      /private or blocked IP/,
    );
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  }
});

test("HTTP transport enforces auth, Host/Origin checks, Content-Type, MCP lifecycle, and port conflict handling", async () => {
  const cfg = parseArgs(["--port", "0", "--host", "127.0.0.1", "--auth-token", "top-secret-token"]);
  const manager = new SessionManager(cfg);
  const handle = await startHttp(manager, cfg);
  const baseUrl = `http://127.0.0.1:${handle.port}`;

  try {
    // Health endpoint returns ok without leaking session counts
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true });

    // Unauthorized without bearer token
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(unauthRes.status, 401);

    // Bad Origin rejected (DNS rebinding / CSRF defense)
    const badOriginRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer top-secret-token",
        origin: "https://evil.example.com",
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(badOriginRes.status, 403);

    // Wrong Content-Type rejected
    const badCtRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer top-secret-token",
        "content-type": "text/plain",
      },
      body: "hello",
    });
    assert.equal(badCtRes.status, 415);

    // Malformed JSON rejected with 400
    const badJsonRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer top-secret-token",
        "content-type": "application/json",
      },
      body: "{bad-json",
    });
    assert.equal(badJsonRes.status, 400);

    // Initialize MCP session over HTTP & confirm browser_run_code is disabled
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer top-secret-token",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "http-test", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const mcpSessionId = initRes.headers.get("mcp-session-id");
    assert.ok(mcpSessionId, "Expected mcp-session-id response header");

    const listToolsRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: "Bearer top-secret-token",
        "mcp-session-id": mcpSessionId,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    assert.equal(listToolsRes.status, 200);
    const listBodyText = await listToolsRes.text();
    assert.ok(!listBodyText.includes('"browser_run_code"'), "browser_run_code must be disabled by default in HTTP mode");

    // EADDRINUSE rejects cleanly instead of crashing the process
    const conflictCfg = parseArgs(["--port", String(handle.port), "--host", "127.0.0.1", "--auth-token", "x"]);
    await assert.rejects(() => startHttp(manager, conflictCfg), /EADDRINUSE/);
  } finally {
    await handle.close();
    await manager.closeAll();
  }
});

test("SessionManager prevents duplicate-create races, enforces quotas, cleans up browser on external context close, and preserves emulation", async () => {
  const config: ServerConfig = {
    defaultBrowser: "chromium",
    headless: true,
    defaultViewport: { width: 1280, height: 720 },
    transport: "stdio",
    host: "127.0.0.1",
    port: 0,
    autoSnapshotOnAction: true,
    maxSessions: 2,
    maxTabsPerSession: 2,
  };
  const manager = new SessionManager(config);

  try {
    // Parallel createSession with same sessionId: 1 succeeds, 1 rejects, no leaked session
    const results = await Promise.allSettled([
      manager.createSession({ sessionId: "race-id" }),
      manager.createSession({ sessionId: "race-id" }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal((await manager.listSessions()).length, 1);

    const s1 = (fulfilled[0] as PromiseFulfilledResult<Awaited<ReturnType<SessionManager["createSession"]>>>).value;

    // Tab quota enforcement (1 initial tab + 1 new tab = 2 max; 3rd rejects)
    await s1.runExclusive(async () => {
      await s1.newTab();
      await assert.rejects(() => s1.newTab(), /Maximum open tabs/);
    });

    // Preserving emulation state across runPageAudit
    await s1.runExclusive(async () => {
      const page = await s1.ensureActivePage();
      await page.setContent("<!doctype html><html lang='en'><head><title>T</title></head><body><h1>Hi</h1></body></html>");
      await page.emulateMedia({ colorScheme: "dark" });
      s1.mergeEmulationState({ colorScheme: "dark" });

      const report = await runPageAudit(s1, { mode: "snapshot", device: "desktop", throttling: false });
      assert.equal(report.metrics["total-blocking-time"].numericValue, null);
      const isDark = await page.evaluate(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
      assert.equal(isDark, true);
    });

    // Session quota enforcement
    const s2 = await manager.createSession({ sessionId: "second" });
    await assert.rejects(() => manager.createSession({ sessionId: "third" }), /Maximum concurrent browser sessions/);

    // External context.close() must also close underlying Browser so no process leaks
    const s2Browser = s2.getBrowser();
    assert.ok(s2Browser && s2Browser.isConnected());
    await s2.getContext().close();
    // Wait a microtask/tick for close listener to trigger browser.close()
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(s2.isClosed(), true);
    assert.equal(s2Browser.isConnected(), false);
  } finally {
    await manager.closeAll();
  }
});

test("SessionManager.resolveSession shares single auto-created default session under concurrent cold-start calls", async () => {
  const manager = new SessionManager({
    defaultBrowser: "chromium",
    headless: true,
    defaultViewport: { width: 1280, height: 720 },
    transport: "stdio",
    host: "127.0.0.1",
    port: 0,
    autoSnapshotOnAction: true,
  });

  try {
    const [a, b, c] = await Promise.all([
      manager.resolveSession(),
      manager.resolveSession(),
      manager.resolveSession(),
    ]);
    assert.equal(a, b);
    assert.equal(b, c);
    assert.equal((await manager.listSessions()).length, 1);
  } finally {
    await manager.closeAll();
  }
});
