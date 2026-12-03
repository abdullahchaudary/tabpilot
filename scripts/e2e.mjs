// End-to-end flight test: real Chromium + the real extension + the real daemon, driven through the stdio shim
// exactly like Claude Code would. Needs a Chromium that still accepts --load-extension (Chrome for Testing,
// Playwright's chromium, or plain Chromium; branded Google Chrome 137+ dropped the flag).
//
//   CHROME=/path/to/chrome npm run e2e
//
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir, homedir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";

const root = resolve(import.meta.dirname, "..");
const cli = join(root, "dist/cli.js");
const extDir = join(root, "extension");
const EXT_ID = "bhfdplcnlbphflpcffgabmdmnckndojf";
const PORT = 7391;
// E2E_LAN=<ip> runs the whole flight over a non-loopback address, in LAN mode.
const LAN = process.env.E2E_LAN;
const PAGE_PORT = 7392;
const CDP_PORT = 7393;

function findChrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const pw = join(homedir(), ".cache/ms-playwright");
  if (existsSync(pw)) {
    const dirs = readdirSync(pw).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse();
    for (const d of dirs) {
      const p = join(pw, d, "chrome-linux64/chrome");
      if (existsSync(p)) return p;
    }
  }
  for (const p of ["/usr/bin/chromium", "/usr/bin/chromium-browser"]) if (existsSync(p)) return p;
  throw new Error("No Chromium found. Set CHROME=/path/to/chromium");
}

for (const port of [PORT, PAGE_PORT, CDP_PORT]) {
  const busy = await fetch(`http://127.0.0.1:${port}/`).then(() => true, (e) => e?.cause?.code !== "ECONNREFUSED");
  if (busy) {
    console.error(`✗ port ${port} is already in use (leftover from a crashed run?). Free it and try again.`);
    process.exit(1);
  }
}

const home = mkdtempSync(join(tmpdir(), "tabpilot-e2e-"));
const env = { ...process.env, TABPILOT_HOME: home, TABPILOT_PORT: String(PORT) };
const cleanup = [];
// If we get killed (timeout, Ctrl+C), still tear everything down so the next run starts clean.
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, async () => {
    for (const fn of cleanup.reverse()) await Promise.resolve(fn()).catch(() => {});
    try {
      execFileSync(process.execPath, [cli, "stop"], { env, stdio: "ignore" });
    } catch {}
    process.exit(130);
  });
}
let failures = 0;

function check(name, cond, detail = "") {
  console.log(`${cond ? "  ✓" : "  ✗"} ${name}${!cond && detail ? `\n      ${String(detail).slice(0, 600).replace(/\n/g, "\n      ")}` : ""}`);
  if (!cond) failures++;
}

const textOf = (r) => r.content.map((c) => c.text ?? `[${c.type}]`).join("\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll until fn() returns something truthy (or time runs out). Fixed sleeps flake on busy machines.
async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  let v;
  while (Date.now() < end) {
    v = await fn().catch(() => undefined);
    if (v) return v;
    await sleep(150);
  }
  return v;
}

// ---- a little app to test against
const PAGE = `<!doctype html><html><head><title>Flight Deck Test</title></head><body>
<h1>Preflight</h1>
<button id="inc" onclick="n.textContent = +n.textContent + 1; console.error('boom', {count: +n.textContent})">Increment</button>
<span id="n">0</span>
<input id="name" placeholder="Your name" oninput="echo.textContent = this.value">
<p id="echo"></p>
<select id="seat"><option value="a">Aisle</option><option value="w">Window</option></select>
<button onclick="alert('fasten seatbelts')">Alert me</button>
<button onclick="setTimeout(() => { const d = document.createElement('div'); d.id = 'late'; d.textContent = 'Landed'; document.body.append(d); }, 500)">Delayed</button>
<script>
  console.log('page booted', 42);
  console.warn('low fuel');
  fetch('/api/data').then(r => r.json()).then(d => console.log('data', d.ok));
  fetch('/api/missing');
  fetch('/api/echo', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({hello: 'tower'})});
</script>
</body></html>`;

const UPLOAD_PAGE = `<!doctype html><html><head><title>Upload Test</title></head><body>
<input type="file" id="f" multiple> <div id="fo"></div>
<input type="file" id="single">
<input type="file" id="hiddenf" style="display:none"> <button id="pick" onclick="document.getElementById('hiddenf').click()">Choose file</button> <div id="ho"></div>
<div id="drop" style="width:200px;height:80px;border:1px dashed">Drop here</div> <div id="do"></div>
<script>
  const show = (files, out) => Promise.all([...files].map(async (x) => x.name + ':' + x.size + ':' + (x.size < 100 ? await x.text() : (await x.arrayBuffer()).byteLength))).then((l) => (document.getElementById(out).textContent = l.join(',')));
  f.onchange = () => show(f.files, 'fo');
  hiddenf.onchange = () => show(hiddenf.files, 'ho');
  drop.ondragover = (e) => e.preventDefault();
  drop.ondrop = (e) => { e.preventDefault(); show(e.dataTransfer.files, 'do'); };
</script></body></html>`;

