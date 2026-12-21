// supergif — local Rust WebAssembly GIF89a encoder

const MAX_CLIP_SECONDS = 15;
const MIN_CLIP_SECONDS = 0.2;

const PRESETS = {
  balanced: { width: 640, fps: 20, rate: 1.5 },
  social:   { width: 480, fps: 20, rate: 2.5 },
  crisp:    { width: 640, fps: 20, rate: 0.5 },
  tiny:     { width: 360, fps: 10, rate: 4.0 },
};

const WIDTH_CHOICES = [960, 800, 640, 480, 360, 320, 240];

const $ = (id) => document.getElementById(id);

const els = {
  globalOverlay: $("global-drop-overlay"),
  wasmStatus: $("wasm-status"),
  dropView: $("drop-view"),
  dropzone: $("dropzone"),
  fileInput: $("file-input"),
  btnChooseAnother: $("btn-choose-another"),
  studioView: $("studio-view"),
  widthSelect: $("width-select"),
  fpsSelect: $("fps-select"),
  rateRange: $("rate-range"),
  rateVal: $("rate-val"),
  presetSelect: $("preset-select"),
  trimTrack: $("trim-track"),
  trimWindow: $("trim-window"),
  trimHandleStart: $("trim-handle-start"),
  trimHandleEnd: $("trim-handle-end"),
  trimPlayhead: $("trim-playhead"),
  trimText: $("trim-text"),
  btnResetTrim: $("btn-reset-trim"),
  capNotice: $("cap-notice"),
  errorBanner: $("error-banner"),
  tabGif: $("tab-gif"),
  tabSource: $("tab-source"),
  tabCompare: $("tab-compare"),
  fileArrow: $("file-arrow"),
  progressTray: $("progress-tray"),
  progressLabel: $("progress-label"),
  progressPct: $("progress-pct"),
  progressFill: $("progress-fill"),
  btnCancel: $("btn-cancel"),
  paneGif: $("pane-gif"),
  paneSource: $("pane-source"),
  paneCompare: $("pane-compare"),
  gifPreview: $("gif-preview"),
  sourceVideo: $("source-video"),
  compareVideo: $("compare-video"),
  compareGif: $("compare-gif"),
  compareSrcLabel: $("compare-src-label"),
  resultBar: $("result-bar"),
  resultInfo: $("result-info"),
  btnEncode: $("btn-encode"),
  btnDownload: $("btn-download"),
};

const state = {
  file: null,
  fileName: "",
  fileSize: 0,
  videoUrl: null,
  gifUrl: null,
  gifBytes: null,
  srcWidth: 640,
  srcHeight: 360,
  duration: 0,
  trimStart: 0,
  trimEnd: 0,
  width: 640,
  fps: 20,
  rate: 1.5,
  activePreset: "balanced",
  activeTab: "source",
  encoding: false,
  cancelled: false,
  jobId: 0,
  lastEncodedKey: null,
  lastStats: null,
  wasmReady: false,
};

let worker = null;
function spawnWorker() {
  if (worker) worker.terminate();
  worker = new Worker("./worker.js");
  worker.postMessage({ type: "warmup" });
  worker.addEventListener("message", (e) => {
    if (e.data && e.data.type === "ready") {
      state.wasmReady = true;
      window.__supergifReady = true;
      if (els.wasmStatus) els.wasmStatus.textContent = "wasm: ready (108 KB)";
    }
  });
  return worker;
}
spawnWorker();

function fmtBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + " KB";
  return (n / (1024 * 1024)).toFixed(2) + " MB";
}

function fmtSecShort(s) {
  return s.toFixed(1) + "s";
}

function computeHeight(w) {
  const ratio = state.srcHeight / Math.max(1, state.srcWidth);
  return Math.max(2, Math.round((w * ratio) / 2) * 2);
}

function fileExtLabel(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || "");
  if (!m) return "Video";
  const ext = m[1].toUpperCase();
  return ext === "WEBM" ? "WebM" : ext;
}

