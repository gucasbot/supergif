#!/usr/bin/env node
// verify.mjs — headless Chrome CDP verification harness for supergif.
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
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message));
          else p.resolve(msg.result);
        }
      } else if (msg.method) {
        for (const fn of this.handlers.get(msg.method) || []) fn(msg.params);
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
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result?.value;
  }
  async screenshot(outPath, fullPage = false) {
    const { data } = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: fullPage });
    fs.writeFileSync(outPath, Buffer.from(data, "base64"));
  }
}

async function connectTarget(browserWsUrl) {
  const bws = new WebSocket(browserWsUrl);
  await new Promise((r, j) => { bws.onopen = r; bws.onerror = j; });
  const browser = new CDP(bws);
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  const listUrl = browserWsUrl.replace(/^ws:/, "http:").replace(/\/devtools\/browser\/.*/, "/json/list");
  const targets = await (await fetch(listUrl)).json();
  const t = targets.find((x) => x.id === targetId);
  const pws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => { pws.onopen = r; pws.onerror = j; });
  return { bws, pws, page: new CDP(pws) };
}

async function waitFor(page, expr, timeoutMs = 20000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if (await page.eval(expr)) return performance.now() - t0;
    await sleep(60);
  }
  throw new Error("Timed out waiting for: " + expr);
}