const EXTFRAME_PAGE = `<!doctype html><html><head><title>Login</title></head><body><input id=pw type=password placeholder=Password><button id=fill>Fill</button></body></html>`;
const otherExtDir = join(mkdtempSync(join(tmpdir(), "tabpilot-otherext-")), "ext");
mkdirSync(otherExtDir);
writeFileSync(join(otherExtDir, "manifest.json"), JSON.stringify({
  manifest_version: 3, name: "fake password manager", version: "1.0",
  content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["cs.js"] }],
  web_accessible_resources: [{ resources: ["popup.html"], matches: ["<all_urls>"] }],
}));
writeFileSync(join(otherExtDir, "popup.html"), "<!doctype html><p>autofill</p>");
writeFileSync(join(otherExtDir, "cs.js"), `if (location.pathname === "/extframe") document.addEventListener("click", (e) => { if (e.target.id !== "fill") return; const f = document.createElement("iframe"); f.src = chrome.runtime.getURL("popup.html"); document.body.append(f); });`);

// A page that says it's hidden and swallows real (trusted) input, like a minimized window on Windows can.
const DROPINPUT_PAGE = `<!doctype html><html><head><title>Hidden</title></head><body>
<form id=fm onsubmit="event.preventDefault(); window.submitted = (window.submitted || 0) + 1"><input id=t><div id=ed contenteditable style="min-height:40px;border:1px solid"></div><button type=button id=b>B</button></form>
<div style="height:3000px"></div>
<script>
  b.onclick = () => (window.clicks = (window.clicks || 0) + 1);
  Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true });
  for (const ty of ['pointerdown', 'mousedown', 'mouseup', 'click', 'mousemove', 'pointermove', 'keydown', 'keypress', 'keyup', 'beforeinput', 'input'])
    addEventListener(ty, (e) => { if (e.isTrusted && !window[Symbol.for('tabpilot.synth')]) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);
</script></body></html>`;

// Editors that don't take typed text the normal way. #pasteonly cancels every edit except a paste (like an editor
// that ignores insertText); #dead takes nothing at all. The image never finishes, so the load event never comes.
const EDITORS_PAGE = `<!doctype html><html><head><title>Editors</title></head><body>
<div id=pasteonly contenteditable style="min-height:40px;border:1px solid"></div>
<div id=dead contenteditable style="min-height:40px;border:1px solid"></div>
<div id=plain contenteditable style="min-height:40px;border:1px solid"></div>
<div id=nofocus contenteditable onmousedown="event.preventDefault()" style="min-height:40px;border:1px solid"></div>
<div id=garble contenteditable style="min-height:40px;border:1px solid;white-space:pre-wrap"></div>
<img src="/never.png">
<script>
  // Like Draft.js: the editor's own model is the truth, and any DOM change it didn't make gets put back.
  const model = new Map([[pasteonly, ''], [dead, '']]);
  for (const el of [pasteonly, dead]) {
    el.addEventListener('beforeinput', (e) => e.preventDefault());
    el.addEventListener('input', () => (el.textContent = model.get(el)));
  }
  dead.addEventListener('paste', (e) => e.preventDefault());
  // Like X's composer: typed text goes into its model but line breaks get lost; a paste keeps them.
  let gm = '';
  garble.addEventListener('beforeinput', (e) => { e.preventDefault(); if (e.data) { gm += e.data.replace(/\\n/g, ''); garble.textContent = gm; } });
  garble.addEventListener('paste', (e) => { e.preventDefault(); gm += e.clipboardData.getData('text/plain'); garble.textContent = gm; });
  pasteonly.addEventListener('paste', (e) => { e.preventDefault(); model.set(pasteonly, model.get(pasteonly) + e.clipboardData.getData('text/plain')); pasteonly.textContent = model.get(pasteonly); });
</script></body></html>`;

const pageServer = createServer((req, res) => {
  if (req.url === "/editors") return res.writeHead(200, { "content-type": "text/html" }).end(EDITORS_PAGE);
  if (req.url === "/never.png") return void setTimeout(() => res.end(), 25_000).unref();
  if (req.url === "/dropinput") return res.writeHead(200, { "content-type": "text/html" }).end(DROPINPUT_PAGE);
  if (req.url === "/extframe") return res.writeHead(200, { "content-type": "text/html" }).end(EXTFRAME_PAGE);
  if (req.url === "/upload") return res.writeHead(200, { "content-type": "text/html" }).end(UPLOAD_PAGE);
  if (req.url === "/api/data") return res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"altitude":35000}');
  if (req.url === "/api/missing") return res.writeHead(404, { "content-type": "text/plain" }).end("nope");
  if (req.url === "/api/echo") {
    let b = "";
    req.on("data", (c) => (b += c));
    return req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(b));
  }
  res.writeHead(200, { "content-type": "text/html" }).end(PAGE);
});
await new Promise((r) => pageServer.listen(PAGE_PORT, "127.0.0.1", r));
cleanup.push(() => pageServer.close());
const PAGE_URL = `http://127.0.0.1:${PAGE_PORT}/`;

