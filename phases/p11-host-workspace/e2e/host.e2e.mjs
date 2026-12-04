// Phase 11 browser check: drives the real web app in real Chromium against a real orchestrator, a real
// sandbox (gVisor container) and the real streaming server. It is started by phases/p11-host-workspace/verify.sh,
// which provides the stack and the environment below.
//
//   P11_WEB_URL         the web app's origin, exactly as the orchestrator's WEB_BASE_URL has it (http://localhost:5173)
//   P11_ORCH_URL        the orchestrator's API (http://127.0.0.1:4100)
//   P11_USER, P11_PASSWORD   an account the orchestrator accepts
//   P11_PREVIEW_CHECK   "0" skips the preview-through-proxy checks (default "1")
//   P11_SHOTS_DIR       where failure screenshots go (default: a temp directory)
//   P11_MONACO_DIR      optional: a local copy of monaco-editor's `min` directory. The editor is normally loaded
//                       from jsDelivr; with this set, those requests are answered from disk (offline machines).
//   P11_CHROMIUM_PATH   optional: use this Chromium instead of the one `playwright install` fetched
//   P11_HEADED=1        show the browser window
import { chromium } from "playwright";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const WEB_URL = process.env.P11_WEB_URL ?? "http://localhost:5173";
const ORCH_URL = process.env.P11_ORCH_URL ?? "http://127.0.0.1:4100";
const USER = process.env.P11_USER ?? "alice";
const PASSWORD = process.env.P11_PASSWORD ?? "";
const PREVIEW_CHECK = (process.env.P11_PREVIEW_CHECK ?? "1") !== "0";
const SHOTS_DIR = process.env.P11_SHOTS_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), "p11-e2e-"));
const MONACO_DIR = process.env.P11_MONACO_DIR ?? "";
const CHROMIUM_PATH = process.env.P11_CHROMIUM_PATH ?? "";
const HEADED = process.env.P11_HEADED === "1";