function gifOutputName(name) {
  const base = (name || "supergif").replace(/\.[^.]+$/, "") || "supergif";
  return base + ".gif";
}

function settingsKey() {
  return [
    state.trimStart.toFixed(3),
    state.trimEnd.toFixed(3),
    state.width,
    state.fps,
    state.rate.toFixed(2),
  ].join("|");
}

function showError(msg) {
  if (!msg) {
    els.errorBanner.hidden = true;
    els.errorBanner.textContent = "";
  } else {
    els.errorBanner.hidden = false;
    els.errorBanner.textContent = msg;
  }
}

function populateWidthOptions() {
  const maxW = Math.max(160, Math.min(1280, state.srcWidth));
  const vals = new Set();
  for (const w of WIDTH_CHOICES) {
    if (w <= maxW) vals.add(w);
  }
  vals.add(maxW);
  const sorted = [...vals].sort((a, b) => b - a);
  els.widthSelect.innerHTML = "";
  for (const w of sorted) {
    const opt = document.createElement("option");
    opt.value = String(w);
    opt.textContent = w + " px";
    els.widthSelect.appendChild(opt);
  }
}

function detectPreset() {
  const maxW = Math.max(160, Math.min(1280, state.srcWidth));
  for (const [key, p] of Object.entries(PRESETS)) {
    const targetW = Math.min(p.width, maxW);
    if (
      Math.abs(state.width - targetW) <= 2 &&
      state.fps === p.fps &&
      Math.abs(state.rate - p.rate) < 0.05
    ) {
      return key;
    }
  }
  return "custom";
}

function updateResultBar() {
  const h = computeHeight(state.width);
  const selDur = Math.max(MIN_CLIP_SECONDS, state.trimEnd - state.trimStart);
  const frames = Math.max(1, Math.round(selDur * state.fps));
  const hasGif = Boolean(state.lastStats && state.gifUrl);
  const dirty = Boolean(state.lastEncodedKey && state.lastEncodedKey !== settingsKey());

  if (hasGif) {
    const s = state.lastStats;
    const sizePart =
      state.fileSize > 0
        ? s.gifSize < state.fileSize
          ? " (from " + fmtBytes(state.fileSize) + ", -" + Math.round((1 - s.gifSize / state.fileSize) * 100) + "%)"
          : " (source " + fmtBytes(state.fileSize) + ")"
        : "";
    els.resultInfo.innerHTML =
      "<strong>" + fmtBytes(s.gifSize) + "</strong>" +
      sizePart +
      " · " + s.width + "×" + s.height +
      " · " + s.fps + " fps" +
      " · " + s.frames + " frames" +
      " · " + (s.encodeMs / 1000).toFixed(1) + "s";

    els.btnEncode.className = "btn-plain";
    els.btnEncode.textContent = state.encoding ? "Encoding…" : dirty ? "Re-encode*" : "Re-encode";
    els.btnDownload.hidden = false;
  } else {
    els.resultInfo.textContent =
      state.width + "×" + h +
      " · " + state.fps + " fps" +
      " · " + frames + " frames" +
      " · ready to encode";
    els.btnEncode.className = "btn-black";
    els.btnEncode.textContent = state.encoding ? "Encoding…" : "Encode GIF";
    els.btnDownload.hidden = true;
  }
}

function updateControlsUI() {
  if (![...els.widthSelect.options].some((o) => Number(o.value) === state.width)) {
    const opt = document.createElement("option");
    opt.value = String(state.width);
    opt.textContent = state.width + " px";
    els.widthSelect.appendChild(opt);
  }
  els.widthSelect.value = String(state.width);
  els.fpsSelect.value = String(state.fps);
  els.rateRange.value = String(Math.min(6, Math.max(0, state.rate)));
  els.rateVal.textContent = state.rate.toFixed(1);

  const matched = detectPreset();
  state.activePreset = matched;
  els.presetSelect.value = matched;

  updateResultBar();
}