let srv = null, chrome = null, conns = null;
try {
  const targetUrl = liveUrl || (srv = await startServer()).url;
  console.log("Verifying:", targetUrl);
  chrome = await launchChrome();
  conns = await connectTarget(chrome.wsUrl);
  const { page } = conns;

  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Network.enable");
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 2, mobile: false });

  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  page.on("Runtime.consoleAPICalled", (p) => {
    if (p.type === "error") consoleErrors.push(p.args.map((a) => a.value ?? a.description).join(" "));
  });
  page.on("Runtime.exceptionThrown", (p) => {
    pageErrors.push(p.exceptionDetails.exception?.description || p.exceptionDetails.text);
  });
  page.on("Network.loadingFailed", (p) => {
    if (p.canceled) return;
    failedRequests.push(p.errorText + " (" + p.type + ")");
  });

  // T1: Cold boot + WASM ready
  const t0 = performance.now();
  await page.send("Page.navigate", { url: targetUrl });
  await waitFor(page, 'document.readyState === "complete" && window.__supergifReady === true', 15000);
  const bootMs = performance.now() - t0;
  await page.screenshot(path.join(OUT, "desktop-1280-landing.png"));
  record("T1", "Cold load + WASM worker ready", true, "wasm ready in " + Math.round(bootMs) + " ms", bootMs);

  // T2: SEO & accurate benchmark copy
  const seo = await page.eval(`(() => {
    const ld = [...document.querySelectorAll('script[type="application/ld+json"]')].map(s => JSON.parse(s.textContent)['@type']);
    const benchText = document.querySelector('table.bench')?.textContent || "";
    return {
      title: document.title,
      descLen: document.querySelector('meta[name="description"]')?.content?.length || 0,
      canonical: document.querySelector('link[rel="canonical"]')?.href || "",
      ogImage: document.querySelector('meta[property="og:image"]')?.content || "",
      ld,
      faqCount: document.querySelectorAll('#faq details').length,
      hasAccurateSavings: benchText.includes("25.8% smaller") && benchText.includes("30.7% smaller") && benchText.includes("32.2% smaller"),
      hasWrongLarger: benchText.includes("+25.8% larger") || benchText.includes("+30.7% larger"),
    };
  })()`);
  const seoOk = seo.title.toLowerCase().includes("supergif") && seo.descLen > 80 && seo.canonical.includes("gucasbot.github.io/supergif") && seo.ogImage.endsWith("og-image.png") && seo.ld.includes("SoftwareApplication") && seo.ld.includes("FAQPage") && seo.faqCount >= 5 && seo.hasAccurateSavings && !seo.hasWrongLarger;
  record("T2", "SEO metadata, JSON-LD & accurate benchmark wording", seoOk, JSON.stringify(seo), 0);

  // T3: Anti-slop design assertions (Lucas-style Direct Web Tool)
  const design = await page.eval(`(() => {
    const bodyBg = getComputedStyle(document.body).backgroundColor;
    const h1Font = getComputedStyle(document.querySelector('h1')).fontFamily;
    const linkColor = getComputedStyle(document.querySelector('.intro a')).color;
    const cssText = [...document.styleSheets].flatMap(s => { try { return [...s.cssRules].map(r => r.cssText); } catch { return []; } }).join(" ");
    return {
      marker: document.body.dataset.design || "",
      bodyBg,
      h1Font,
      linkColor,
      hasBrandPill: !!document.querySelector(".brand-pill"),
      hasBenchGrid: !!document.querySelector(".bench-grid"),
      hasCreamBg: /f4f3ef|244,\s*243,\s*239/i.test(cssText),
      hasSignalOrange: /ff5420|255,\s*84,\s*32/i.test(cssText),
    };
  })()`);
  const designOk = design.marker === "lucas-direct-v2" && design.bodyBg === "rgb(255, 255, 255)" && !design.hasBrandPill && !design.hasBenchGrid && !design.hasCreamBg && !design.hasSignalOrange;
  record("T3", "Anti-slop design check (pure white, no orange/cream/pills/cards)", designOk, JSON.stringify(design), 0);

  // T4: Load built-in sample clip (sunset.mp4)
  const tSample = performance.now();
  await page.eval(`document.querySelector('.sample-link[data-name="sunset.mp4"]').click()`);
  await waitFor(page, 'document.body.classList.contains("active") && !document.getElementById("studio-view").hidden && document.getElementById("source-video").videoWidth === 640', 10000);
  const sampleInfo = await page.eval('({ arrow: document.getElementById("file-arrow").textContent, trim: document.getElementById("trim-text").textContent, srcTab: document.getElementById("tab-source").textContent })');
  const sampleOk = sampleInfo.arrow === "sunset.mp4 → sunset.gif" && sampleInfo.trim.includes("3.0s") && sampleInfo.srcTab === "Original MP4";
  record("T4", "Load built-in sample clip (sunset.mp4)", sampleOk, JSON.stringify(sampleInfo), performance.now() - tSample);

  // T5: Controls & trim keyboard interactions
  const tCtrl = performance.now();
  await page.eval('(() => { const s = document.getElementById("preset-select"); s.value = "tiny"; s.dispatchEvent(new Event("change")); })()');
  const tinyState = await page.eval('({ w: document.getElementById("width-select").value, fps: document.getElementById("fps-select").value, rate: document.getElementById("rate-val").textContent })');
  await page.eval('(() => { const s = document.getElementById("preset-select"); s.value = "balanced"; s.dispatchEvent(new Event("change")); })()');
  await page.eval('(() => { const h = document.getElementById("trim-handle-end"); h.focus(); h.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); })()');
  const trimmedText = await page.eval('document.getElementById("trim-text").textContent');
  await page.eval('document.getElementById("btn-reset-trim").click()');
  const resetText = await page.eval('document.getElementById("trim-text").textContent');
  const ctrlOk = tinyState.w === "360" && tinyState.fps === "10" && tinyState.rate === "4.0" && trimmedText.includes("2.9s") && resetText.includes("3.0s");
  record("T5", "Presets, Width/FPS/Rate selects & trim keyboard controls", ctrlOk, JSON.stringify({ tinyState, trimmedText, resetText }), performance.now() - tCtrl);

  // T6: End-to-end WASM GIF encode
  const tEnc = performance.now();
  await page.eval('document.getElementById("btn-encode").click()');
  await waitFor(page, '!!window.__supergifStats && !document.getElementById("btn-download").hidden', 45000);
  await waitFor(page, 'document.getElementById("gif-preview").naturalWidth > 0', 5000);
  const encInfo = await page.eval('({ stats: window.__supergifStats, naturalW: document.getElementById("gif-preview").naturalWidth, naturalH: document.getElementById("gif-preview").naturalHeight, resultText: document.getElementById("result-info").textContent, btnText: document.getElementById("btn-encode").textContent, dlHref: document.getElementById("btn-download").href })');
  const encOk = encInfo.stats.header === "GIF89a" && encInfo.stats.trailer === 0x3b && encInfo.naturalW === 640 && encInfo.naturalH === 360 && encInfo.stats.gifSize > 10000 && encInfo.btnText === "Re-encode" && encInfo.dlHref.startsWith("blob:");
  await page.screenshot(path.join(OUT, "desktop-1280-result.png"));
  record("T6", "End-to-end Rust WASM GIF89a encode", encOk, "size=" + Math.round(encInfo.stats.gifSize / 1024) + "KB decode=" + encInfo.stats.decodeMs + "ms encode=" + encInfo.stats.encodeMs + "ms | " + encInfo.resultText, performance.now() - tEnc);

  // T7: Preview tabs + 1920x1080 desktop layout
  await page.eval('document.getElementById("tab-compare").click()');
  await sleep(100);
  const compareOk = await page.eval('!document.getElementById("pane-compare").hidden && document.getElementById("compare-gif").naturalWidth === 640');
  await page.eval('document.getElementById("tab-gif").click()');
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
  await sleep(100);
  const desk1920 = await page.eval('document.documentElement.scrollWidth <= window.innerWidth');
  await page.screenshot(path.join(OUT, "desktop-1920-result.png"));
  record("T7", "Side-by-side tab & 1920×1080 desktop layout", compareOk && desk1920, "compare=" + compareOk + " noOverflow1920=" + desk1920, 200);

  // T8: Mobile 390x844 layout
  await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(150);
  const mobCheck = await page.eval('(() => { const tabs = [...document.querySelectorAll(".view-tab")].map(t => t.getBoundingClientRect().height); const frameW = document.querySelector(".preview-frame").getBoundingClientRect().width; return { overflow: document.documentElement.scrollWidth > window.innerWidth, maxTabH: Math.round(Math.max(...tabs)), frameW: Math.round(frameW) }; })()');
  await page.screenshot(path.join(OUT, "mobile-390-result.png"));
  const mobOk = !mobCheck.overflow && mobCheck.maxTabH <= 28 && mobCheck.frameW >= 320;
  record("T8", "Mobile 390×844 layout (single-row tabs, no overflow)", mobOk, JSON.stringify(mobCheck), 150);

  // T9: Cleanliness
  const clean = consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0;
  record("T9", "Zero console, page, or network errors", clean, "consoleErrs=" + consoleErrors.length + " pageErrs=" + pageErrors.length + " netFails=" + failedRequests.length + (clean ? "" : " | " + [...consoleErrors, ...pageErrors, ...failedRequests].join("; ")), 0);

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