if (!PASSWORD) {
  console.error("  FAIL: P11_PASSWORD is required");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(label, fn, timeoutMs = 15_000, everyMs = 100) {
  const t0 = Date.now();
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
      last = undefined;
    } catch (e) {
      last = e;
    }
    if (Date.now() - t0 > timeoutMs) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for: ${label}${last ? ` (last error: ${last.message})` : ""}`);
    }
    await sleep(everyMs);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Orchestrator / agent helpers (used to check what really happened on the sandbox's disk)
// ---------------------------------------------------------------------------------------------------------
let token = "";
async function login() {
  const res = await fetch(`${ORCH_URL}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: USER, password: PASSWORD }),
  });
  assert.equal(res.status, 200, `API login failed with HTTP ${res.status}`);
  token = (await res.json()).token;
}
const api = (p, init = {}) => fetch(`${ORCH_URL}${p}`, { ...init, headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}` } });
async function sandboxView(id) {
  const res = await api(`/api/sessions/${id}`);
  assert.equal(res.status, 200, `GET /api/sessions/${id} -> HTTP ${res.status}`);
  return res.json();
}
let agentUrl = "";
const diskFile = async (p) => {
  const res = await fetch(`${agentUrl}/fs/file?path=${encodeURIComponent(p)}`);
  return res.status === 200 ? (await res.json()).content : undefined;
};
const waitDisk = (p, expected, ms = 8000) =>
  until(`${p} on disk to equal ${JSON.stringify(expected)}`, async () => (await diskFile(p)) === expected, ms);
// GET through the sandbox proxy the way a browser would, without needing DNS for <id>.localhost.
function proxyGet(urlString) {
  const u = new URL(urlString);
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: u.port || 80, path: "/", headers: { host: u.host } }, (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode, body }));
      })
      .on("error", reject);
  });
}

// ---------------------------------------------------------------------------------------------------------
// Browser
// ---------------------------------------------------------------------------------------------------------
const browser = await chromium.launch({
  headless: !HEADED,
  ...(CHROMIUM_PATH ? { executablePath: CHROMIUM_PATH } : {}),
});
const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(20_000);

const pageErrors = [];
const consoleErrors = [];
page.on("pageerror", (e) => pageErrors.push(String(e)));
page.on("console", (m) => {
  if (m.type() === "error") consoleErrors.push(m.text());
});

if (MONACO_DIR) {
  const types = { ".js": "application/javascript", ".css": "text/css", ".ttf": "font/ttf", ".json": "application/json", ".svg": "image/svg+xml" };
  await context.route(/^https:\/\/cdn\.jsdelivr\.net\/npm\/monaco-editor@[^/]+\/min\/(.+?)(\?.*)?$/, (route) => {
    const rel = new URL(route.request().url()).pathname.replace(/^\/npm\/monaco-editor@[^/]+\/min\//, "");
    const file = path.join(MONACO_DIR, rel);
    if (!file.startsWith(path.resolve(MONACO_DIR)) || !fs.existsSync(file)) return route.fulfill({ status: 404, body: "not found" });
    return route.fulfill({ status: 200, contentType: types[path.extname(file)] ?? "application/octet-stream", body: fs.readFileSync(file) });
  });
}

// Every window.prompt / window.confirm the app opens must be answered by the test: queue the answer first.
const dialogs = [];
const unexpectedDialogs = [];
page.on("dialog", async (d) => {
  // An empty string is a valid answer (a confirm needs none), so test the queue, not the value.
  if (dialogs.length === 0) {
    unexpectedDialogs.push(`${d.type()}: ${d.message()}`);
    await d.dismiss();
    return;
  }
  await d.accept(dialogs.shift());
});
const answerNextDialogWith = (text = "") => dialogs.push(text);

// --- small UI helpers ------------------------------------------------------------------------------------
const editorValue = () => page.evaluate(() => globalThis.monaco?.editor?.getEditors?.()[0]?.getValue());
const editorCount = () => page.evaluate(() => globalThis.monaco?.editor?.getEditors?.().length ?? 0);
const terminalText = () =>
  page.evaluate(() => [...document.querySelectorAll(".xterm-rows")].map((e) => e.textContent ?? "").join("\n").replace(/\u00a0/g, " "));
async function typeInTerminal(command) {
  await page.locator(".xterm").first().click();
  await page.keyboard.type(command, { delay: 8 });
  await page.keyboard.press("Enter");
}
async function createFileInTree(name) {
  answerNextDialogWith(name);
  await page.getByRole("button", { name: "+ File", exact: true }).click();
  await until(`${name} in the tree`, async () => (await diskFile(name)) !== undefined && (await page.getByText(name, { exact: false }).count()) > 0);
}
async function openFile(name) {
  await page.getByText(name, { exact: false }).first().click();
  await until(`${name} open in the editor`, async () => (await editorCount()) === 1 && (await page.getByText(name, { exact: true }).count()) > 0);
}
async function typeInEditor(text) {
  await page.locator(".monaco-editor .view-lines").first().click();
  await page.keyboard.insertText(text); // inserts text without key events, so Monaco's auto-closing brackets/quotes cannot alter it
}
const statusText = () => page.locator("text=/^(Saved|Saving\\.\\.\\.|Unsaved changes|Loading\\.\\.\\.|Could not load|Save failed.*)$/").first().textContent();

let sandboxId = "";
let failed = false;
let reported = false; // true once a failing step has printed its own details
async function step(name, fn) {
  try {
    await fn();
    console.log(`  PASS: ${name}`);
  } catch (e) {
    failed = true;
    reported = true;
    const shot = path.join(SHOTS_DIR, `fail-${name.replace(/[^\w]+/g, "-").slice(0, 60)}.png`);
    await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
    console.log(`  FAIL: ${name}\n        ${String(e.stack ?? e).split("\n").slice(0, 6).join("\n        ")}`);
    console.log(`        screenshot: ${shot}`);
    throw e;
  }
}

try {
  await login();

  await step("sign in and start a session", async () => {
    await page.goto(`${WEB_URL}/host`);
    await page.locator('input[name="username"]').fill(USER);
    await page.locator('input[name="password"]').fill(PASSWORD);
    await page.locator('button[type="submit"]').click();
    await page.getByPlaceholder("Session topic").fill("Phase 11 browser check");
    await page.getByRole("button", { name: "Create session", exact: true }).click(); // the sandbox is created here; this can take a while
    await page.getByText("Files", { exact: true }).waitFor({ timeout: 120_000 });
    // The join code is always visible in the top bar; the full invite panel is a dropdown.
    const code = (await page.getByText(/^Join code/).first().textContent())?.replace(/^Join code\s*/, "").trim() ?? "";
    assert.match(code, /^[A-Z0-9]{4,}$/, `no join code in the top bar (read ${JSON.stringify(code)})`);
    await page.getByRole("button", { name: "Share", exact: true }).click();
    const link = page.locator('input[value*="/viewer?code="]');
    await link.waitFor();
    assert.ok((await link.inputValue()).endsWith(`/viewer?code=${code}`), "the viewer link should carry the same code");
    await page.getByRole("button", { name: "Hide share link", exact: true }).click();
    await link.waitFor({ state: "hidden" });
    sandboxId = new URL(page.url()).searchParams.get("session") ?? "";
    assert.match(sandboxId, /^[A-Za-z0-9_-]+$/, "the address should carry ?session=<sandbox id> after creating");
    const view = await sandboxView(sandboxId);
    agentUrl = view.agentUrl;
    assert.ok(agentUrl, "the orchestrator returned no agentUrl");
  });

  await step("layout fits the window (file tree, editor area, terminal, no page scrollbars)", async () => {
    await page.locator(".xterm").first().waitFor();
    const m = await page.evaluate(() => {
      const box = (el) => (el ? el.getBoundingClientRect().toJSON() : null);
      const files = [...document.querySelectorAll("span")].find((s) => s.textContent === "Files");
      const sidebar = files?.parentElement?.parentElement; // the grid cell that holds the tree
      const placeholder = [...document.querySelectorAll("div")].find((d) => d.textContent === "Select a file to begin editing.");
      return {
        sidebar: box(sidebar),
        editorArea: box(placeholder?.parentElement?.parentElement),
        terminal: box(document.querySelector(".xterm")),
        rows: document.querySelectorAll(".xterm-rows > div").length,
        scrollW: document.documentElement.scrollWidth, scrollH: document.documentElement.scrollHeight,
        innerW: window.innerWidth, innerH: window.innerHeight,
      };
    });
    assert.ok(m.sidebar && m.sidebar.width >= 200 && m.sidebar.width <= 280, `file tree width ${m.sidebar?.width}`);
    assert.ok(m.editorArea && m.editorArea.width > 600 && m.editorArea.height > 200, `editor area ${JSON.stringify(m.editorArea)}`);
    assert.ok(m.terminal && m.terminal.width > 600 && m.terminal.height > 100, `terminal ${JSON.stringify(m.terminal)}`);
    assert.ok(m.terminal.bottom <= m.innerH + 1, `terminal runs off the bottom of the window (${m.terminal.bottom} > ${m.innerH})`);
    assert.ok(m.rows >= 5, `terminal shows only ${m.rows} rows`);
    assert.ok(m.scrollW <= m.innerW && m.scrollH <= m.innerH, `page scrolls: ${m.scrollW}x${m.scrollH} in ${m.innerW}x${m.innerH}`);
  });

  await step("terminal runs a real command in the sandbox", async () => {
    await until("shell prompt", async () => /Connected/.test(await terminalText()), 30_000);
    await sleep(500);
    await typeInTerminal("echo p11-$((6*7))");
    await until("command output", async () => /p11-42/.test(await terminalText()), 15_000); // the typed text has $((6*7)), so p11-42 can only be the output
  });

  await step("create, open, edit and autosave a file", async () => {
    await createFileInTree("hello.js");
    await openFile("hello.js");
    await until("editor shows 'Saved'", async () => (await statusText()) === "Saved");
    await typeInEditor('console.log("p11-edited");');
    await waitDisk("hello.js", 'console.log("p11-edited");');
    await until("status returns to Saved", async () => (await statusText()) === "Saved");
  });

  await step("switching files loads each file's own text", async () => {
    await createFileInTree("one.js");
    await openFile("one.js");
    await typeInEditor("ONE-CONTENT");
    await waitDisk("one.js", "ONE-CONTENT");
    await createFileInTree("two.js");
    await openFile("two.js");
    await typeInEditor("TWO-CONTENT");
    await waitDisk("two.js", "TWO-CONTENT");
    await openFile("one.js");
    await until("one.js text in the editor", async () => (await editorValue()) === "ONE-CONTENT");
    await openFile("two.js");
    await until("two.js text in the editor", async () => (await editorValue()) === "TWO-CONTENT");
  });

  await step("Ctrl+Z right after opening a file does not bring back another file's text", async () => {
    // two.js was just opened; the editor was created with its text, so there is nothing to undo.
    await page.locator(".monaco-editor .view-lines").first().click();
    await page.keyboard.press("ControlOrMeta+z");
    await sleep(1800); // longer than the autosave delay: a bad undo would have been written by now
    assert.equal(await editorValue(), "TWO-CONTENT", "undo changed the freshly opened file");
    assert.equal(await diskFile("two.js"), "TWO-CONTENT", "undo overwrote two.js on disk");
    assert.equal(await diskFile("one.js"), "ONE-CONTENT", "one.js was touched");
  });

  await step("Ctrl+S in the second file saves into that file, not the first", async () => {
    await typeInEditor("+MORE");
    await page.keyboard.press("ControlOrMeta+s");
    await waitDisk("two.js", "TWO-CONTENT+MORE", 3000);
    assert.equal(await diskFile("one.js"), "ONE-CONTENT", "Ctrl+S wrote into the file that was opened first");
    await until("status Saved", async () => (await statusText()) === "Saved");
  });

  await step("a change made from the terminal shows up in the open editor", async () => {
    await typeInTerminal("echo FROM-TERMINAL >> two.js");
    await until("editor adopts the terminal's change", async () => /FROM-TERMINAL/.test((await editorValue()) ?? ""), 10_000);
    await until("status Saved", async () => (await statusText()) === "Saved");
    assert.equal(await page.getByText(/changed on disk while you were editing/).count(), 0, "a clean editor must not show the conflict notice");
    assert.match((await diskFile("two.js")) ?? "", /FROM-TERMINAL/);
  });

  if (PREVIEW_CHECK) {
    await step("a web server in the sandbox is reachable through the preview URL, here and in the Preview tab", async () => {
      const { previewUrl } = await sandboxView(sandboxId);
      await typeInTerminal(`node -e 'require("http").createServer((q,r)=>r.end("P11_PREVIEW_OK")).listen(8080)' &`);
      await until("preview served through the proxy", async () => {
        const r = await proxyGet(previewUrl);
        return r.status === 200 && r.body.includes("P11_PREVIEW_OK");
      }, 25_000, 500);
      await page.getByRole("button", { name: "Preview", exact: true }).click();
      await page.getByRole("button", { name: "Show here", exact: true }).click();
      const frame = page.frameLocator('iframe[title="Sandbox preview"]');
      await frame.locator("body").getByText("P11_PREVIEW_OK").waitFor({ timeout: 20_000 });
      await page.getByRole("button", { name: "Terminal", exact: true }).click();
      // xterm repaints its rows a moment after its tab becomes visible again, so wait for them. If the terminal had been
      // remounted while hidden, the earlier output would never come back.
      await until("the shell's earlier output after returning to the Terminal tab", async () => /p11-42/.test(await terminalText()), 5000);
    });
  }

  await step("Restart terminal opens a fresh shell", async () => {
    await page.getByRole("button", { name: "Restart terminal", exact: true }).click();
    await until("old output gone", async () => !/p11-42/.test(await terminalText()));
    await until("new shell connected", async () => /Connected/.test(await terminalText()), 30_000);
    await sleep(500);
    await typeInTerminal("echo again-$((1+1))");
    await until("new shell works", async () => /again-2/.test(await terminalText()), 15_000);
  });

  await step("Go live", async () => {
    await page.getByRole("button", { name: "Go live", exact: true }).click();
    await until("state shows live and the button is disabled", async () =>
      (await page.getByText("live", { exact: true }).count()) > 0 && (await page.getByRole("button", { name: "Go live", exact: true }).isDisabled()));
  });

  await step("refreshing the page returns to the same sandbox with its files", async () => {
    await page.reload();
    await page.getByText(`Using sandbox ${sandboxId}.`).waitFor({ timeout: 30_000 });
    await page.getByPlaceholder("Session topic").fill("After refresh");
    await page.getByRole("button", { name: "Create session", exact: true }).click();
    await page.getByText("Files", { exact: true }).waitFor({ timeout: 60_000 });
    await openFile("one.js");
    await until("one.js survived", async () => (await editorValue()) === "ONE-CONTENT");
    const listed = await (await api("/api/sessions")).json();
    assert.equal(listed.sessions.length, 1, `expected the one sandbox, the orchestrator lists ${listed.sessions.length}`);
  });

  await step("End session deletes the sandbox", async () => {
    answerNextDialogWith();
    await page.getByRole("button", { name: "End session", exact: true }).click();
    await page.getByText("This session has ended.").waitFor();
    await until("orchestrator no longer knows the sandbox", async () => (await api(`/api/sessions/${sandboxId}`)).status === 404, 30_000, 500);
    assert.ok(!new URL(page.url()).searchParams.has("session"), "?session= should be dropped from the address");
    sandboxId = "";
  });

  await step("no uncaught browser errors and no unexpected dialogs", async () => {
    assert.deepEqual(pageErrors, [], `uncaught errors in the page:\n${pageErrors.join("\n")}`);
    assert.deepEqual(unexpectedDialogs, [], `dialogs nobody answered:\n${unexpectedDialogs.join("\n")}`);
    if (consoleErrors.length > 0) {
      console.log(`  NOTE: ${consoleErrors.length} console error(s) were logged (not a failure):`);
      for (const line of [...new Set(consoleErrors)].slice(0, 8)) console.log(`        ${line.slice(0, 200)}`);
    }
  });
} catch (e) {
  // A failing step has already printed its details. Anything else (for example the API login before the first
  // step) must still fail the run, loudly.
  if (!reported) {
    failed = true;
    console.log(`  FAIL: ${String(e.stack ?? e).split("\n").slice(0, 8).join("\n        ")}`);
  }
} finally {
  if (sandboxId) {
    // Leave nothing behind when a step failed half-way.
    await api(`/api/sessions/${sandboxId}`, { method: "DELETE" }).catch(() => {});
  }
  await browser.close().catch(() => {});
}
process.exit(failed ? 1 : 0);