function updateTrimUI() {
  const dur = Math.max(0.01, state.duration);
  const leftPct = (state.trimStart / dur) * 100;
  const widthPct = ((state.trimEnd - state.trimStart) / dur) * 100;
  els.trimWindow.style.left = leftPct + "%";
  els.trimWindow.style.width = Math.max(1, widthPct) + "%";

  const selDur = Math.max(0, state.trimEnd - state.trimStart);
  els.trimText.textContent =
    fmtSecShort(state.trimStart) + " – " + fmtSecShort(state.trimEnd) + " (" + fmtSecShort(selDur) + ")";
  els.trimHandleStart.setAttribute("aria-valuemax", state.duration.toFixed(2));
  els.trimHandleEnd.setAttribute("aria-valuemax", state.duration.toFixed(2));
  els.trimHandleStart.setAttribute("aria-valuenow", state.trimStart.toFixed(2));
  els.trimHandleEnd.setAttribute("aria-valuenow", state.trimEnd.toFixed(2));

  const defaultEnd = Math.min(state.duration, MAX_CLIP_SECONDS);
  const isDefault = Math.abs(state.trimStart) < 0.01 && Math.abs(state.trimEnd - defaultEnd) < 0.01;
  els.btnResetTrim.hidden = isDefault;

  updateControlsUI();
}

function setTab(tab) {
  state.activeTab = tab;
  els.tabGif.classList.toggle("active", tab === "gif");
  els.tabSource.classList.toggle("active", tab === "source");
  els.tabCompare.classList.toggle("active", tab === "compare");
  els.tabGif.setAttribute("aria-selected", String(tab === "gif"));
  els.tabSource.setAttribute("aria-selected", String(tab === "source"));
  els.tabCompare.setAttribute("aria-selected", String(tab === "compare"));

  els.paneGif.hidden = tab !== "gif";
  els.paneSource.hidden = tab !== "source";
  els.paneCompare.hidden = tab !== "compare";

  if (tab === "source") {
    els.compareVideo.pause();
    els.trimPlayhead.hidden = false;
  } else if (tab === "gif") {
    els.sourceVideo.pause();
    els.compareVideo.pause();
    els.trimPlayhead.hidden = true;
  } else if (tab === "compare") {
    els.trimPlayhead.hidden = true;
    els.sourceVideo.pause();
    els.compareVideo.currentTime = state.trimStart;
    els.compareVideo.play().catch(() => {});
  }
}

async function loadVideoBlob(blob, name) {
  showError(null);
  if (state.encoding) cancelEncode();

  if (state.videoUrl) URL.revokeObjectURL(state.videoUrl);
  if (state.gifUrl) {
    URL.revokeObjectURL(state.gifUrl);
    state.gifUrl = null;
    state.gifBytes = null;
  }

  state.file = blob;
  state.fileName = name || "video.mp4";
  state.fileSize = blob.size;
  state.videoUrl = URL.createObjectURL(blob);
  state.lastEncodedKey = null;
  state.lastStats = null;
  window.__supergifStats = null;

  els.tabGif.disabled = true;
  els.tabCompare.disabled = true;
  els.gifPreview.removeAttribute("src");
  els.compareGif.removeAttribute("src");

  await new Promise((resolve, reject) => {
    const v = els.sourceVideo;
    const onLoaded = () => { cleanup(); resolve(); };
    const onErr = () => {
      cleanup();
      reject(new Error("Could not decode this video in your browser. Try an MP4 (H.264), MOV, or WebM clip."));
    };
    const cleanup = () => {
      v.removeEventListener("loadedmetadata", onLoaded);
      v.removeEventListener("error", onErr);
    };
    v.addEventListener("loadedmetadata", onLoaded);
    v.addEventListener("error", onErr);
    v.src = state.videoUrl;
    v.load();
  }).catch((err) => {
    showError(err.message);
    throw err;
  });

  els.compareVideo.src = state.videoUrl;
  state.srcWidth = els.sourceVideo.videoWidth || 640;
  state.srcHeight = els.sourceVideo.videoHeight || 360;
  state.duration = Number.isFinite(els.sourceVideo.duration) && els.sourceVideo.duration > 0
    ? els.sourceVideo.duration
    : 3.0;

  state.trimStart = 0;
  state.trimEnd = Math.min(state.duration, MAX_CLIP_SECONDS);
  els.capNotice.hidden = state.duration <= MAX_CLIP_SECONDS;

  populateWidthOptions();
  const maxW = Math.max(160, Math.min(1280, state.srcWidth));
  state.width = Math.min(PRESETS.balanced.width, maxW);
  state.fps = PRESETS.balanced.fps;
  state.rate = PRESETS.balanced.rate;

  const ext = fileExtLabel(state.fileName);
  els.tabSource.textContent = "Original " + ext;
  els.compareSrcLabel.textContent = "Original " + ext;
  els.fileArrow.textContent = state.fileName + " → " + gifOutputName(state.fileName);

  document.body.classList.add("active");
  els.studioView.hidden = false;
  setTab("source");
  updateTrimUI();

  els.sourceVideo.currentTime = state.trimStart;
  els.sourceVideo.play().catch(() => {});
}

