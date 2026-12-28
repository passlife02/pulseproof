// Real-Chrome acceptance test for PULSEPROOF. No npm dependencies (Node 22+).
// Usage: node tools/verify_ui.mjs [--port 9342] [--screenshots]
import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const pageUrl = pathToFileURL(path.join(root, "index.html")).href;
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log([
    "PULSEPROOF browser acceptance (real Chrome via CDP, no npm dependencies)",
    "",
    "  --port N       debugging port to use or launch on (default 9342)",
    "  --screenshots  refresh the acceptance screenshots under docs/screenshots/",
    "  CHROME_PATH    optional explicit path to chrome.exe / chromium"
  ].join("\n"));
  process.exit(0);
}
const flag = (name) => args.includes(name);
const option = (name, fallback = null) => {
  const pos = args.indexOf(name);
  return pos >= 0 && pos + 1 < args.length ? args[pos + 1] : fallback;
};
const port = Number(option("--port", "9342"));
const makeShots = flag("--screenshots");
const shotDir = path.join(root, "docs", "screenshots");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const chromePaths = [
  process.env.CHROME_PATH,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium"
].filter(Boolean);

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return response.json();
}
async function listening(onPort) {
  try { return await fetchJson(`http://127.0.0.1:${onPort}/json/version`); } catch { return null; }
}

