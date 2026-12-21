// Supergif Browser Studio — local Rust WASM GIF89a encoder

const MAX_CLIP_SECONDS = 15;
const MIN_CLIP_SECONDS = 0.2;

const PRESETS = {
  social:  { width: 640, fps: 20, rate: 1.5 },
  discord: { width: 480, fps: 20, rate: 2.5 },
  crisp:   { width: 640, fps: 20, rate: 0.5 },
  tiny:    { width: 360, fps: 10, rate: 4.0 },
};

const $ = (id) => document.getElementById(id);

const els = {
  globalOverlay: $("global-drop-overlay"),
  wasmStatus: $("wasm-status"),
  dropView: $("drop-view"),
  dropzone: $("dropzone"),
  fileInput: $("file-input"),
  btnChoose: $("btn-choose"),
  studioView: $("studio-view"),
  fileName: $("file-name"),
  fileSpecs: $("file-specs"),
  btnNewVideo: $("btn-new-video"),
  tabSource: $("tab-source"),
  tabGif: $("tab-gif"),
  tabCompare: $("tab-compare"),
  stageBadge: $("stage-badge"),
  paneSource: $("pane-source"),
  paneGif: $("pane-gif"),
  paneCompare: $("pane-compare"),
  sourceVideo: $("source-video"),
  compareVideo: $("compare-video"),
  gifPreview: $("gif-preview"),
  compareGif: $("compare-gif"),
  progressTray: $("progress-tray"),
  progressLabel: $("progress-label"),
  progressPct: $("progress-pct"),
  progressFill: $("progress-fill"),
  btnCancel: $("btn-cancel"),
  btnPlay: $("btn-play"),
  iconPlay: $("icon-play"),
  iconPause: $("icon-pause"),
  trimRangeText: $("trim-range-text"),
  trimDurText: $("trim-dur-text"),
  btnResetTrim: $("btn-reset-trim"),
  trimTrack: $("trim-track"),
  trimWindow: $("trim-window"),
  trimHandleStart: $("trim-handle-start"),
  trimHandleEnd: $("trim-handle-end"),
  trimPlayhead: $("trim-playhead"),
  capNotice: $("cap-notice"),
  resultBar: $("result-bar"),
  statSize: $("stat-size"),
  statRatio: $("stat-ratio"),
  statDims: $("stat-dims"),
  statRateUsed: $("stat-rate-used"),
  statFrames: $("stat-frames"),
  statFpsUsed: $("stat-fps-used"),
  statTime: $("stat-time"),
  statDecodeTime: $("stat-decode-time"),
  btnDownload: $("btn-download"),
  errorBanner: $("error-banner"),
  widthRange: $("width-range"),
  widthNum: $("width-num"),
  dimsPreview: $("dims-preview"),
  rateRange: $("rate-range"),
  rateNum: $("rate-num"),
  budgetBox: $("budget-box"),
  budgetFrames: $("budget-frames"),
  budgetRam: $("budget-ram"),
  btnEncode: $("btn-encode"),
  btnEncodeText: $("btn-encode-text"),
  dirtyDot: $("dirty-dot"),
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
  activePreset: "social",
  activeTab: "source",
  encoding: false,
  cancelled: false,
  jobId: 0,
  lastEncodedKey: null,
  lastStats: null,
};

let worker = null;
function spawnWorker() {
  if (worker) worker.terminate();
  worker = new Worker("./worker.js");
  worker.postMessage({ type: "warmup" });
  worker.addEventListener("message", (e) => {
    if (e.data && e.data.type === "ready") {
      els.wasmStatus.textContent = "WASM · READY";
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

function fmtSec(s) {
  return s.toFixed(2) + "s";
}

function computeHeight(w) {
  const ratio = state.srcHeight / Math.max(1, state.srcWidth);
  return Math.max(2, Math.round((w * ratio) / 2) * 2);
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

function updateDirtyIndicator() {
  const dirty = Boolean(state.lastEncodedKey && state.lastEncodedKey !== settingsKey());
  els.dirtyDot.hidden = !dirty;
  if (!state.encoding) {
    els.btnEncodeText.textContent = state.lastEncodedKey
      ? dirty ? "Re-encode GIF" : "Encode GIF"
      : "Encode GIF";
  }
}

function updatePresetHighlight() {
  let matched = null;
  for (const [key, p] of Object.entries(PRESETS)) {
    const targetW = Math.min(p.width, Math.max(160, state.srcWidth));
    if (
      Math.abs(state.width - targetW) <= 2 &&
      state.fps === p.fps &&
      Math.abs(state.rate - p.rate) < 0.05
    ) {
      matched = key;
      break;
    }
  }
  state.activePreset = matched;
  document.querySelectorAll(".preset-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.preset === matched);
  });
}

function updateControlsUI() {
  const h = computeHeight(state.width);
  els.widthRange.value = String(Math.min(Number(els.widthRange.max), state.width));
  els.widthNum.value = String(state.width);
  els.dimsPreview.textContent = state.width + " × " + h;

  els.rateRange.value = String(Math.min(6, state.rate));
  els.rateNum.value = String(state.rate);

  document.querySelectorAll(".fps-btn").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.dataset.fps) === state.fps);
  });

  const selDur = Math.max(MIN_CLIP_SECONDS, state.trimEnd - state.trimStart);
  const frames = Math.max(1, Math.round(selDur * state.fps));
  const rawBytes = frames * state.width * h * 3;
  els.budgetFrames.textContent = frames + " frames (" + selDur.toFixed(2) + "s)";
  els.budgetRam.textContent = fmtBytes(rawBytes);
  els.budgetBox.classList.toggle("warn", rawBytes > 120 * 1024 * 1024);

  updatePresetHighlight();
  updateDirtyIndicator();
}

