#!/usr/bin/env node
// verify.mjs — headless Chrome CDP verification harness for Supergif in a tab.
//   node verify.mjs                                             serve locally and verify
//   node verify.mjs --url https://gucasbot.github.io/supergif/  verify deployed copy

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const liveUrl = opt("--url");
const OUT = path.resolve(ROOT, opt("--out") || "verify-out");
fs.mkdirSync(OUT, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function record(id, name, ok, detail, ms = 0) {
  results.push({ id, name, ok, detail, ms });
  console.log((ok ? "PASS" : "FAIL") + "  " + id + "  " + name + " (" + Math.round(ms) + " ms)\n      " + detail);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".wasm": "application/wasm", ".json": "application/json", ".png": "image/png",
  ".svg": "image/svg+xml", ".mp4": "video/mp4", ".xml": "application/xml", ".txt": "text/plain; charset=utf-8",
};

function startServer() {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p.endsWith("/")) p += "index.html";
    const file = path.normalize(path.join(ROOT, p));
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end("Not found"); return;
    }
    const ext = path.extname(file);
    const stat = fs.statSync(file);
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range);
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Number(m[2]) : stat.size - 1;
        res.writeHead(206, {
          "Content-Range": "bytes " + start + "-" + end + "/" + stat.size,
          "Accept-Ranges": "bytes",
          "Content-Length": end - start + 1,
          "Content-Type": MIME[ext] || "application/octet-stream",
        });
        fs.createReadStream(file, { start, end }).pipe(res);
        return;
      }
    }
    res.writeHead(200, {
      "Content-Length": stat.size,
      "Accept-Ranges": "bytes",
      "Content-Type": MIME[ext] || "application/octet-stream",
    });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, url: "http://127.0.0.1:" + server.address().port + "/" }));
  });
}

async function launchChrome() {
  const chromeBin = opt("--chrome") || "/usr/bin/google-chrome";
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "supergif-cdp-"));
  const proc = spawn(chromeBin, [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--remote-debugging-port=0", "--user-data-dir=" + userDataDir, "--window-size=1280,800", "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let wsUrl = null;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome CDP timeout")), 15000);
    const onData = (chunk) => {
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(chunk.toString());
      if (m) { wsUrl = m[1]; clearTimeout(timer); resolve(); }
    };
    proc.stderr.on("data", onData);
    proc.stdout.on("data", onData);
    proc.on("exit", (code) => { clearTimeout(timer); reject(new Error("Chrome exited early: " + code)); });
  });
  return { proc, wsUrl, userDataDir };
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.pending = new Map(); this.handlers = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of (this.handlers.get(msg.method) || [])) fn(msg.params);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  on(method, fn) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(fn); }
  async eval(expr) {
    const res = await this.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result?.value;
  }
  async screenshot(outPath) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(outPath, Buffer.from(data, "base64"));
  }
}

async function connectPage(browserWsUrl) {
  const bws = new WebSocket(browserWsUrl);
  await new Promise((r) => bws.addEventListener("open", r));
  const browser = new CDP(bws);
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const port = new URL(browserWsUrl).port;
  const targets = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json();
  const pageTarget = targets.find((t) => t.id === targetId);
  const pws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((r) => pws.addEventListener("open", r));
  const page = new CDP(pws);
  await Promise.all([
    page.send("Page.enable"), page.send("Runtime.enable"), page.send("Network.enable"),
    page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }),
  ]);
  return { browser, page, bws, pws };
}

async function waitFor(page, expr, timeoutMs = 30000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    const val = await page.eval(expr);
    if (val) return val;
    await sleep(80);
  }
  throw new Error("Timed out waiting for: " + expr);
}