let spawned = null;
let ownedBrowser = false;
let tempProfile = null;
if (!(await listening(port))) {
  const exe = (await Promise.all(chromePaths.map(async (candidate) => {
    try { await access(candidate); return candidate; } catch { return null; }
  }))).find(Boolean);
  if (!exe) throw new Error("Chrome was not found. Set CHROME_PATH or pass an existing --port.");
  tempProfile = await mkdtemp(path.join(tmpdir(), "pulseproof-cdp-"));
  ownedBrowser = true;
  spawned = spawn(exe, [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${tempProfile}`,
    "--window-size=1440,1000",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--mute-audio",
    "about:blank"
  ], { stdio: "ignore", detached: false });
  for (let i = 0; i < 80; i++) {
    if (await listening(port)) break;
    await sleep(150);
  }
  if (!(await listening(port))) throw new Error("Chrome did not open its debugging port.");
}

class CDP {
  constructor(url) {
    this.socket = new WebSocket(url);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }
  async connect() {
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", reject, { once: true });
    });
    this.socket.addEventListener("message", async (event) => {
      const message = JSON.parse(typeof event.data === "string" ? event.data : await event.data.text());
      if (message.id) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`${pending.method}: ${message.error.message}`));
        else pending.resolve(message.result);
      } else if (message.method) {
        for (const listener of this.listeners.get(message.method) || []) listener(message.params);
      }
    });
  }
  on(method, listener) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(listener);
  }
  once(method) {
    return new Promise((resolve) => {
      const listener = (params) => {
        this.listeners.set(method, (this.listeners.get(method) || []).filter((entry) => entry !== listener));
        resolve(params);
      };
      this.on(method, listener);
    });
  }
  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.socket.close(); } catch { /* ignore */ } }
}

const targets = await fetchJson(`http://127.0.0.1:${port}/json/list`);
const target = targets.find((entry) => entry.type === "page");
if (!target) throw new Error("No page target available.");
const cdp = new CDP(target.webSocketDebuggerUrl);
await cdp.connect();

const exceptions = [];
const consoleErrors = [];
const externalRequests = [];
cdp.on("Runtime.exceptionThrown", (p) => exceptions.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text));
cdp.on("Runtime.consoleAPICalled", (p) => {
  if (p.type === "error" || p.type === "assert") consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(" "));
});
cdp.on("Log.entryAdded", (p) => {
  if (p.entry.level === "error" && p.entry.source !== "network") consoleErrors.push(p.entry.text);
});
cdp.on("Network.requestWillBeSent", (p) => {
  if (/^https?:/i.test(p.request.url)) externalRequests.push(p.request.url);
});
await cdp.send("Page.enable");
await cdp.send("Runtime.enable");
await cdp.send("Log.enable");
await cdp.send("Network.enable");

async function evaluate(expression) {
  const result = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error("Page evaluation failed: " + (result.exceptionDetails.exception?.description || result.exceptionDetails.text)
      + "\nExpression: " + expression.slice(0, 360));
  }
  return result.result.value;
}
async function waitFor(expression, timeout = 5000, step = 40) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await evaluate(expression)) return true;
    await sleep(step);
  }
  return false;
}
async function load() {
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.navigate", { url: pageUrl });
  await loaded;
  if (!await waitFor("document.readyState === 'complete' && !!window.PP && !!document.querySelector('#waveCanvas')", 6000)) {
    throw new Error("PULSEPROOF did not boot in Chrome.");
  }
  await sleep(160);
}
async function reload() {
  const loaded = cdp.once("Page.loadEventFired");
  await cdp.send("Page.reload", { ignoreCache: true });
  await loaded;
  await waitFor("document.readyState === 'complete' && !!document.querySelector('#waveCanvas')", 6000);
  await sleep(160);
}
async function setViewport(width, height, mobile = false, scale = 1) {
  await cdp.send("Emulation.setDeviceMetricsOverride", {
    width, height, deviceScaleFactor: scale, mobile, screenWidth: width, screenHeight: height
  });
  await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 });
}
async function screenshot(name) {
  if (!makeShots) return;
  await mkdir(shotDir, { recursive: true });
  const shot = await cdp.send("Page.captureScreenshot", { format: "png", fromSurface: true });
  await writeFile(path.join(shotDir, name), Buffer.from(shot.data, "base64"));
}
async function scrollTo(selector, offset = 0) {
  await evaluate(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({block:'start',behavior:'instant'}); window.scrollBy(0,${offset})`);
  await sleep(240);
}
async function click(selector) { await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`); }
async function setInput(selector, value, wait = 260) {
  await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(wait);
}
async function clickRadio(name, value, wait = 120) {
  await evaluate(`(() => { const e = document.querySelector('input[name=${JSON.stringify(name)}][value=${JSON.stringify(String(value))}]'); e.click(); })()`);
  await sleep(wait);
}
async function selectValue(selector, value, wait = 130) {
  await evaluate(`(() => { const e = document.querySelector(${JSON.stringify(selector)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(wait);
}
async function ui() {
  return evaluate(`(() => {
    const t = (s) => { const e = document.querySelector(s); return e ? e.textContent.replace(/\\s+/g, ' ').trim() : null; };
    const rows = [...document.querySelectorAll('#testList .test-row')].map((r) => ({
      id: r.dataset.testId, pass: r.classList.contains('is-pass'), active: r.classList.contains('is-active'), pressed: r.getAttribute('aria-pressed'), text: r.textContent.replace(/\\s+/g, ' ').trim()
    }));
    const c = document.querySelector('#waveCanvas');
    return {
      title: document.title,
      verdict: t('#verdictTitle'), message: t('#verdictMessage'), verdictState: document.querySelector('#verdictCard').dataset.state,
      checks: t('#statChecks'), groups: t('#statGroups'), time: t('#statTime'),
      rows, countLabel: t('#testCountLabel'),
      detailTitle: t('#detailTitle'), badge: t('#detailBadge'), desc: t('#detailDescription'),
      expected: t('#detailExpected'), observed: t('#detailObserved'), at: t('#detailAt'),
      detailSummary: t('#detailCheckSummary'), detailRows: document.querySelectorAll('#detailChecks .check-row').length,
      failedDetailRows: document.querySelectorAll('#detailChecks .check-row.is-fail').length,
      more: t('#detailChecks .checks-more'), detailState: document.querySelector('#testDetail').dataset.state,
      scopeProtocol: t('#scopeProtocol'), scopeConfig: t('#scopeConfig'), scopeDuration: t('#scopeDuration'),
      scopeNote: t('#scopeNote'), scopeNoteState: document.querySelector('#scopeNote').dataset.state,
      runStatus: t('#runStatus'), runState: document.querySelector('#runStatus').dataset.state,
      cursorTime: t('#cursorTime'), cursorValues: t('#cursorValues'),
      viewRange: t('#viewRange'),
      zoomInDisabled: document.querySelector('#zoomIn').disabled, zoomOutDisabled: document.querySelector('#zoomOut').disabled,
      scanPressed: document.querySelector('#scanBtn').getAttribute('aria-pressed'), scanLabel: t('#scanLabel'),
      canvasCss: [Math.round(c.clientWidth), Math.round(c.clientHeight)], canvasPixels: [c.width, c.height],
      canvasAria: c.getAttribute('aria-label'),
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      protocolHint: t('#spiModeHint'), ascii: t('#uartAscii'),
      ariaInvalid: document.querySelector('#uartPayload').getAttribute('aria-invalid'),
      uartError: t('#uartPayloadError'), spiError: t('#spiError'),
      faultValue: document.querySelector('#faultSelect').value,
      faultOptions: [...document.querySelectorAll('#faultSelect option')].map((o) => o.value),
      faultHint: t('#faultHint')
    };
  })()`);
}

const failures = [];
let passed = 0;
function check(condition, message, detail = "") {
  if (condition) passed += 1;
  else failures.push(message + (detail ? ` — ${detail}` : ""));
}

try {
  /* ══════════════════ desktop / first paint ══════════════════ */
  await setViewport(1440, 1000, false, 1);
  await load();
  let u = await ui();
  check(exceptions.length === 0 && consoleErrors.length === 0, "desktop boots with no JS exceptions or console errors", JSON.stringify([exceptions, consoleErrors]));
  check(/^PULSEPROOF/.test(u.title), "page title names PULSEPROOF");
  check(u.verdict === "全部通过" && u.verdictState === "pass", "clean UART boots to a passing verdict", u.verdict);
  check(u.checks === "300 / 300" && u.groups === "10 / 10", "default verdict counts match the engine: 300 checks across 10 groups", `${u.checks} / ${u.groups}`);
  check(u.rows.length === 10 && u.rows.every((r) => r.pass), "ten assertion rows render with pass status");
  check(u.rows[0].active && u.rows[0].pressed === "true" && u.rows.filter((r) => r.active).length === 1, "the first assertion is the single initial selection");
  check(u.detailTitle === "预置空闲电平" && u.badge === "PASS" && u.detailRows === 3 && u.failedDetailRows === 0, "initial detail shows three passing checks for U01");
  check(u.scopeProtocol === "UART" && u.scopeConfig === "8N1 · 115200 baud", "scope header names protocol and UART framing", `${u.scopeProtocol} / ${u.scopeConfig}`);
  check(u.scopeDuration.includes("225.71") && u.cursorTime === "t = 0 ns", "scope shows the exact waveform duration and starts the cursor at zero", `${u.scopeDuration} / ${u.cursorTime}`);
  check(u.scopeNote.includes("探针 U01") && u.scopeNote.includes("通过") && u.scopeNoteState === "pass", "scope note is linked to the selected passing assertion", u.scopeNote);
  check(u.runStatus.includes("清洁激励") && u.runStatus.includes("10 / 10") && u.runStatus.includes("300"), "footer run status reports clean stimulus and total checks", u.runStatus);
  check(u.canvasCss[0] > 300 && u.canvasCss[0] === u.canvasPixels[0] && u.canvasCss[1] === u.canvasPixels[1], "the oscilloscope canvas has a real CSS-to-pixel backing store", `${u.canvasCss} → ${u.canvasPixels}`);
  check(u.canvasAria.includes("UART 波形") && u.canvasAria.includes("300") === false && u.canvasAria.includes("10 组断言通过"), "canvas exposes a descriptive ARIA label", u.canvasAria);
  check(u.overflow === 0, "desktop layout has no horizontal overflow", `overflow=${u.overflow}`);
  check(u.faultOptions.join(",") === "none,bit-flip,stop-low", "UART exposes clean, data-bit and stop-bit stimulus choices", u.faultOptions.join(","));
  const a11y = await evaluate(`(() => {
    const namelessButtons = [...document.querySelectorAll('button')].filter((b) => !(b.textContent.trim() || b.getAttribute('aria-label'))).length;
    const unlabeled = [...document.querySelectorAll('input[id],select[id]')].filter((el) => {
      if (el.type === 'radio') return !el.closest('label') && !document.querySelector('label[for="' + el.id + '"]');
      return !el.closest('label') && !document.querySelector('label[for="' + el.id + '"]');
    }).map((e) => e.id || e.name);
    const h1s = [...document.querySelectorAll('h1')].length;
    const canvas = document.querySelector('#waveCanvas');
    const ids = [...document.querySelectorAll('[id]')].map((e) => e.id);
    return { namelessButtons, unlabeled, h1s, canvasTab: canvas.tabIndex, canvasRole: canvas.getAttribute('role'), dupIds: ids.filter((id, i) => ids.indexOf(id) !== i) };
  })()`);
  check(a11y.namelessButtons === 0 && a11y.unlabeled.length === 0 && a11y.dupIds.length === 0, "controls have accessible names and unique ids", JSON.stringify(a11y));
  check(a11y.h1s === 1 && a11y.canvasTab === 0 && a11y.canvasRole === "img", "page has one h1 and a keyboard-focusable canvas");
  await screenshot("desktop-hero.png");

  /* ══════════════════ bench / oscilloscope interactions ══════════════════ */
  await scrollTo("#bench", 20);
  await screenshot("desktop-bench-uart.png");
  u = await ui();
  check(u.overflow === 0, "desktop bench has no horizontal overflow after scroll");
  await click('#testList .test-row[data-test-id="U03"]');
  await sleep(120);
  u = await ui();
  check(u.detailTitle === "数据位与 LSB 位序" && u.badge === "PASS", "clicking U03 updates the detail desk", u.detailTitle);
  check(u.rows.filter((r) => r.active).length === 1 && u.rows.find((r) => r.active).id === "U03", "clicking a test moves the single active row");
  check(u.detailRows === 6 && u.more.includes("另有 10 项") && u.detailSummary.startsWith("16 / 16"), "long assertion groups show six checks and an explicit remainder", `${u.detailRows} / ${u.more}`);
  check(u.scopeNote.includes("探针 U03") && u.cursorTime.includes("30.38") && u.cursorValues === "TX = 0", "selecting U03 moves the cursor to its first sampled data bit", `${u.cursorTime} / ${u.cursorValues}`);
  check(u.at.includes("30.38") && u.at.includes("TX"), "U03 detail shows the probe time and channel", u.at);

  const rect = await evaluate(`(() => { const r = document.querySelector('#waveCanvas').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; })()`);
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(rect.left + rect.width * 0.62), y: Math.round(rect.top + rect.height * 0.44) });
  await sleep(100);
  const hover = await ui();
  check(hover.cursorTime !== u.cursorTime && /TX = [01]/.test(hover.cursorValues), "moving the real pointer across the scope reads out a new sample time and level", `${u.cursorTime} → ${hover.cursorTime} · ${hover.cursorValues}`);
  const beforeDraw = await evaluate(`document.querySelector('#waveCanvas').toDataURL().length`);
  check(beforeDraw > 15000, "the canvas contains a drawn waveform rather than an empty bitmap", String(beforeDraw));

  await evaluate(`document.querySelector('#waveCanvas').focus()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39, nativeVirtualKeyCode: 39 });
  await sleep(100);
  const afterKey = await ui();
  check(afterKey.cursorTime !== hover.cursorTime && (await evaluate("document.activeElement.id")) === "waveCanvas", "ArrowRight moves the cursor while the canvas has keyboard focus", `${hover.cursorTime} → ${afterKey.cursorTime}`);
  await evaluate(`document.querySelector('#waveCanvas').dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }))`);
  await sleep(80);
  u = await ui();
  check(/×/.test(u.viewRange) && !u.zoomInDisabled && !u.zoomOutDisabled, "keyboard + zooms the time axis and enables both zoom buttons", u.viewRange);
  const zoomedBeforeDrag = await evaluate(`(() => { const r = document.querySelector('#waveCanvas').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
  const dragY = Math.round(zoomedBeforeDrag.top + zoomedBeforeDrag.height * 0.45);
  const dragFrom = Math.round(zoomedBeforeDrag.left + zoomedBeforeDrag.width * 0.82);
  const dragTo = Math.round(zoomedBeforeDrag.left + zoomedBeforeDrag.width * 0.42);
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: dragFrom, y: dragY, button: "left", buttons: 1, clickCount: 1 });
  for (let i = 1; i <= 5; i++) {
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(dragFrom + (dragTo - dragFrom) * i / 5), y: dragY, button: "left", buttons: 1 });
    await sleep(25);
  }
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: dragTo, y: dragY, button: "left", buttons: 0, clickCount: 1 });
  await sleep(100);
  const dragged = await ui();
  check(dragged.viewRange !== u.viewRange && dragged.viewRange.includes("窗口"), "pointer drag pans the zoomed waveform window", `${u.viewRange} → ${dragged.viewRange}`);
  await click("#zoomFit");
  await sleep(80);
  u = await ui();
  check(u.viewRange.startsWith("窗口 0–225.71") && u.zoomOutDisabled && !u.zoomInDisabled, "fit control restores the full time window", u.viewRange);
  await evaluate(`document.querySelector('#waveCanvas').dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: ${Math.round(rect.left + rect.width * 0.5)}, clientY: ${Math.round(rect.top + rect.height * 0.5)}, bubbles: true, cancelable: true }))`);
  await sleep(80);
  const wheeled = await ui();
  check(/×/.test(wheeled.viewRange) && wheeled.viewRange !== u.viewRange, "mouse wheel zooms around the pointer time", wheeled.viewRange);
  await click("#zoomFit");
  await sleep(80);
  await evaluate(`document.querySelector('#waveCanvas').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))`);
  await click("#scanBtn");
  await sleep(120);
  const scanning = await ui();
  check(scanning.scanPressed === "true" && scanning.scanLabel === "停止扫描", "scan button enters its live scanning state", `${scanning.scanPressed} / ${scanning.scanLabel}`);
  const scanDone = await waitFor("document.querySelector('#scanBtn').getAttribute('aria-pressed') === 'false'", 5200);
  const afterScan = await ui();
  check(scanDone && afterScan.scanLabel === "扫描波形" && afterScan.cursorTime.includes("225.71"), "sweep completes at the end of the window and restores its idle label", `${afterScan.scanLabel} / ${afterScan.cursorTime}`);

  /* ══════════════════ exports (real Blob contents) ══════════════════ */
  const exp = await evaluate(`(async () => {
    const captured = [];
    const original = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { captured.push({ name: this.download, href: this.href }); };
    document.querySelector('#exportVcd').click();
    document.querySelector('#exportReport').click();
    await new Promise((r) => setTimeout(r, 100));
    const out = [];
    for (const item of captured) out.push({ name: item.name, text: await (await fetch(item.href)).text() });
    HTMLAnchorElement.prototype.click = original;
    return { out, announce: document.querySelector('#exportAnnounce').textContent };
  })()`);
  const vcd = exp.out.find((x) => x.name.endsWith(".vcd"));
  const report = exp.out.find((x) => x.name.endsWith(".report.json"));
  check(Boolean(vcd) && vcd.name === "pulseproof-uart-4869.vcd", "VCD button offers a protocol-and-payload-named download", vcd?.name);
  check(Boolean(vcd) && vcd.text.startsWith("$version PULSEPROOF 1.0.0 $end") && vcd.text.includes("$timescale 1ns $end")
    && vcd.text.includes("$var wire 1 a tx $end") && vcd.text.includes("#225706"), "downloaded VCD is a populated waveform with the exact final timestamp");
  let parsed = null;
  try { parsed = JSON.parse(report?.text || ""); } catch { /* handled by the check below */ }
  check(Boolean(report) && report.name === "pulseproof-uart-4869.report.json" && parsed?.generator === "PULSEPROOF", "report button offers a parseable PULSEPROOF JSON download", report?.name);
  check(parsed?.protocol === "uart" && parsed?.verdict?.ok === true && parsed?.verdict?.totalChecks === 300
    && parsed?.tests?.length === 10 && parsed?.waveform?.transitions?.tx?.length > 0 && parsed?.fault === null, "downloaded report carries stimulus, transitions and the 300-check verdict");
  check(exp.announce.includes("pulseproof-uart-4869.report.json"), "export actions are announced in the live region", exp.announce);

  /* ══════════════════ failing waveform / root-cause desk ══════════════════ */
  await selectValue("#faultSelect", "bit-flip", 180);
  u = await ui();
  check(u.verdict === "3 组断言未通过" && u.verdictState === "fail", "data-bit fault triggers a failing verdict", u.verdict);
  check(u.checks === "297 / 300" && u.groups === "7 / 10", "fault verdict counts reconcile to 297 / 300 checks and 7 / 10 groups", `${u.checks} / ${u.groups}`);
  check(u.rows.length === 10 && u.rows.filter((r) => !r.pass).map((r) => r.id).join(",") === "U03,U07,U08", "exactly U03, U07 and U08 are marked failed", u.rows.filter((r) => !r.pass).map((r) => r.id).join(","));
  check(u.detailTitle === "数据位与 LSB 位序" && u.badge === "FAIL" && u.detailState === "fail", "first failing group is auto-selected", `${u.detailTitle} / ${u.badge}`);
  check(u.expected === "1" && u.observed === "0" && u.failedDetailRows === 1 && u.detailRows === 6 && u.more.includes("另有 10 项"), "failure detail contrasts expected 1 with observed 0 and keeps the check list bounded", `${u.expected}/${u.observed} · ${u.more}`);
  check(u.scopeNote.includes("失败探针 U03") && u.scopeNote.includes("56.43") && u.scopeNoteState === "fail", "scope note points at the failing probe and sample time", u.scopeNote);
  check(u.runStatus.includes("故障注入已捕获") && u.runStatus.includes("3 组失败") && u.runStatus.includes("3 项检查") && u.runState === "fail", "run footer reports fault capture counts", u.runStatus);
  const redPixels = await evaluate(`(() => { const c = document.querySelector('#waveCanvas'); const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) if (d[i] > 190 && d[i] - d[i + 1] > 70 && d[i] - d[i + 2] > 70) n++; return n; })()`);
  check(redPixels > 20, "Canvas actually paints red failure pixels for the injected fault", `redPixels=${redPixels}`);
  await scrollTo("#bench", 20);
  await screenshot("desktop-fault-bench.png");
  await click('#testList .test-row[data-test-id="U09"]');
  await sleep(120);
  u = await ui();
  check(u.badge === "PASS" && u.detailTitle.includes("全 256 字节属性往返") && u.detailRows === 6 && u.more.includes("另有 250 项"), "property group U09 stays green under injected fault and explains its 250 hidden checks", `${u.badge} · ${u.detailTitle} · ${u.more}`);
  await scrollTo("#assert", 15);
  await screenshot("desktop-fault-assert.png");
  await scrollTo("#bench", 20);
  await selectValue("#faultSelect", "none", 160);
  u = await ui();
  check(u.verdict === "全部通过" && u.checks === "300 / 300" && u.groups === "10 / 10" && u.runState === "pass" && u.badge === "PASS", "removing the fault restores all assertions", `${u.verdict} ${u.checks}`);

  /* ══════════════════ UART configuration matrix in the UI ══════════════════ */
  await clickRadio("uartParity", "even", 180);
  u = await ui();
  check(u.scopeConfig === "8E1 · 115200 baud" && u.verdict === "全部通过" && u.checks === "300 / 300", "even parity rebuilds a clean 8E1 waveform", `${u.scopeConfig} · ${u.checks}`);
  check(u.faultOptions.join(",") === "none,bit-flip,parity-flip,stop-low", "enabling parity adds the parity-bit injection option", u.faultOptions.join(","));
  await selectValue("#faultSelect", "parity-flip", 160);
  u = await ui();
  check(u.checks === "297 / 300" && u.groups === "7 / 10" && u.detailTitle.includes("奇偶校验位") && u.expected === "0" && u.observed === "1", "parity-bit fault exposes an even-parity mismatch in U04", `${u.checks} · ${u.detailTitle} ${u.expected}/${u.observed}`);
  check(u.rows.filter((r) => !r.pass).map((r) => r.id).sort().join(",") === "U04,U07,U08", "parity fault fails exactly U04, U07 and U08");
  await clickRadio("uartParity", "none", 180);
  u = await ui();
  check(u.scopeConfig === "8N1 · 115200 baud" && u.faultValue === "none" && u.verdict === "全部通过" && u.checks === "300 / 300", "disabling parity falls back to the valid clean fault and passes again", `${u.scopeConfig} · ${u.faultValue}`);
  await clickRadio("uartStop", "2", 180);
  u = await ui();
  check(u.scopeConfig === "8N2 · 115200 baud" && u.verdict === "全部通过" && u.checks === "302 / 302", "two stop bits add two real checks and still pass", `${u.scopeConfig} · ${u.checks}`);
  await clickRadio("uartStop", "1", 180);
  await clickRadio("uartBaud", "921600", 180);
  u = await ui();
  check(u.scopeConfig === "8N1 · 921600 baud" && u.verdict === "全部通过" && u.scopeDuration.includes("28.21"), "921600 baud rescales the real waveform duration", `${u.scopeConfig} · ${u.scopeDuration}`);
  await clickRadio("uartBaud", "115200", 180);
  await setInput("#uartPayload", "41 42 43", 320);
  u = await ui();
  check(u.ascii === '"ABC"' && u.verdict === "全部通过" && u.checks === "313 / 313" && u.scopeDuration.includes("321.2"), "three editable payload bytes redraw the scope and grow the check count to 313", `${u.ascii} · ${u.checks} · ${u.scopeDuration}`);
  const validPng = await evaluate(`document.querySelector('#waveCanvas').toDataURL()`);
  await setInput("#uartPayload", "4Z", 260);
  u = await ui();
  const invalidPng = await evaluate(`document.querySelector('#waveCanvas').toDataURL()`);
  check(u.runStatus.includes("输入有误") && u.runState === "invalid" && u.ariaInvalid === "true" && u.uartError.includes("4Z"), "malformed hex shows inline validation and an invalid status", `${u.runStatus} · ${u.uartError}`);
  check(u.checks === "313 / 313" && u.verdict === "全部通过" && invalidPng === validPng, "invalid input keeps the previous valid waveform, verdict and canvas pixels intact");
  await setInput("#uartPayload", "48 69", 320);
  u = await ui();
  check(!u.ariaInvalid && !u.uartError && u.checks === "300 / 300" && u.ascii === '"Hi"', "fixing the payload clears the error and reruns automatically", `${u.checks} · ${u.ascii}`);
  await scrollTo("#assert", 15);
  await screenshot("desktop-assert-pass.png");

  /* ══════════════════ SPI protocol path ══════════════════ */
  await scrollTo("#bench", 20);
  await click('.proto-tab[data-protocol="spi"]');
  await sleep(180);
  u = await ui();
  check(u.verdict === "全部通过" && u.checks === "1600 / 1600" && u.groups === "9 / 9" && u.rows.length === 9, "SPI mode boots clean with 1600 checks in 9 groups", `${u.checks} / ${u.groups}`);
  check(u.scopeProtocol === "SPI" && u.scopeConfig === "MODE 0 · 1 MHz · MSB" && u.scopeDuration.includes("21.5"), "SPI scope names mode, frequency, order and 21.5 µs duration", `${u.scopeConfig} · ${u.scopeDuration}`);
  check(u.rows[0].id === "S01" && u.detailTitle.includes("片选边界") && u.badge === "PASS" && u.faultOptions.length === 4, "SPI selects S01 and offers four stimulus choices");
  check(u.protocolHint.includes("CPOL=0") && u.protocolHint.includes("CPHA=0") && u.protocolHint.includes("前沿采样"), "SPI Mode 0 hint explains idle clock and sample edge", u.protocolHint);
  await screenshot("desktop-spi.png");
  await clickRadio("spiMode", "3", 180);
  u = await ui();
  check(u.scopeConfig === "MODE 3 · 1 MHz · MSB" && u.protocolHint.includes("CPOL=1") && u.protocolHint.includes("CPHA=1") && u.protocolHint.includes("后沿采样") && u.verdict === "全部通过", "SPI Mode 3 updates hint, scope and verdict", `${u.scopeConfig} · ${u.protocolHint}`);
  await clickRadio("spiClock", "500", 180);
  await clickRadio("spiOrder", "lsb", 180);
  u = await ui();
  check(u.scopeConfig === "MODE 3 · 500 kHz · LSB" && u.scopeDuration.includes("43") && u.verdict === "全部通过" && u.checks === "1600 / 1600", "Mode 3 + 500 kHz + LSB rebuilds a clean 43 µs waveform", `${u.scopeConfig} · ${u.scopeDuration}`);
  await clickRadio("spiMode", "0", 180);
  await clickRadio("spiClock", "1000", 180);
  await clickRadio("spiOrder", "msb", 180);
  await selectValue("#faultSelect", "mosi-bit", 160);
  u = await ui();
  check(u.scopeConfig === "MODE 0 · 1 MHz · MSB" && u.checks === "1598 / 1600" && u.groups === "7 / 9", "MOSI D3 flip fails two checks in two groups (1598 / 1600)", `${u.checks} · ${u.groups}`);
  check(u.detailTitle === "MOSI 建立与采样" && u.badge === "FAIL" && u.expected === "0" && u.observed === "1", "MOSI fault is traced to the expected D3 mismatch", `${u.detailTitle} ${u.expected}/${u.observed}`);
  await selectValue("#faultSelect", "miso-stuck", 160);
  u = await ui();
  check(u.checks === "1590 / 1600" && u.groups === "7 / 9" && u.detailTitle === "MISO 同步回读" && u.expected === "1" && u.observed === "0", "MISO stuck-low produces 10 failed checks, first shown in S05", `${u.checks} · ${u.detailTitle} ${u.expected}/${u.observed}`);
  await selectValue("#faultSelect", "cs-stuck", 160);
  u = await ui();
  check(u.checks === "1597 / 1600" && u.groups === "7 / 9" && u.detailTitle.includes("片选边界"), "CS not released fails S01 and S07 for 1597 / 1600", `${u.checks} · ${u.detailTitle}`);
  await selectValue("#faultSelect", "none", 160);
  await setInput("#spiRx", "5A", 280);
  u = await ui();
  check(u.runState === "invalid" && u.runStatus.includes("输入有误") && u.spiError.includes("必须等长") && u.checks === "1600 / 1600", "unequal SPI TX/RX lengths surface an inline error and preserve the valid run", `${u.runStatus} · ${u.spiError}`);
  const spiAria = await evaluate(`JSON.stringify([document.querySelector('#spiTx').getAttribute('aria-invalid'),document.querySelector('#spiRx').getAttribute('aria-invalid')])`);
  check(spiAria === '["true","true"]', "both SPI length fields are marked invalid", spiAria);
  await setInput("#spiRx", "5A C3", 300);
  u = await ui();
  check(u.runState === "pass" && u.checks === "1600 / 1600" && !u.spiError && u.verdict === "全部通过", "restoring equal SPI lengths clears the error and reruns", u.runStatus);

  /* ══════════════════ fusion map + final static snapshot ══════════════════ */
  await scrollTo("#fusion", 12);
  await screenshot("desktop-fusion.png");
  const fusion = await evaluate(`(() => ({
    cards: document.querySelectorAll('.fusion-card').length,
    repoLinks: [...document.querySelectorAll('#fusion .fusion-sources a[href*="github.com/"]')].map((a) => a.href),
    external: [...document.querySelectorAll('link[rel="stylesheet"], script[src], img[src^="http"]')].length,
    credit: document.querySelector('#fusion').textContent.includes('FUSION.md')
  }))()`);
  check(fusion.cards === 3 && fusion.repoLinks.length === 7 && fusion.external === 0 && fusion.credit, "fusion map renders three disciplines and seven attributed source links with no external assets", JSON.stringify(fusion));

  /* ══════════════════ responsive / mobile ══════════════════ */
  await reload(); // start the mobile gallery from the clean default UART state and no stale canvas focus
  await setViewport(390, 844, true, 1);
  await sleep(300);
  await evaluate("window.scrollTo(0, 0)");
  await sleep(140);
  u = await ui();
  const mobile = await evaluate(`(() => {
    const nav = getComputedStyle(document.querySelector('.main-nav')).display;
    const c = document.querySelector('#waveCanvas'); const r = c.getBoundingClientRect();
    const h1 = document.querySelector('h1').getBoundingClientRect();
    const btn = document.querySelector('.hero-actions .btn-primary').getBoundingClientRect();
    return { nav, innerW: innerWidth, scrollW: document.documentElement.scrollWidth, canvas: [Math.round(r.width), Math.round(r.height), c.width, c.height], h1: [Math.round(h1.width), Math.round(h1.height)], btn: [Math.round(btn.width), Math.round(btn.height)] };
  })()`);
  check(mobile.scrollW === mobile.innerW && mobile.innerW === 390 && u.overflow === 0, "390px mobile has no horizontal overflow", JSON.stringify(mobile));
  check(mobile.nav === "none" && mobile.h1[0] <= 390 && mobile.btn[0] > 100, "mobile collapses desktop nav and keeps a large headline and primary CTA");
  check(mobile.canvas[0] > 300 && mobile.canvas[0] < 380 && mobile.canvas[2] === mobile.canvas[0] && mobile.canvas[3] === mobile.canvas[1], "mobile canvas is redrawn at the real responsive CSS size", JSON.stringify(mobile.canvas));
  await screenshot("mobile-hero.png");
  await evaluate(`window.scrollTo({ top: document.querySelector('#scope').getBoundingClientRect().top + window.scrollY - 72, behavior: 'instant' })`);
  await sleep(220);
  await screenshot("mobile-scope.png");
  await scrollTo("#assert", 0);
  await screenshot("mobile-assert.png");
  await scrollTo("#fusion", 0);
  await screenshot("mobile-fusion.png");
  check((await ui()).overflow === 0, "mobile scroll positions stay overflow-free");

  // Real touch on the zoom button (not a synthetic element.click).
  await scrollTo("#bench", 20);
  await evaluate(`window.scrollTo({ top: document.querySelector('#scope').getBoundingClientRect().top + window.scrollY - 72, behavior: 'instant' })`);
  await sleep(180);
  const zoomRect = await evaluate(`(() => { const r = document.querySelector('#zoomIn').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: zoomRect.x, y: zoomRect.y, radiusX: 2, radiusY: 2, force: 1, id: 1 }] });
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await sleep(220);
  const afterTouch = await ui();
  check(/×/.test(afterTouch.viewRange), "real touch on the zoom control changes the time window", afterTouch.viewRange);

  // Common responsive widths: only horizontal overflow is asserted here.
  for (const width of [320, 768, 1024, 1280, 1440]) {
    await setViewport(width, 900, width < 700, 1);
    await sleep(180);
    const metrics = await evaluate(`({ inner: innerWidth, scroll: document.documentElement.scrollWidth, overflow: document.documentElement.scrollWidth - innerWidth })`);
    check(metrics.overflow === 0 && metrics.inner === width, `${width}px viewport has zero horizontal overflow`, JSON.stringify(metrics));
  }
  await setViewport(1440, 1000, false, 1);
  await sleep(200);
  await reload();

  check(externalRequests.length === 0, "the page made zero external HTTP(S) requests", externalRequests.join(", "));
  check(exceptions.length === 0 && consoleErrors.length === 0, "no uncaught exceptions or console errors across the full run", JSON.stringify([exceptions, consoleErrors]));
} finally {
  if (ownedBrowser) {
    try { await cdp.send("Browser.close"); } catch { /* ignore */ }
    await sleep(250);
    try { if (spawned) spawned.kill(); } catch { /* ignore */ }
    if (tempProfile) {
      for (let i = 0; i < 5; i++) {
        try { await rm(tempProfile, { recursive: true, force: true }); break; } catch { await sleep(200); }
      }
    }
  }
  cdp.close();
}

if (failures.length) {
  console.error(`\nFAILED CHECKS (${failures.length}):`);
  for (const f of failures) console.error(" - " + f);
  process.exitCode = 1;
} else {
  console.log(`PASS ${passed} checks${makeShots ? " · screenshots → docs/screenshots" : ""}`);
}