function updateTrimUI() {
  const dur = Math.max(0.01, state.duration);
  const leftPct = (state.trimStart / dur) * 100;
  const widthPct = ((state.trimEnd - state.trimStart) / dur) * 100;
  els.trimWindow.style.left = leftPct + "%";
  els.trimWindow.style.width = Math.max(1, widthPct) + "%";
  els.trimRangeText.textContent = fmtSec(state.trimStart) + " – " + fmtSec(state.trimEnd);
  els.trimDurText.textContent = fmtSec(state.trimEnd - state.trimStart);
  els.trimHandleStart.setAttribute("aria-valuenow", state.trimStart.toFixed(2));
  els.trimHandleEnd.setAttribute("aria-valuenow", state.trimEnd.toFixed(2));
  updateControlsUI();
}

function setTab(tab) {
  state.activeTab = tab;
  els.tabSource.classList.toggle("active", tab === "source");
  els.tabGif.classList.toggle("active", tab === "gif");
  els.tabCompare.classList.toggle("active", tab === "compare");
  els.tabSource.setAttribute("aria-selected", String(tab === "source"));
  els.tabGif.setAttribute("aria-selected", String(tab === "gif"));
  els.tabCompare.setAttribute("aria-selected", String(tab === "compare"));

  els.paneSource.hidden = tab !== "source";
  els.paneGif.hidden = tab !== "gif";
  els.paneCompare.hidden = tab !== "compare";

  if (tab === "source") {
    els.stageBadge.textContent = "SOURCE";
    els.compareVideo.pause();
  } else if (tab === "gif") {
    els.stageBadge.textContent = "GIF89a";
    els.sourceVideo.pause();
    els.compareVideo.pause();
  } else if (tab === "compare") {
    els.stageBadge.textContent = "COMPARE";
    els.sourceVideo.pause();
    els.compareVideo.currentTime = state.trimStart;
    els.compareVideo.play().catch(() => {});
  }
  syncPlayIcons();
}