function onVideoTimeUpdate() {
  const v = els.sourceVideo;
  if (v.currentTime < state.trimStart || v.currentTime >= state.trimEnd) {
    v.currentTime = state.trimStart;
  }
  const pct = (v.currentTime / Math.max(0.01, state.duration)) * 100;
  els.trimPlayhead.style.left = Math.max(0, Math.min(100, pct)) + "%";
}

els.sourceVideo.addEventListener("timeupdate", onVideoTimeUpdate);
els.compareVideo.addEventListener("timeupdate", () => {
  if (els.compareVideo.currentTime < state.trimStart || els.compareVideo.currentTime >= state.trimEnd) {
    els.compareVideo.currentTime = state.trimStart;
  }
});

function setupTrimInteractions() {
  let mode = null;
  let startX = 0;
  let origStart = 0;
  let origEnd = 0;

  function onPointerDown(e, m) {
    e.preventDefault();
    e.stopPropagation();
    mode = m;
    startX = e.clientX;
    origStart = state.trimStart;
    origEnd = state.trimEnd;
    e.currentTarget.setPointerCapture(e.pointerId);
  }

  function onPointerMove(e) {
    if (!mode || state.duration <= 0) return;
    const rect = els.trimTrack.getBoundingClientRect();
    const dt = ((e.clientX - startX) / Math.max(1, rect.width)) * state.duration;
    if (mode === "start") {
      let ns = Math.max(0, Math.min(origEnd - MIN_CLIP_SECONDS, origStart + dt));
      if (origEnd - ns > MAX_CLIP_SECONDS) ns = origEnd - MAX_CLIP_SECONDS;
      state.trimStart = ns;
      els.sourceVideo.currentTime = ns;
    } else if (mode === "end") {
      let ne = Math.min(state.duration, Math.max(origStart + MIN_CLIP_SECONDS, origEnd + dt));
      if (ne - origStart > MAX_CLIP_SECONDS) ne = origStart + MAX_CLIP_SECONDS;
      state.trimEnd = ne;
      els.sourceVideo.currentTime = ne;
    } else if (mode === "window") {
      const span = origEnd - origStart;
      const ns = Math.max(0, Math.min(state.duration - span, origStart + dt));
      state.trimStart = ns;
      state.trimEnd = ns + span;
      els.sourceVideo.currentTime = ns;
    }
    updateTrimUI();
  }

  function onPointerUp() {
    mode = null;
  }

  els.trimHandleStart.addEventListener("pointerdown", (e) => onPointerDown(e, "start"));
  els.trimHandleEnd.addEventListener("pointerdown", (e) => onPointerDown(e, "end"));
  els.trimWindow.addEventListener("pointerdown", (e) => onPointerDown(e, "window"));

  for (const el of [els.trimHandleStart, els.trimHandleEnd, els.trimWindow]) {
    el.addEventListener("pointermove", onPointerMove);
    el.addEventListener("pointerup", onPointerUp);
    el.addEventListener("pointercancel", onPointerUp);
  }

  const nudge = (which, delta) => {
    if (which === "start") {
      state.trimStart = Math.max(0, Math.min(state.trimEnd - MIN_CLIP_SECONDS, state.trimStart + delta));
      if (state.trimEnd - state.trimStart > MAX_CLIP_SECONDS) state.trimStart = state.trimEnd - MAX_CLIP_SECONDS;
    } else {
      state.trimEnd = Math.min(state.duration, Math.max(state.trimStart + MIN_CLIP_SECONDS, state.trimEnd + delta));
      if (state.trimEnd - state.trimStart > MAX_CLIP_SECONDS) state.trimEnd = state.trimStart + MAX_CLIP_SECONDS;
    }
    updateTrimUI();
  };

  els.trimHandleStart.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") { e.preventDefault(); nudge("start", -0.1); }
    if (e.key === "ArrowRight") { e.preventDefault(); nudge("start", 0.1); }
  });
  els.trimHandleEnd.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") { e.preventDefault(); nudge("end", -0.1); }
    if (e.key === "ArrowRight") { e.preventDefault(); nudge("end", 0.1); }
  });
}
setupTrimInteractions();