let srv = null, chrome = null, conns = null;
try {
  let targetUrl = liveUrl;
  if (!targetUrl) { srv = await startServer(); targetUrl = srv.url; }
  if (!targetUrl.endsWith("/")) targetUrl += "/";
  console.log("Target URL:", targetUrl);

  chrome = await launchChrome();
  conns = await connectPage(chrome.wsUrl);
  const { page } = conns;
  const consoleErrors = [], pageErrors = [], failedRequests = [];

  page.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error") consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(" "));
  });
  page.on("Runtime.exceptionThrown", (p) => {
    pageErrors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
  });
  page.on("Network.responseReceived", (p) => {
    if (p.response.status >= 400 && !p.response.url.endsWith("/favicon.ico")) failedRequests.push(p.response.status + " " + p.response.url);
  });
  page.on("Network.loadingFailed", (p) => {
    if (!p.canceled) failedRequests.push("FAIL " + p.errorText);
  });

  // T1: Cold boot + WASM ready
  const tBoot = performance.now();
  await page.send("Page.navigate", { url: targetUrl });
  await waitFor(page, 'document.getElementById("wasm-status")?.textContent?.includes("READY")', 15000);
  const bootMs = performance.now() - tBoot;
  const landingOverflow = await page.eval("document.documentElement.scrollWidth > window.innerWidth");
  record("T1", "Cold boot + WASM ready", !landingOverflow && consoleErrors.length === 0 && pageErrors.length === 0, "boot=" + Math.round(bootMs) + "ms overflow=" + landingOverflow, bootMs);

  // T2: SEO metadata, JSON-LD & static assets
  const tSeo = performance.now();
  const seo = await page.eval('(() => {' +
    'const title = document.title;' +
    'const desc = document.querySelector("meta[name=description]")?.content || "";' +
    'const canonical = document.querySelector("link[rel=canonical]")?.href || "";' +
    'const ogImg = document.querySelector("meta[property=\\"og:image\\"]")?.content || "";' +
    'const twCard = document.querySelector("meta[name=\\"twitter:card\\"]")?.content || "";' +
    'const ldTypes = [...document.querySelectorAll("script[type=\\"application/ld+json\\"]")].map(s => JSON.parse(s.textContent)["@type"]);' +
    'return { title, desc, canonical, ogImg, twCard, ldTypes };' +
    '})()');
  const assetChecks = await Promise.all(["og-image.png", "favicon.svg", "robots.txt", "sitemap.xml"].map(async (f) => ({ f, status: (await fetch(targetUrl + f)).status })));
  const seoOk = seo.title.includes("Video to GIF") && seo.desc.length > 60 && seo.canonical === "https://gucasbot.github.io/supergif/" && seo.ogImg.endsWith("/og-image.png") && seo.twCard === "summary_large_image" && seo.ldTypes.includes("SoftwareApplication") && seo.ldTypes.includes("FAQPage") && assetChecks.every((a) => a.status === 200);
  record("T2", "SEO metadata, JSON-LD & static assets", seoOk, "ldTypes=" + seo.ldTypes.join(",") + " assets=" + assetChecks.map((a) => a.f + ":" + a.status).join(" "), performance.now() - tSeo);

  await page.screenshot(path.join(OUT, "desktop-1280-landing.png"));

  // T3: Load built-in sample clip
  const tSample = performance.now();
  await page.eval('document.querySelector(".sample-card[data-name=\\"kinetic-orbit.mp4\\"]").click()');
  await waitFor(page, '!document.getElementById("studio-view").hidden && document.getElementById("source-video").videoWidth > 0', 10000);
  const specs = await page.eval('document.getElementById("file-specs").textContent');
  const trimText = await page.eval('document.getElementById("trim-range-text").textContent');
  record("T3", "Load built-in sample clip", specs.includes("640×360") && trimText.includes("3.00s"), specs + " | trim=" + trimText, performance.now() - tSample);

  // T4: Controls & trim interactions
  const tCtrl = performance.now();
  await page.eval('document.querySelector(".preset-btn[data-preset=\\"discord\\"]").click()');
  const discordDims = await page.eval('document.getElementById("dims-preview").textContent');
  await page.eval('document.querySelector(".fps-btn[data-fps=\\"10\\"]").click()');
  const frames10 = await page.eval('document.getElementById("budget-frames").textContent');
  await page.eval('document.querySelector(".preset-btn[data-preset=\\"social\\"]").click()');
  await page.eval('(() => { const h = document.getElementById("trim-handle-end"); h.focus(); h.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); })()');
  const trimmedDur = await page.eval('document.getElementById("trim-dur-text").textContent');
  await page.eval('document.getElementById("btn-reset-trim").click()');
  const resetDur = await page.eval('document.getElementById("trim-dur-text").textContent');
  const ctrlOk = discordDims.includes("480 × 270") && frames10.startsWith("30 frames") && trimmedDur === "2.90s" && resetDur === "3.00s";
  record("T4", "Presets, FPS pills & trim keyboard controls", ctrlOk, "discord=" + discordDims + " fps10=" + frames10 + " trim=" + trimmedDur + "->" + resetDur, performance.now() - tCtrl);

  // T5: End-to-end WASM GIF encode
  const tEnc = performance.now();
  await page.eval('document.getElementById("btn-encode").click()');
  await waitFor(page, '!document.getElementById("result-bar").hidden && window.__supergifStats', 45000);
  await waitFor(page, 'document.getElementById("gif-preview").naturalWidth > 0', 5000);
  const encInfo = await page.eval('(() => ({ stats: window.__supergifStats, naturalW: document.getElementById("gif-preview").naturalWidth, naturalH: document.getElementById("gif-preview").naturalHeight, dlHref: document.getElementById("btn-download").href }))()');
  const encOk = encInfo.stats.header === "GIF89a" && encInfo.stats.trailer === 0x3b && encInfo.stats.gifSize > 1000 && encInfo.stats.frames === 60 && encInfo.naturalW === 640 && encInfo.naturalH === 360 && encInfo.dlHref.startsWith("blob:");
  record("T5", "End-to-end WASM GIF encode (640×360, 20fps, 3s, r1.5)", encOk, "size=" + encInfo.stats.gifSize + "B decode=" + encInfo.stats.decodeMs + "ms encode=" + encInfo.stats.encodeMs + "ms total=" + encInfo.stats.totalMs + "ms header=" + encInfo.stats.header, performance.now() - tEnc);

  await page.screenshot(path.join(OUT, "desktop-1280-result.png"));

  // T6: Side-by-Side compare mode
  await page.eval('document.getElementById("tab-compare").click()');
  await sleep(150);
  const compareOk = await page.eval('!document.getElementById("pane-compare").hidden && document.getElementById("compare-gif").naturalWidth === 640');
  record("T6", "Side-by-Side compare mode", compareOk, "compareVisible=" + compareOk, 150);
  await page.eval('document.getElementById("tab-gif").click()');
  await sleep(100);

  // 1920x1080 screenshot
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  await page.screenshot(path.join(OUT, "desktop-1920-result.png"));

  // T7: Mobile 390x844 layout
  await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(150);
  const mobCheck = await page.eval('(() => { const pill = getComputedStyle(document.querySelector(".brand-pill")).display; const tabs = [...document.querySelectorAll(".stage-tab")].map(t => t.getBoundingClientRect().height); const stageW = document.querySelector(".stage-card").getBoundingClientRect().width; return { overflow: document.documentElement.scrollWidth > window.innerWidth, pillHidden: pill === "none", maxTabH: Math.max(...tabs), stageW: Math.round(stageW) }; })()');
  await page.screenshot(path.join(OUT, "mobile-390-result.png"));
  const mobOk = !mobCheck.overflow && mobCheck.pillHidden && mobCheck.maxTabH <= 36 && mobCheck.stageW >= 320;
  record("T7", "Mobile 390×844 layout (single-col, single-row tabs, no overflow)", mobOk, JSON.stringify(mobCheck), 150);

  // T8: Cleanliness
  const clean = consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0;
  record("T8", "Zero console, page, or network errors", clean, "consoleErrs=" + consoleErrors.length + " pageErrs=" + pageErrors.length + " netFails=" + failedRequests.length + (clean ? "" : " | " + [...consoleErrors, ...pageErrors, ...failedRequests].join("; ")), 0);

  console.log("\nBENCHMARK_JSON=" + JSON.stringify({ coldBootMs: Math.round(bootMs), ...encInfo.stats }));
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    console.error("\nFAILED CHECKS:", failed.map((f) => f.id + " " + f.name).join(", "));
    process.exitCode = 1;
  } else {
    console.log("\nALL " + results.length + " CHECKS PASSED.");
  }
} finally {
  try { conns?.pws?.close(); } catch {}
  try { conns?.bws?.close(); } catch {}
  try { chrome?.proc?.kill(); } catch {}
  try { if (chrome?.userDataDir) fs.rmSync(chrome.userDataDir, { recursive: true, force: true }); } catch {}
  try { srv?.server?.close(); } catch {}
}