function syncPlayIcons() {
  const playing = !els.sourceVideo.paused;
  els.iconPlay.hidden = playing;
  els.iconPause.hidden = !playing;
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

  els.resultBar.hidden = true;
  els.tabGif.disabled = true;
  els.tabCompare.disabled = true;
  els.gifPreview.removeAttribute("src");
  els.compareGif.removeAttribute("src");

  await new Promise((resolve, reject) => {
    const v = els.sourceVideo;
    const onLoaded = () => {
      cleanup();
      resolve();
    };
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

  const maxSliderW = Math.max(160, Math.min(960, state.srcWidth));
  els.widthRange.max = String(maxSliderW);
  els.widthRange.min = String(Math.min(160, maxSliderW));
  state.width = Math.min(PRESETS.social.width, maxSliderW);
  state.fps = PRESETS.social.fps;
  state.rate = PRESETS.social.rate;

  els.fileName.textContent = state.fileName;
  els.fileSpecs.textContent = state.srcWidth + "×" + state.srcHeight + " · " + fmtSec(state.duration) + " · " + fmtBytes(state.fileSize);

  els.dropView.hidden = true;
  els.studioView.hidden = false;
  setTab("source");
  updateTrimUI();

  els.sourceVideo.currentTime = state.trimStart;
  els.sourceVideo.play().catch(() => {});
  syncPlayIcons();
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
els.sourceVideo.addEventListener("play", syncPlayIcons);
els.sourceVideo.addEventListener("pause", syncPlayIcons);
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
  updateDirtyIndicator();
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
  els.btnEncodeText.textContent = "Encoding…";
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

    setProgress("Analyzing scenes & training palette…", 30);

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

    const baseName = state.fileName.replace(/.[^.]+$/, "") || "supergif";
    els.gifPreview.src = state.gifUrl;
    els.compareGif.src = state.gifUrl;
    els.btnDownload.href = state.gifUrl;
    els.btnDownload.download = baseName + "-supergif.gif";

    const totalMs = decodeMs + encodeMs;
    const ratio = state.fileSize > 0 ? (gifBlob.size / state.fileSize) : 0;
    const ratioText = state.fileSize > 0
      ? ratio < 1
        ? Math.round((1 - ratio) * 100) + "% smaller than video"
        : ratio.toFixed(1) + "× source video"
      : "GIF89a";

    els.statSize.textContent = fmtBytes(gifBlob.size);
    els.statRatio.textContent = ratioText;
    els.statDims.textContent = outW + " × " + outH;
    els.statRateUsed.textContent = "rate " + rate;
    els.statFrames.textContent = String(numFrames);
    els.statFpsUsed.textContent = fps + " fps";
    els.statTime.textContent = (encodeMs / 1000).toFixed(2) + "s";
    els.statDecodeTime.textContent = "decode " + (decodeMs / 1000).toFixed(2) + "s";

    state.lastStats = {
      gifSize: gifBlob.size,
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
    els.resultBar.hidden = false;
    setTab("gif");
  } catch (err) {
    if (err && err.message !== "CANCELLED") {
      showError("Encoding failed: " + (err.message || String(err)));
    }
  } finally {
    if (myJob === state.jobId) {
      state.encoding = false;
      els.btnEncode.disabled = false;
      els.progressTray.hidden = true;
      updateDirtyIndicator();
    }
  }
}

els.btnChoose.addEventListener("click", (e) => {
  e.stopPropagation();
  els.fileInput.click();
});
els.dropzone.addEventListener("click", () => els.fileInput.click());
els.btnNewVideo.addEventListener("click", () => els.fileInput.click());

els.fileInput.addEventListener("change", () => {
  const f = els.fileInput.files && els.fileInput.files[0];
  if (f) loadVideoBlob(f, f.name);
  els.fileInput.value = "";
});

document.querySelectorAll(".sample-card").forEach((btn) => {
  btn.addEventListener("click", async () => {
    try {
      const res = await fetch(btn.dataset.sample);
      if (!res.ok) throw new Error("Failed to fetch sample clip");
      const blob = await res.blob();
      await loadVideoBlob(blob, btn.dataset.name);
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

els.tabSource.addEventListener("click", () => setTab("source"));
els.tabGif.addEventListener("click", () => setTab("gif"));
els.tabCompare.addEventListener("click", () => setTab("compare"));

els.btnPlay.addEventListener("click", () => {
  if (els.sourceVideo.paused) {
    if (state.activeTab !== "source") setTab("source");
    els.sourceVideo.play().catch(() => {});
  } else {
    els.sourceVideo.pause();
  }
});

els.btnResetTrim.addEventListener("click", () => {
  state.trimStart = 0;
  state.trimEnd = Math.min(state.duration, MAX_CLIP_SECONDS);
  els.sourceVideo.currentTime = 0;
  updateTrimUI();
});

document.querySelectorAll(".preset-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const p = PRESETS[btn.dataset.preset];
    if (!p) return;
    state.width = Math.min(p.width, Math.max(160, state.srcWidth));
    state.fps = p.fps;
    state.rate = p.rate;
    updateControlsUI();
  });
});

els.widthRange.addEventListener("input", () => {
  state.width = Number(els.widthRange.value);
  updateControlsUI();
});
els.widthNum.addEventListener("change", () => {
  const v = Math.max(64, Math.min(1280, Math.round(Number(els.widthNum.value) || 480)));
  state.width = v;
  updateControlsUI();
});

document.querySelectorAll(".fps-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.fps = Number(btn.dataset.fps);
    updateControlsUI();
  });
});

els.rateRange.addEventListener("input", () => {
  state.rate = Number(els.rateRange.value);
  updateControlsUI();
});
els.rateNum.addEventListener("change", () => {
  const v = Math.max(0, Math.min(12, Number(els.rateNum.value) || 1.0));
  state.rate = Math.round(v * 10) / 10;
  updateControlsUI();
});

els.btnEncode.addEventListener("click", runEncode);
els.btnCancel.addEventListener("click", cancelEncode);

window.addEventListener("keydown", (e) => {
  if (e.code === "Space" && !els.studioView.hidden && document.activeElement.tagName !== "INPUT" && document.activeElement.tagName !== "BUTTON") {
    e.preventDefault();
    els.btnPlay.click();
  }
});