async function extractRgbFrames(videoUrl, startSec, endSec, fps, outW, outH, onProgress) {
  const v = document.createElement("video");
  v.muted = true;
  v.playsInline = true;
  v.preload = "auto";
  v.src = videoUrl;

  await new Promise((resolve, reject) => {
    const done = () => { cleanup(); resolve(); };
    const fail = () => { cleanup(); reject(new Error("Video decode error")); };
    const cleanup = () => {
      v.removeEventListener("loadeddata", done);
      v.removeEventListener("error", fail);
    };
    v.addEventListener("loadeddata", done);
    v.addEventListener("error", fail);
    v.load();
  });

  const dur = Math.max(MIN_CLIP_SECONDS, endSec - startSec);
  const numFrames = Math.max(1, Math.round(dur * fps));
  const canvas = document.createElement("canvas");
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";

  const frameStride = outW * outH * 3;
  const rgb = new Uint8Array(numFrames * frameStride);
  const maxTime = Math.max(0, (v.duration || endSec) - 0.002);

  const seekTo = (t) =>
    new Promise((resolve) => {
      if (Math.abs(v.currentTime - t) < 0.0005 && v.readyState >= 2) {
        resolve();
        return;
      }
      const onSeeked = () => {
        v.removeEventListener("seeked", onSeeked);
        resolve();
      };
      v.addEventListener("seeked", onSeeked);
      v.currentTime = t;
    });

  for (let f = 0; f < numFrames; f++) {
    if (state.cancelled) {
      v.src = "";
      throw new Error("CANCELLED");
    }
    const t = Math.min(startSec + f / fps, maxTime);
    await seekTo(t);
    ctx.drawImage(v, 0, 0, outW, outH);
    const rgba = ctx.getImageData(0, 0, outW, outH).data;
    const base = f * frameStride;
    for (let s = 0, d = base; s < rgba.length; s += 4, d += 3) {
      rgb[d] = rgba[s];
      rgb[d + 1] = rgba[s + 1];
      rgb[d + 2] = rgba[s + 2];
    }
    onProgress(f + 1, numFrames);
    if (f % 4 === 3) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  v.src = "";
  return { rgb, numFrames };
}

function setProgress(label, pct) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  els.progressLabel.textContent = label;
  els.progressPct.textContent = clamped + "%";
  els.progressFill.style.width = clamped + "%";
}