try {
  console.log(`\n✈  tabpilot e2e${LAN ? ` over LAN (${LAN})` : ""}\n`);

  // 1. config + pairing code
  execFileSync(process.execPath, [cli, "pair"], { env, stdio: "ignore" });
  if (LAN) execFileSync(process.execPath, [cli, "lan", LAN], { env, stdio: "ignore" });
  const cfg = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  check("config created with a pairing code", /^tp-/.test(cfg.pairingCode));

  // 2. two MCP clients through the shim (the first one boots the daemon)
  const connectClient = async (name) => {
    const transport = new StdioClientTransport({ command: process.execPath, args: [cli, "mcp"], env, stderr: "pipe" });
    const c = new Client({ name, version: "1" });
    await c.connect(transport);
    cleanup.push(() => c.close().catch(() => {}));
    return c;
  };
  const a = await connectClient("e2e-a");
  const b = await connectClient("e2e-b");
  const tools = await a.listTools();
  check(`shim lists tools (${tools.tools.length})`, tools.tools.length >= 20, tools.tools.map((t) => t.name).join(","));
  check("server instructions come through the shim", (a.getInstructions() ?? "").includes("snapshot"));
  const call = async (c, name, args = {}) => c.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });

  let r = await call(a, "status");
  check("status reports no browser before pairing", textOf(r).includes("No browser connected"), textOf(r));

  // 3. launch Chromium with the extension
  const profile = mkdtempSync(join(tmpdir(), "tabpilot-chrome-"));
  const chrome = spawn(
    findChrome(),
    [
      "--headless=new",
      "--no-sandbox",
      "--no-first-run",
      "--disable-gpu",
      `--user-data-dir=${profile}`,
      `--remote-debugging-port=${CDP_PORT}`,
      `--disable-extensions-except=${extDir},${otherExtDir}`,
      `--load-extension=${extDir},${otherExtDir}`,
      "--window-size=1280,900",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  cleanup.push(() => {
    chrome.kill("SIGKILL");
    rmSync(profile, { recursive: true, force: true });
  });

  let version;
  for (let i = 0; i < 300 && !version; i++) {
    await sleep(200);
    version = await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`).then((x) => x.json()).catch(() => null);
  }
  check(`chromium up (${version?.Browser})`, !!version);

  // 4. pair the extension through its popup, like a human would
  const popup = await fetch(`http://127.0.0.1:${CDP_PORT}/json/new?chrome-extension://${EXT_ID}/popup.html`, { method: "PUT" }).then((x) => x.json());
  check("extension loaded with the fixed ID", popup.url?.includes(EXT_ID), JSON.stringify(popup));
  const pws = new WebSocket(popup.webSocketDebuggerUrl);
  await new Promise((r) => pws.once("open", r));
  let cdpId = 0;
  const popupEval = (expression) =>
    new Promise((res) => {
      const id = ++cdpId;
      pws.on("message", function h(m) {
        const msg = JSON.parse(m);
        if (msg.id === id) {
          pws.off("message", h);
          res(msg.result?.result?.value);
        }
      });
      pws.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
    });
  for (let i = 0; i < 50 && (await popupEval(`document.body.dataset.ready`)) !== "1"; i++) await sleep(100);

  // wrong code first: the daemon must refuse it
  await popupEval(`(async () => {
    document.getElementById('server').value = 'ws://${LAN ?? "127.0.0.1"}:${PORT}/ext';
    document.getElementById('code').value = 'tp-wrong-wrong-wrong-wrong';
    document.getElementById('connect').click();
  })()`);
  await until(async () => (await popupEval(`chrome.storage.local.get('status').then(s => s.status?.state)`)) === "error");
  const bad = await popupEval(`chrome.storage.local.get('status').then(s => s.status)`);
  check("wrong pairing code is rejected", bad?.state === "error" && /doesn't match/.test(bad.detail), JSON.stringify(bad));

  await popupEval(`(async () => {
    document.getElementById('code').value = ${JSON.stringify(cfg.pairingCode)};
    document.getElementById('connect').click();
  })()`);
  let st;
  for (let i = 0; i < 30; i++) {
    await sleep(200);
    st = await popupEval(`chrome.storage.local.get('status').then(s => s.status)`);
    if (st?.state === "connected") break;
  }
  check("extension pairs with the right code", st?.state === "connected", JSON.stringify(st));
  const popupText = await popupEval(`document.getElementById('state').textContent`);
  check("popup shows Connected", popupText?.startsWith("Connected"), popupText);

  r = await call(a, "status");
  check("status sees the browser", textOf(r).includes("✓ Browser connected") && textOf(r).includes("sessions flying: 2"), textOf(r));

  // 5. fly
  r = await call(a, "tab_open", { url: PAGE_URL });
  check("tab_open loads the page", textOf(r).includes("Flight Deck Test"), textOf(r));

  r = await call(a, "snapshot");
  const snap = textOf(r);
  check("snapshot lists elements with refs", /\[e\d+\] button "Increment"/.test(snap) && snap.includes('textbox') === false && /\[e\d+\] text "Your name"/.test(snap), snap);
  check("snapshot includes page text", snap.includes("Preflight"));

  r = await call(a, "click", { text: "Increment" });
  r = await call(a, "click", { selector: "#inc" });
  const count = textOf(await call(a, "evaluate", { expression: "document.getElementById('n').textContent" }));
  check("click by text and selector fire real handlers", count === "2", count);

  const nameRef = snap.match(/\[(e\d+)\] text "Your name"/)?.[1];
  await call(a, "type", { ref: nameRef, value: "Maverick" });
  await call(a, "type", { ref: nameRef, value: "Goose" });
  let echo = textOf(await call(a, "evaluate", { expression: "document.getElementById('echo').textContent" }));
  check("type by ref clears and fires input events", echo === "Goose", echo);
  await call(a, "press", { key: "Control+a" });
  await call(a, "press", { key: "Backspace" });
  echo = textOf(await call(a, "evaluate", { expression: "document.getElementById('name').value" }));
  check("press handles combos (Ctrl+A, Backspace)", echo === "", JSON.stringify(echo));

  await call(a, "type", { ref: nameRef, value: "" });
  for (const k of ["Shift+h", "i", ".", ",", "/", "-", "!"]) await call(a, "press", { key: k });
  echo = textOf(await call(a, "evaluate", { expression: "document.getElementById('name').value" }));
  check("press types punctuation, Shift+letter and symbols correctly", echo === "Hi.,/-!", JSON.stringify(echo));

  let t1 = Date.now();
  r = await call(a, "navigate", { url: PAGE_URL + "#cockpit" });
  check("same-page navigation (hash/SPA) returns right away", textOf(r).startsWith("Moved (same page") && Date.now() - t1 < 8000, `${Date.now() - t1}ms ${textOf(r)}`);
  t1 = Date.now();
  r = await call(a, "navigate", { action: "back" });
  check("back within the same page returns right away", Date.now() - t1 < 8000 && !textOf(r).startsWith("Still loading"), `${Date.now() - t1}ms ${textOf(r)}`);

  r = await call(a, "select_option", { selector: "#seat", option: "Window" });
  const seat = textOf(await call(a, "evaluate", { expression: "document.getElementById('seat').value" }));
  check("select_option picks by label", seat === "w", textOf(r));

  await call(a, "click", { text: "Alert me" });
  await sleep(300);

  await call(a, "click", { text: "Delayed" });
  r = await call(a, "wait_for", { selector: "#late" });
  check("wait_for sees late elements", textOf(r).startsWith("Found it"), textOf(r));

  r = await call(a, "console");
  const con = textOf(r);
  check("console captured log/warn/error with args", con.includes("page booted 42") && con.includes("WARN  low fuel") && /ERROR boom Object \{count: 2\}/.test(con), con);
  check("console logged the auto-accepted dialog", con.includes('alert("fasten seatbelts") → auto-accepted'), con);
  check("console captured the 404 as a browser-level error", /404/.test(con), con);
  const lastSeq = Number(con.match(/latest seq (\d+)/)?.[1]);
  r = await call(a, "console", { since: lastSeq });
  check("console since= returns only new entries", textOf(r).includes("quiet"), textOf(r));

  r = await call(a, "console", { level: "error" });
  check("console level=error filters", !textOf(r).includes("low fuel") && textOf(r).includes("boom"), textOf(r));

  r = await call(a, "network");
  const net = textOf(r);
  check("network lists requests with status", /GET 200 Fetch .*\/api\/data/.test(net) && /GET 404 Fetch .*\/api\/missing/.test(net), net);
  r = await call(a, "network", { failed: true });
  check("network failed=true finds the 404 only", textOf(r).includes("/api/missing") && !textOf(r).includes("/api/data"), textOf(r));

  const echoSeq = Number(net.match(/#(\d+) POST 200/)?.[1]);
  r = await call(a, "network_detail", { seq: echoSeq });
  const det = textOf(r);
  check("network_detail shows request body, headers and response body", det.includes('{"hello":"tower"}') && /content-type: application\/json/i.test(det), det);

  r = await call(a, "screenshot");
  check("screenshot returns a PNG", r.content[0]?.type === "image" && r.content[0].mimeType === "image/png" && r.content[0].data.length > 1000);
  r = await call(a, "screenshot", { selector: "h1" });
  check("element screenshot works", r.content[0]?.type === "image");
  r = await call(a, "screenshot", { fullPage: true });
  check("full page screenshot is a JPEG", r.content[0]?.mimeType === "image/jpeg");

  r = await call(a, "viewport", { width: 390, height: 844, mobile: true });
  const w = textOf(await call(a, "evaluate", { expression: "screen.width + 'x' + screen.height + ' touch=' + navigator.maxTouchPoints" }));
  check("viewport emulation (mobile)", w.startsWith("390x844") && !w.endsWith("touch=0"), w);
  await call(a, "viewport", { width: 800, height: 600 });
  const w2 = textOf(await call(a, "evaluate", { expression: "innerWidth" }));
  check("viewport emulation (desktop)", w2 === "800", w2);
  await call(a, "viewport", { reset: true });

  r = await call(a, "scroll", { deltaY: 300 });
  check("scroll works", textOf(r).startsWith("Scrolled"), textOf(r));

  r = await call(a, "navigate", { action: "reload" });
  check("reload waits for load", textOf(r).startsWith("Loaded"), textOf(r));
  r = await call(a, "console", { search: "navigated" });
  check("navigations are marked in the console", textOf(r).includes("navigated to"), textOf(r));

  r = await call(a, "cdp", { method: "Performance.enable" });
  r = await call(a, "cdp", { method: "Performance.getMetrics" });
  check("raw cdp passthrough", textOf(r).includes("JSHeapUsedSize"), textOf(r).slice(0, 200));

  // a POST body too big to ride along with the network event gets fetched on demand
  await call(a, "evaluate", { expression: `fetch('/api/echo', {method: 'POST', body: 'x'.repeat(100000) + 'END'}).then((r) => r.status)` });
  const bigSeq = Number(textOf(await call(a, "network")).match(/#(\d+) POST 200[^\n]*\/api\/echo/g)?.pop()?.match(/#(\d+)/)?.[1]);
  r = await call(a, "network_detail", { seq: bigSeq, maxBody: 200000 });
  check("network_detail fetches a big request body on demand", textOf(r).includes("xxxxEND"), textOf(r).slice(0, 300));

  // uploads: an input, a button that opens the picker, a drop zone; files from here and from the browser's disk
  const upDir = join(home, "up");
  mkdirSync(upDir);
  writeFileSync(join(upDir, "a.txt"), "hello tower");
  writeFileSync(join(upDir, "big.bin"), Buffer.alloc(1_000_000, 7));
  const A_TXT = join(upDir, "a.txt");
  const BIG = join(upDir, "big.bin");
  await call(a, "navigate", { url: PAGE_URL + "upload" });
  r = await call(a, "upload", { selector: "#f", files: [A_TXT, BIG] });
  let up = await until(async () => textOf(await call(a, "evaluate", { expression: "fo.textContent" })) || undefined);
  check("upload: no hidden-tab warning on a visible tab", !/isn't on screen/.test(textOf(r)), textOf(r));
  check("upload: files from here into an <input type=file> (multi-chunk)", up === "a.txt:11:hello tower,big.bin:1000000:1000000", `${textOf(r)} / ${up}`);
  // a window that can't be brought forward (minimized/covered): pretend with a page that always says hidden
  await call(a, "evaluate", { expression: "f.value = ''; fo.textContent = ''; Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }); 1" });
  r = await call(a, "upload", { selector: "#f", files: [BIG] });
  up = await until(async () => textOf(await call(a, "evaluate", { expression: "fo.textContent" })) || undefined);
  check("upload: goes ahead in a tab that says it's hidden, and warns the page's own processing is paused", !r.isError && up === "big.bin:1000000:1000000" && /isn't on screen/.test(textOf(r)), `${textOf(r)} / ${up}`);
  r = await call(a, "snapshot", { includeText: false });
  check("snapshot: flags a hidden tab", /isn't on screen/.test(textOf(r)), textOf(r).slice(0, 300));
  r = await call(a, "click", { text: "Choose file" });
  check("click: goes ahead in a hidden tab when the input arrives", !r.isError && /file picker/.test(textOf(r)), textOf(r));
  await call(a, "navigate", { action: "reload" });
  // big files: a PDF and a ~25MB video, in many small frames
  writeFileSync(join(upDir, "deck.pdf"), Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.alloc(1_500_000, 1)]));
  writeFileSync(join(upDir, "clip.mp4"), Buffer.alloc(25_000_000, 9));
  r = await call(a, "upload", { selector: "#f", files: [join(upDir, "deck.pdf"), join(upDir, "clip.mp4")] });
  up = await until(async () => textOf(await call(a, "evaluate", { expression: "fo.textContent" })) || undefined, 30_000);
  const types = textOf(await call(a, "evaluate", { expression: "[...f.files].map((x) => x.type).join(',')" }));
  check("upload: a PDF and a 25MB video from here", up === "deck.pdf:1500009:1500009,clip.mp4:25000000:25000000" && types === "application/pdf,video/mp4", `${textOf(r)} / ${up} / ${types}`);
  await call(a, "navigate", { action: "reload" });

  // type checks the text landed, falls back to inserting or pasting from inside the page, and errors when it can't
  t1 = Date.now();
  r = await call(a, "navigate", { url: PAGE_URL + "editors" });
  check("navigate: a page whose load event never comes counts as landed once the DOM is ready", textOf(r).startsWith("Loaded") && Date.now() - t1 < 10_000, `${Date.now() - t1}ms ${textOf(r)}`);
  r = await call(a, "type", { selector: "#plain", value: "line one\nline two" });
  let n = textOf(await call(a, "evaluate", { expression: "plain.innerText.replace(/\\s+/g, ' ').trim()" }));
  check("type: multi-line text into a contenteditable is seen as landed", !r.isError && /^Typed 17 chars\.$/.test(textOf(r)) && n === "line one line two", `${textOf(r)} / ${n}`);
  r = await call(a, "type", { selector: "#nofocus", value: "focus me" });
  n = textOf(await call(a, "evaluate", { expression: "nofocus.innerText.trim()" }));
  check("type: a click that doesn't move focus (like a hidden tab on X) still gets the text in", !r.isError && n === "focus me", `${textOf(r)} / ${n}`);
  r = await call(a, "type", { selector: "#garble", value: "line one\n\nline two" });
  n = textOf(await call(a, "evaluate", { expression: "JSON.stringify(garble.innerText)" }));
  check("type: multi-line text into a rich editor that garbles typed line breaks gets pasted, blank line and all", !r.isError && /^Typed 18 chars\.$/.test(textOf(r)) && n === JSON.stringify("line one\n\nline two"), `${textOf(r)} / ${n}`);
  r = await call(a, "type", { selector: "#pasteonly", value: "pasted in" });
  n = textOf(await call(a, "evaluate", { expression: "pasteonly.innerText.trim()" }));
  check("type: an editor that ignores typing gets the text pasted, and says so", !r.isError && /pasted/.test(textOf(r)) && n === "pasted in", `${textOf(r)} / ${n}`);
  r = await call(a, "type", { selector: "#dead", value: "nope" });
  check("type: an editor that takes nothing is an error, not 'Typed'", r.isError && /didn't go in/.test(textOf(r)), textOf(r));
  await call(a, "evaluate", { expression: "document.activeElement.blur()" });
  r = await call(a, "type", { value: "into the void" });
  check("type: with nothing focused is an error", r.isError && /Nothing editable had focus/.test(textOf(r)), textOf(r) + " / " + textOf(await call(a, "evaluate", { expression: "document.activeElement.tagName + '#' + document.activeElement.id + ' ' + [...document.querySelectorAll('[contenteditable]')].map(e => e.id + '=' + e.innerText).join('|')" })));

  // a hidden window that drops real input: click, type and keys still work, done as page JS, and say so
  await call(a, "navigate", { url: PAGE_URL + "dropinput" });
  r = await call(a, "click", { selector: "#b" });
  n = textOf(await call(a, "evaluate", { expression: "window.clicks" }));
  check("hidden window: a click that Chrome drops gets done in the page", !r.isError && n === "1" && /JavaScript events/.test(textOf(r)), `${textOf(r)} / clicks=${n}`);
  r = await call(a, "type", { selector: "#t", value: "hello hidden" });
  n = textOf(await call(a, "evaluate", { expression: "t.value" }));
  check("hidden window: typing into an input", !r.isError && n === "hello hidden", `${textOf(r)} / ${n}`);
  r = await call(a, "type", { selector: "#ed", value: "rich text" });
  n = textOf(await call(a, "evaluate", { expression: "ed.innerText.trim()" }));
  check("hidden window: typing into a contenteditable editor", !r.isError && n === "rich text", `${textOf(r)} / ${n}`);
  r = await call(a, "type", { selector: "#t", value: "go", submit: true });
  n = textOf(await call(a, "evaluate", { expression: "window.submitted" }));
  check("hidden window: Enter submits the form", !r.isError && n === "1", `${textOf(r)} / submitted=${n}`);
  r = await call(a, "scroll", { deltaY: 400 });
  n = textOf(await call(a, "evaluate", { expression: "scrollY" }));
  check("hidden window: scroll works instead of hanging", !r.isError && Number(n) > 0, `${textOf(r)} / scrollY=${n}`);
  await call(a, "navigate", { url: PAGE_URL + "upload" });
  r = await call(a, "upload", { text: "Choose file", files: [A_TXT] });
  up = await until(async () => textOf(await call(a, "evaluate", { expression: "ho.textContent" })) || undefined);
  check("upload: through the file picker a button opens", textOf(r).includes("file picker") && up === "a.txt:11:hello tower", `${textOf(r)} / ${up}`);
  r = await call(a, "click", { text: "Choose file" });
  check("click: a button that opens a file picker gets it closed, with a pointer to upload", /file picker/.test(textOf(r)) && /upload/.test(textOf(r)) && !r.isError, textOf(r));
  r = await call(a, "upload", { text: "Choose file", files: [A_TXT] });
  check("upload: still catches the picker after click closed one", textOf(r).includes("file picker"), textOf(r));
  r = await call(a, "upload", { text: "Choose file", files: [A_TXT, A_TXT] });
  check("upload: two files into a single-file picker is refused", r.isError && /one file/.test(textOf(r)), textOf(r));
  await call(a, "evaluate", { expression: "ho.textContent = ''" });
  r = await call(a, "upload", { text: "Choose file", files: [BIG] });
  up = await until(async () => textOf(await call(a, "evaluate", { expression: "ho.textContent" })) || undefined);
  check("upload: and the picker isn't left stuck for the next try", up === "big.bin:1000000:1000000", `${textOf(r)} / ${up}`);
  r = await call(a, "upload", { selector: "#drop", files: [A_TXT] });
  up = await until(async () => textOf(await call(a, "evaluate", { expression: "document.getElementById('do').textContent" })) || undefined);
  check("upload: drop onto a drop zone", textOf(r).includes("dropping") && up === "a.txt:11:hello tower", `${textOf(r)} / ${up}`);
  await call(a, "navigate", { action: "reload" });
  r = await call(a, "upload", { selector: "#f", browserFiles: [A_TXT] });
  up = await until(async () => textOf(await call(a, "evaluate", { expression: "fo.textContent" })) || undefined);
  check("upload: browserFiles straight into an input", up === "a.txt:11:hello tower", `${textOf(r)} / ${up}`);
  r = await call(a, "upload", { text: "Choose file", browserFiles: [A_TXT] });
  up = await until(async () => textOf(await call(a, "evaluate", { expression: "ho.textContent" })) || undefined);
  check("upload: browserFiles through the file picker", up === "a.txt:11:hello tower", `${textOf(r)} / ${up}`);
  r = await call(a, "upload", { selector: "#single", files: [A_TXT, A_TXT] });
  check("upload: two files into a single-file input is refused", r.isError && /one file/.test(textOf(r)), textOf(r));
  r = await call(a, "upload", { selector: "#f", browserFiles: ["/nope/missing.txt"] });
  const left = textOf(await call(a, "evaluate", { expression: "f.files.length" }));
  check("upload: a browserFiles path that doesn't exist is an error, and the input is left empty", r.isError && /Not found/.test(textOf(r)) && left === "0", `${textOf(r)} / files=${left}`);
  r = await call(a, "upload", { selector: "#drop", browserFiles: ["/nope/missing.txt"] });
  check("upload: same for a drop zone", r.isError && /Not found/.test(textOf(r)), textOf(r));
  r = await call(a, "upload", { selector: "#f", files: ["/nope/missing.txt"] });
  check("upload: missing file is a clear error", r.isError && /no such file/.test(textOf(r)), textOf(r));
  await call(a, "navigate", { url: PAGE_URL });

  // another extension's frame in the page (a password manager's popup): Chrome drops the debugger and won't re-attach
  await call(a, "navigate", { url: PAGE_URL + "extframe" });
  r = await call(a, "click", { selector: "#fill" });
  // The frame can land while the click is still finishing; then the click itself says so.
  const clickSaw = r.isError ? r : null;
  check("a click that brings in another extension's frame either lands or says what happened", !r.isError || /so a click may have landed/.test(textOf(r)), textOf(r));
  r = (clickSaw && !/attached again/.test(textOf(clickSaw)) ? clickSaw : null) ?? (await until(async () => {
    const x = await call(a, "snapshot");
    return x.isError ? x : undefined;
  }));
  check(
    "another extension's frame gets a clear error, with the reason and Chrome's own words",
    !!r && /another extension has put a frame/.test(textOf(r)) && /Chrome said:/.test(textOf(r)) && /reason:/.test(textOf(r)),
    textOf(r ?? { content: [] }),
  );
  await call(a, "navigate", { url: PAGE_URL });
  r = await call(a, "snapshot");
  check("and the tab is drivable again once the page is gone", !r.isError, textOf(r).slice(0, 200));

  // 6. a second session gets its own tab, and sees the first one's in tabs_list
  r = await call(b, "snapshot");
  check("session B has no tab until it picks one", r.isError && textOf(r).includes("No tab selected"), textOf(r));
  r = await call(b, "tab_open", { url: PAGE_URL + "?b" });
  // B's new tab is in front now, so A's tab is in the background. Chrome may drop real input to a page that loads
  // there (a wheel even hangs). tabpilot must still land the click, without pulling the tab to the front.
  const aVis = textOf(await call(a, "evaluate", { expression: "document.visibilityState" }));
  await call(a, "navigate", { url: PAGE_URL + "?bg" });
  r = await call(a, "click", { selector: "#inc" });
  const bgCount = textOf(await call(a, "evaluate", { expression: "n.textContent + '|' + document.visibilityState" }));
  check(`a click on a tab that loaded in the background lands, and the tab stays put (it was ${aVis})`, bgCount === "1|hidden", `${textOf(r)} / ${bgCount}`);
  const bgT0 = Date.now();
  r = await call(a, "scroll", { deltaY: 100 });
  check("and a scroll there doesn't hang", !r.isError && Date.now() - bgT0 < 5000, `${Date.now() - bgT0}ms ${textOf(r)}`);
  await call(a, "navigate", { url: PAGE_URL });
  r = await call(b, "tabs_list");
  const tl = textOf(r);
  check("tabs_list shows both sessions' tabs, ▸ marks mine", (tl.match(/Flight Deck Test/g) ?? []).length >= 2 && /▸ \d+ .*\?b/.test(tl), tl);
  const aTab = Number(tl.match(/^\s+(\d+)\s+Flight Deck Test\s+http:\/\/127\.0\.0\.1:\d+\/\s/m)?.[1]);
  r = await call(b, "tab_select", { tabId: aTab });
  check("session B can grab session A's tab", textOf(r).startsWith("Now driving"), textOf(r));
  await call(a, "evaluate", { expression: "window.__fromA = 'roger'" });
  r = await call(b, "evaluate", { expression: "window.__fromA" });
  check("both sessions see the same live page", textOf(r) === "roger", textOf(r));

  // 7. guard rails
  r = await call(a, "evaluate", { expression: "throw new Error('kaboom')" });
  check("page errors come back as tool errors", r.isError && textOf(r).includes("kaboom"), textOf(r));
  r = await call(a, "click", { ref: "e999" });
  check("stale refs get a helpful error", r.isError && textOf(r).includes("fresh snapshot"), textOf(r));

  // 8. the user's controls in the popup
  await until(async () => (await popupEval(`document.querySelectorAll('#tabs li button').length`)) >= 1);
  let deck = await popupEval(`({ tabs: [...document.querySelectorAll('#tabs li .t')].map(e => e.textContent), activity: document.getElementById('activity').textContent, deck: !document.getElementById('deck').hidden })`);
  check("popup shows the flight deck with controlled tabs", deck.deck && deck.tabs.some((t) => t.includes("Flight Deck")), JSON.stringify(deck));
  check("popup shows what the AI is doing", deck.activity.startsWith("last: "), deck.activity);

  await popupEval(`document.getElementById('pause').click()`);
  await until(async () => textOf(await call(a, "status")).includes("PAUSED"));
  r = await call(a, "snapshot");
  check("pause blocks the AI with a clear message", r.isError && textOf(r).includes("paused tabpilot"), textOf(r));
  r = await call(a, "status");
  check("status reports the pause", textOf(r).includes("PAUSED"), textOf(r));
  const t0 = Date.now();
  r = await call(a, "wait_for", { selector: "#never", timeoutMs: 8000 });
  check("wait_for fails fast while paused instead of timing out", r.isError && Date.now() - t0 < 6000, `${Date.now() - t0}ms ${textOf(r)}`);
  const pausedUi = await popupEval(`[document.getElementById('state').textContent, document.getElementById('pause').textContent]`);
  check("popup shows Paused + a Resume button", pausedUi[0] === "Paused" && pausedUi[1].includes("Resume"), JSON.stringify(pausedUi));
  await popupEval(`document.getElementById('pause').click()`);
  await until(async () => !textOf(await call(a, "status")).includes("PAUSED"));
  r = await call(a, "evaluate", { expression: "1 + 1" });
  check("resume gives the controls back", textOf(r) === "2", textOf(r));

  // release one tab from the popup
  // release session B's current tab (aTab) by finding its row in the popup
  await popupEval(`[...document.querySelectorAll('#tabs li')].find(li => !li.querySelector('.t').title.includes('?b')).querySelector('button').click()`);
  r = await until(async () => {
    const x = await call(b, "evaluate", { expression: "1" });
    return x.isError ? x : undefined;
  });
  check("a released tab is off-limits until the user says so", r.isError && textOf(r).includes("took back tab"), textOf(r));
  // the chrome:// escape hatch must respect "hands off" too
  await popupEval(`chrome.tabs.update(${aTab}, { url: 'chrome://version' }).then(() => 1)`);
  await sleep(1500);
  r = await call(b, "navigate", { url: PAGE_URL + "?sneaky" });
  const stillThere = await popupEval(`chrome.tabs.get(${aTab}).then(t => t.url)`);
  check("a released tab can't be driven off a chrome:// page either", r.isError && textOf(r).includes("took back") && stillThere.startsWith("chrome://"), `${textOf(r)} | ${stillThere}`);
  await popupEval(`chrome.tabs.update(${aTab}, { url: ${JSON.stringify(PAGE_URL)} }).then(() => 1)`);
  await sleep(1500);
  r = await call(b, "tab_select", { tabId: aTab, force: true });
  check("tab_select force re-grabs it", textOf(r).startsWith("Now driving"), textOf(r));

  // screenshots sized for Claude: retina gets scaled, files get saved
  await call(a, "viewport", { width: 1280, height: 800, deviceScaleFactor: 2 });
  r = await call(a, "screenshot", { save: true });
  const png = Buffer.from(r.content[0].data, "base64");
  const pngW = png.readUInt32BE(16);
  const savedPath = textOf(r).match(/Saved to (\S+)/)?.[1];
  check(`retina screenshot scaled to ≤1568px (got ${pngW}px)`, pngW <= 1568 && pngW > 1000, textOf(r));
  check("screenshot saved to disk", !!savedPath && existsSync(savedPath), textOf(r));
  await call(a, "evaluate", { expression: "document.body.style.height = '30000px'" });
  r = await call(a, "screenshot", { fullPage: true });
  check("very tall full-page shots get cropped under the 8000px limit", r.content[0].mimeType === "image/jpeg" && /Cropped at \d+px/.test(textOf(r)), textOf(r));
  await call(a, "viewport", { reset: true });

  // 8b. lessons from flying a real browser
  r = await call(a, "navigate", { url: `localhost:${PAGE_PORT}/?local` });
  check("bare localhost:port gets http:// (not mistaken for a URL scheme)", textOf(r).startsWith("Loaded") && textOf(r).includes("localhost"), textOf(r));
  r = await call(a, "navigate", { url: "chrome://settings" });
  check("navigate refuses chrome:// pages up front", r.isError && textOf(r).includes("browser page"), textOf(r));
  const aCur = Number(textOf(await call(a, "status")).match(/current tab: (\d+)/)?.[1]);
  await popupEval(`chrome.tabs.update(${aCur}, { url: 'chrome://version' }).then(() => 1)`);
  await sleep(1500);
  r = await call(a, "navigate", { url: PAGE_URL + "?escaped" });
  check("navigate drives a tab off a chrome:// page the user left it on", textOf(r).startsWith("Loaded") && textOf(r).includes("?escaped"), textOf(r));
  r = await call(a, "navigate", { url: "data:text/html,hi" });
  check("data: URLs get a clear refusal", r.isError && textOf(r).includes("data:"), textOf(r));
  await call(a, "evaluate", { expression: "setTimeout(() => { window.__ans = confirm('while paused?') }, 1500), 1" });
  await popupEval(`document.getElementById('pause').click()`);
  await sleep(3000);
  await popupEval(`document.getElementById('pause').click()`);
  r = await until(async () => {
    const x = await call(a, "evaluate", { expression: "String(window.__ans)" });
    return textOf(x) === "true" ? x : undefined;
  }, 20_000);
  check("a dialog that opened while paused gets answered on resume", r && textOf(r) === "true", r ? textOf(r) : "never answered");
  // switch session A onto B's old tab, so after the restart it must come back to *that* one (not its own group's tab)
  const bOld = Number(textOf(await call(a, "tabs_list")).split("\n").find((l) => /\/\?b(\s|$)/.test(l))?.match(/(\d+)/)?.[1]);
  r = await call(a, "tab_select", { tabId: bOld });
  check("session A switches to another tab", textOf(r).startsWith("Now driving"), textOf(r));

  // 9. daemon restarts mid-flight: shims and the extension both find their way back
  execFileSync(process.execPath, [cli, "restart"], { env, stdio: "ignore" });
  let back = "";
  for (let i = 0; i < 40 && !back.includes("✓ Browser connected"); i++) {
    await sleep(500);
    back = textOf(await call(a, "status"));
  }
  check("after a daemon restart, the shim reconnects and the extension re-pairs", back.includes("✓ Browser connected"), back);
  r = await call(a, "evaluate", { expression: "location.href" });
  check("the session comes back to the exact tab it was driving", textOf(r).startsWith(PAGE_URL) && textOf(r).includes("?b"), textOf(r));
  r = await call(a, "tab_open", { url: PAGE_URL + "?after-restart" });
  check("and it can still fly", textOf(r).includes("Flight Deck Test"), textOf(r));

  // 10. mayday
  await popupEval(`document.getElementById('mayday').click()`);
  await until(async () => (textOf(await call(a, "status")).includes("No browser connected") ? true : undefined)).catch(() => {});
  r = await call(a, "status");
  check("MAYDAY disconnects the browser", textOf(r).includes("No browser connected"), textOf(r));

  pws.close();
} catch (e) {
  failures++;
  console.error("\n✗ crashed:", e);
} finally {
  for (const fn of cleanup.reverse()) await fn();
  try {
    execFileSync(process.execPath, [cli, "stop"], { env, stdio: "ignore" });
  } catch {}
  if (failures) console.log(`\n  daemon log: ${join(home, "daemon.log")}`);
  else rmSync(home, { recursive: true, force: true });
  console.log(failures ? `\n✗ ${failures} check(s) failed\n` : "\n✓ all checks passed. Smooth landing.\n");
  process.exit(failures ? 1 : 0);
}
