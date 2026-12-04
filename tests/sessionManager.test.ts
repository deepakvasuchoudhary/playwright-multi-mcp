import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { SessionManager } from "../src/sessionManager.js";
import type { ServerConfig } from "../src/types.js";

const BASE_CONFIG: ServerConfig = {
  defaultBrowser: "chromium",
  headless: true,
  defaultViewport: { width: 1280, height: 720 },
  transport: "stdio",
  host: "127.0.0.1",
  port: 0,
  autoSnapshotOnAction: true,
};

let server: http.Server;
let baseUrl: string;

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/login") {
      const user = url.searchParams.get("user") ?? "guest";
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": `session_user=${encodeURIComponent(user)}; Path=/`,
      });
      res.end(`<!doctype html><html><head><title>Logged In: ${user}</title></head><body><h1>Welcome ${user}</h1></body></html>`);
      return;
    }

    if (url.pathname === "/whoami") {
      const cookie = req.headers.cookie ?? "";
      const match = cookie.match(/session_user=([^;]+)/);
      const user = match ? decodeURIComponent(match[1]) : "anonymous";
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html><html><head><title>WhoAmI</title></head><body><p id="who">${user}</p><button onclick="console.log('clicked by ${user}')">Ping</button></body></html>`);
      return;
    }

    if (url.pathname === "/form") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<!doctype html>
        <html>
          <head><title>Form Page</title></head>
          <body>
            <label for="name">Name</label>
            <input id="name" type="text" aria-label="Name" />
            <button type="button" onclick="document.getElementById('out').textContent = document.getElementById('name').value">Submit</button>
            <p id="out"></p>
          </body>
        </html>`);
      return;
    }

    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><html><head><title>Home</title></head><body><a href="/form">Go Form</a></body></html>`);
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind test HTTP server");
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

test("isolates multiple browser sessions concurrently and resolves hybrid sessionId", async () => {
  const manager = new SessionManager(BASE_CONFIG);
  try {
    const s1 = await manager.createSession({
      sessionId: "buyer",
      label: "Buyer account",
      initialUrl: `${baseUrl}/login?user=alice`,
    });
    const s2 = await manager.createSession({
      sessionId: "seller",
      label: "Seller account",
      initialUrl: `${baseUrl}/login?user=bob`,
      setActive: false,
    });

    assert.equal(manager.getActiveSessionId(), "buyer");
    assert.notEqual(s1, s2);

    // Hybrid resolution: omitted sessionId resolves to active ('buyer'), explicit targets 'seller'
    const resolvedActive = await manager.resolveSession();
    assert.equal(resolvedActive.sessionId, "buyer");
    const resolvedSeller = await manager.resolveSession("seller");
    assert.equal(resolvedSeller.sessionId, "seller");

    // Verify independent cookies/session state concurrently
    await Promise.all([
      s1.runExclusive(async () => {
        const page = await s1.ensureActivePage();
        await page.goto(`${baseUrl}/whoami`);
        const text = await page.locator("#who").textContent();
        assert.equal(text, "alice");
      }),
      s2.runExclusive(async () => {
        const page = await s2.ensureActivePage();
        await page.goto(`${baseUrl}/whoami`);
        const text = await page.locator("#who").textContent();
        assert.equal(text, "bob");
      }),
    ]);

    // Switch active session
    manager.switchSession("seller");
    assert.equal(manager.getActiveSessionId(), "seller");

    const summaries = await manager.listSessions();
    assert.equal(summaries.length, 2);
    assert.equal(summaries.find((s) => s.sessionId === "seller")?.isActive, true);

    // Duplicate sessionId rejected
    await assert.rejects(() => manager.createSession({ sessionId: "buyer" }), /already exists/i);
    // Missing explicit sessionId rejected
    await assert.rejects(() => manager.resolveSession("does-not-exist"), /not found/i);

    // Close active session promotes remaining session
    const closed = await manager.closeSession("seller");
    assert.equal(closed.closedSessionId, "seller");
    assert.equal(closed.remainingCount, 1);
    assert.equal(closed.activeSessionId, "buyer");
  } finally {
    await manager.closeAll();
  }
});

test("auto-creates default session when omitted, supports tabs and snapshot ref resolution", async () => {
  const manager = new SessionManager(BASE_CONFIG);
  try {
    const session = await manager.resolveSession();
    assert.equal(session.sessionId, "session-1");

    await session.runExclusive(async () => {
      const page = await session.ensureActivePage();
      await page.goto(`${baseUrl}/form`);

      const snap = await session.capturePageSnapshot();
      assert.match(snap.snapshot, /ref=/);

      // Find textbox and button refs from snapshot
      const textboxRef = findRefForRole(snap.snapshot, "textbox");
      const buttonRef = findRefForRole(snap.snapshot, "button");
      assert.ok(textboxRef, "Expected textbox ref in snapshot");
      assert.ok(buttonRef, "Expected button ref in snapshot");

      await session.resolveRef(textboxRef).fill("Multi-Browser");
      await session.resolveRef(buttonRef).click();

      const outText = await page.locator("#out").textContent();
      assert.equal(outText, "Multi-Browser");

      // Tab operations
      await session.newTab(`${baseUrl}/`);
      const tabs = await session.listTabs();
      assert.equal(tabs.length, 2);
      assert.equal(tabs[1].isActive, true);

      await session.selectTab(0);
      const tabsAfterSelect = await session.listTabs();
      assert.equal(tabsAfterSelect[0].isActive, true);

      await session.closeTab(1);
      const tabsAfterClose = await session.listTabs();
      assert.equal(tabsAfterClose.length, 1);
    });
  } finally {
    await manager.closeAll();
  }
});

test("supports persistent userDataDir profiles across session restarts", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pw-multi-profile-"));
  const manager = new SessionManager(BASE_CONFIG);
  try {
    const first = await manager.createSession({
      sessionId: "persistent-1",
      userDataDir: tmpDir,
      initialUrl: `${baseUrl}/`,
    });
    await first.runExclusive(async () => {
      const page = await first.ensureActivePage();
      await page.evaluate(() => localStorage.setItem("token", "persisted-xyz"));
    });
    await manager.closeSession("persistent-1");

    const second = await manager.createSession({
      sessionId: "persistent-2",
      userDataDir: tmpDir,
      viewport: null,
      initialUrl: `${baseUrl}/`,
    });
    await second.runExclusive(async () => {
      const page = await second.ensureActivePage();
      assert.equal(page.viewportSize(), null);
      const val = await page.evaluate(() => localStorage.getItem("token"));
      assert.equal(val, "persisted-xyz");
    });
  } finally {
    await manager.closeAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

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