function cancelEncode() {
  if (!state.encoding) return;
  state.cancelled = true;
  state.encoding = false;
  state.jobId += 1;
  spawnWorker();
  els.progressTray.hidden = true;
  els.btnEncode.disabled = false;
  updateResultBar();
}

async function runEncode() {
  if (!state.videoUrl || state.encoding) return;
  showError(null);
  state.encoding = true;
  state.cancelled = false;
  const myJob = ++state.jobId;
  const key = settingsKey();
  const outW = state.width;
  const outH = computeHeight(outW);
  const fps = state.fps;
  const rate = state.rate;

  els.btnEncode.disabled = true;
  els.btnEncode.textContent = "Encoding…";
  els.progressTray.hidden = false;
  setProgress("Decoding video frames…", 2);

  try {
    const tDecode0 = performance.now();
    const { rgb, numFrames } = await extractRgbFrames(
      state.videoUrl,
      state.trimStart,
      state.trimEnd,
      fps,
      outW,
      outH,
      (done, total) => {
        setProgress("Decoding frames (" + done + "/" + total + ")", (done / total) * 28);
      }
    );
    const decodeMs = performance.now() - tDecode0;
    if (state.cancelled || myJob !== state.jobId) return;

    setProgress("Analyzing scenes & palette…", 30);

    const { gifBuffer, encodeMs } = await new Promise((resolve, reject) => {
      const onMsg = (e) => {
        const d = e.data;
        if (!d || d.jobId !== myJob) return;
        if (d.type === "progress") {
          const frac = d.total > 0 ? d.done / d.total : 0;
          const phaseText =
            d.phase === 1
              ? "Analyzing scenes & palette…"
              : d.phase === 3
                ? "Optimizing scene cuts (" + d.done + "/" + d.total + ")"
                : "Encoding GIF89a (" + d.done + "/" + d.total + ")";
          setProgress(phaseText, 30 + frac * 68);
        } else if (d.type === "done") {
          worker.removeEventListener("message", onMsg);
          resolve({ gifBuffer: d.gifBuffer, encodeMs: d.encodeMs });
        } else if (d.type === "error") {
          worker.removeEventListener("message", onMsg);
          reject(new Error(d.message));
        }
      };
      worker.addEventListener("message", onMsg);
      worker.postMessage(
        {
          type: "encode",
          jobId: myJob,
          width: outW,
          height: outH,
          fps,
          rate,
          rgbBuffer: rgb.buffer,
        },
        [rgb.buffer]
      );
    });

    if (state.cancelled || myJob !== state.jobId) return;

    setProgress("Done", 100);
    if (state.gifUrl) URL.revokeObjectURL(state.gifUrl);
    const gifBlob = new Blob([gifBuffer], { type: "image/gif" });
    state.gifUrl = URL.createObjectURL(gifBlob);
    state.gifBytes = new Uint8Array(gifBuffer);
    state.lastEncodedKey = key;

    els.gifPreview.src = state.gifUrl;
    els.compareGif.src = state.gifUrl;
    els.btnDownload.href = state.gifUrl;
    els.btnDownload.download = gifOutputName(state.fileName);

    const totalMs = decodeMs + encodeMs;
    state.lastStats = {
      gifSize: gifBlob.size,
      sourceSize: state.fileSize,
      width: outW,
      height: outH,
      frames: numFrames,
      fps,
      rate,
      decodeMs: Math.round(decodeMs),
      encodeMs: Math.round(encodeMs),
      totalMs: Math.round(totalMs),
      header: String.fromCharCode(...state.gifBytes.slice(0, 6)),
      trailer: state.gifBytes[state.gifBytes.length - 1],
    };
    window.__supergifStats = state.lastStats;

    els.tabGif.disabled = false;
    els.tabCompare.disabled = false;
    setTab("gif");
    updateResultBar();
  } catch (err) {
    if (err && err.message !== "CANCELLED") {
      showError("Encoding failed: " + (err.message || String(err)));
    }
  } finally {
    if (myJob === state.jobId) {
      state.encoding = false;
      els.btnEncode.disabled = false;
      els.progressTray.hidden = true;
      updateResultBar();
    }
  }
}

/* Events */
els.dropzone.addEventListener("click", () => els.fileInput.click());
els.dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    els.fileInput.click();
  }
});

els.btnChooseAnother.addEventListener("click", (e) => {
  e.preventDefault();
  if (state.encoding) cancelEncode();
  els.sourceVideo.pause();
  els.compareVideo.pause();
  document.body.classList.remove("active");
  els.studioView.hidden = true;
});

els.fileInput.addEventListener("change", () => {
  const f = els.fileInput.files && els.fileInput.files[0];
  if (f) loadVideoBlob(f, f.name);
  els.fileInput.value = "";
});

document.querySelectorAll(".sample-link").forEach((link) => {
  link.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    try {
      const res = await fetch(link.dataset.sample);
      if (!res.ok) throw new Error("Failed to fetch sample clip");
      const blob = await res.blob();
      await loadVideoBlob(blob, link.dataset.name);
    } catch (err) {
      showError(err.message || String(err));
    }
  });
});

let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer || !e.dataTransfer.types.includes("Files")) return;
  dragDepth++;
  els.globalOverlay.hidden = false;
  els.dropzone.classList.add("drag-over");
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) {
    els.globalOverlay.hidden = true;
    els.dropzone.classList.remove("drag-over");
  }
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  els.globalOverlay.hidden = true;
  els.dropzone.classList.remove("drag-over");
  const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  if (f) loadVideoBlob(f, f.name);
});

window.addEventListener("paste", (e) => {
  const items = e.clipboardData && e.clipboardData.files;
  if (items && items.length > 0 && items[0].type.startsWith("video/")) {
    loadVideoBlob(items[0], items[0].name || "pasted-video.mp4");
  }
});

els.tabGif.addEventListener("click", () => { if (!els.tabGif.disabled) setTab("gif"); });
els.tabSource.addEventListener("click", () => setTab("source"));
els.tabCompare.addEventListener("click", () => { if (!els.tabCompare.disabled) setTab("compare"); });

els.widthSelect.addEventListener("change", () => {
  state.width = Number(els.widthSelect.value) || 640;
  updateControlsUI();
});

els.fpsSelect.addEventListener("change", () => {
  state.fps = Number(els.fpsSelect.value) || 20;
  updateControlsUI();
});

els.rateRange.addEventListener("input", () => {
  state.rate = Math.round(Number(els.rateRange.value) * 10) / 10;
  updateControlsUI();
});

els.presetSelect.addEventListener("change", () => {
  const p = PRESETS[els.presetSelect.value];
  if (!p) return;
  const maxW = Math.max(160, Math.min(1280, state.srcWidth));
  state.width = Math.min(p.width, maxW);
  state.fps = p.fps;
  state.rate = p.rate;
  updateControlsUI();
});

els.btnResetTrim.addEventListener("click", () => {
  state.trimStart = 0;
  state.trimEnd = Math.min(state.duration, MAX_CLIP_SECONDS);
  els.sourceVideo.currentTime = 0;
  updateTrimUI();
});

els.btnEncode.addEventListener("click", runEncode);
els.btnCancel.addEventListener("click", cancelEncode);

window.addEventListener("keydown", (e) => {
  const tag = document.activeElement && document.activeElement.tagName;
  if (e.code === "Space" && document.body.classList.contains("active") && tag !== "INPUT" && tag !== "BUTTON" && tag !== "SELECT") {
    e.preventDefault();
    if (state.activeTab === "source") {
      if (els.sourceVideo.paused) els.sourceVideo.play().catch(() => {});
      else els.sourceVideo.pause();
    }
  }
});
