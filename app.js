/**
 * Real-time ASCII CRT Video Player
 *
 * Rendering architecture adapted from collidingscopes/ascii (MIT License):
 * - Offscreen canvas pixel sampling + perceptual luminance mapping + character ramp.
 * Upgraded for zero-allocation 25fps playback with:
 * - Hardware-downsampled sampling grid (cols x rows instead of full-HD pixel loops)
 * - Font-calibrated perceptual density ramp + temporally smoothed adaptive contrast LUT
 * - Pre-rendered phosphor-green (#39FF14) glyph sprite atlas
 * - Hardware-clocked frame sync via requestVideoFrameCallback (with rAF fallback)
 */

const VIDEO_ASPECT = 4 / 3;
const PHOSPHOR_RGB = [57, 255, 20];
const MONO_FONT_STACK = "'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas', 'Liberation Mono', 'Courier New', monospace";

// Curated terminal character candidates; calibrated by actual font ink coverage at startup.
const RAMP_CANDIDATES = " .,:;-~=+*!rcvtLJCOUY0QMW#%@";

const viewportEl = document.getElementById("crt-viewport");
const stageEl = document.getElementById("crt-stage");
const asciiCanvas = document.getElementById("ascii-canvas");
const glowCanvas = document.getElementById("glow-canvas");
const video = document.getElementById("source-video");
const playOverlay = document.getElementById("play-overlay");
const hudControls = document.getElementById("hud-controls");
const togglePlayBtn = document.getElementById("toggle-play");
const toggleMuteBtn = document.getElementById("toggle-mute");
const toggleFullscreenBtn = document.getElementById("toggle-fullscreen");
const statusAnnouncer = document.getElementById("status-announcer");

const asciiCtx = asciiCanvas.getContext("2d", { alpha: false });
const glowCtx = glowCanvas.getContext("2d", { alpha: false });

const sampleCanvas = document.createElement("canvas");
const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true, alpha: false });

const atlasCanvas = document.createElement("canvas");
const atlasCtx = atlasCanvas.getContext("2d", { alpha: true });

const state = {
  ramp: RAMP_CANDIDATES,
  lumToGlyph: new Uint8Array(256),
  hist: new Uint32Array(256),
  emaLow: 12,
  emaHigh: 225,
  lutLow: -1,
  lutHigh: -1,
  charAspect: 0.58,
  cols: 120,
  rows: 52,
  spriteW: 8,
  spriteH: 14,
  dpr: 1,
  lumBuf: new Uint8Array(0),
  sharpBuf: new Uint8Array(0),
  glowImageData: null,
  rvfcId: null,
  rafId: null,
  lastVideoTime: -1,
  isPlayingLoop: false,
  awaitingAudioUnlock: false,
  hudTimer: null,
};

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

/**
 * Calibrate character ramp by measuring rendered ink density in the active monospace font,
 * ensuring strictly monotonic visual brightness across macOS/Windows/Linux/mobile fonts.
 */
function calibrateFontAndRamp() {
  const probeSize = 24;
  const probeCanvas = document.createElement("canvas");
  probeCanvas.width = probeSize;
  probeCanvas.height = Math.ceil(probeSize * 1.5);
  const pCtx = probeCanvas.getContext("2d", { willReadFrequently: true });

  pCtx.font = `${probeSize}px ${MONO_FONT_STACK}`;
  const metrics = pCtx.measureText("M");
  const measuredW = metrics.width || probeSize * 0.6;
  const measuredH =
    metrics.fontBoundingBoxAscent && metrics.fontBoundingBoxDescent
      ? metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent
      : probeSize * 1.18;
  state.charAspect = clamp(measuredW / measuredH, 0.45, 0.72);

  const uniqueChars = [...new Set(RAMP_CANDIDATES.split(""))];
  const scored = uniqueChars.map((ch) => {
    if (ch === " ") {
      return { ch, ink: 0 };
    }
    pCtx.clearRect(0, 0, probeCanvas.width, probeCanvas.height);
    pCtx.fillStyle = "#ffffff";
    pCtx.font = `${probeSize}px ${MONO_FONT_STACK}`;
    pCtx.textBaseline = "top";
    pCtx.fillText(ch, 2, 2);
    const px = pCtx.getImageData(0, 0, probeCanvas.width, probeCanvas.height).data;
    let ink = 0;
    for (let i = 3; i < px.length; i += 4) {
      ink += px[i];
    }
    return { ch, ink };
  });

  scored.sort((a, b) => a.ink - b.ink);
  state.ramp = scored.map((item) => item.ch).join("");
}

/**
 * Rebuild 256-entry luminance -> glyph index LUT for the current smoothed scene black/white levels.
 */
function updateLuminanceLUT(blackFloor, whiteCeil) {
  const low = Math.round(blackFloor);
  const high = Math.round(whiteCeil);
  if (low === state.lutLow && high === state.lutHigh) return;

  state.lutLow = low;
  state.lutHigh = high;
  const maxIdx = state.ramp.length - 1;
  const span = Math.max(40, high - low);

  for (let i = 0; i < 256; i++) {
    let n = clamp((i - low) / span, 0, 1);
    n = Math.pow(n, 0.82);
    const smooth = n * n * (3 - 2 * n);
    n = 0.75 * n + 0.25 * smooth;
    state.lumToGlyph[i] = Math.round(n * maxIdx);
  }
}

/**
 * Pre-render each character in the ramp into a single sprite strip using #39FF14 phosphor green.
 */
function buildGlyphAtlas() {
  const { ramp, spriteW, spriteH } = state;
  atlasCanvas.width = spriteW * ramp.length;
  atlasCanvas.height = spriteH;
  atlasCtx.clearRect(0, 0, atlasCanvas.width, atlasCanvas.height);

  const fontPx = Math.max(6, Math.floor(spriteH * 0.88));
  atlasCtx.font = `600 ${fontPx}px ${MONO_FONT_STACK}`;
  atlasCtx.textAlign = "center";
  atlasCtx.textBaseline = "middle";

  const [r, g, b] = PHOSPHOR_RGB;
  const centerY = spriteH * 0.54;

  for (let i = 1; i < ramp.length; i++) {
    const t = i / (ramp.length - 1);
    const alpha = (0.48 + 0.52 * Math.pow(t, 0.72)).toFixed(3);
    atlasCtx.fillStyle = `rgba(${r}, ${g}, ${b}, ${alpha})`;
    atlasCtx.fillText(ramp[i], i * spriteW + spriteW * 0.5, centerY);
  }
}

/**
 * Size the 4:3 CRT stage and ASCII sampling grid to fit the available viewport cleanly
 * while locking both the stage container and character cell geometry to 4:3.
 */
function updateLayoutAndGrid() {
  const rect = viewportEl.getBoundingClientRect();
  const availW = Math.max(240, rect.width - 12);
  const availH = Math.max(180, rect.height - 12);

  let targetW = availW;
  let targetH = targetW / VIDEO_ASPECT;
  if (targetH > availH) {
    targetH = availH;
    targetW = targetH * VIDEO_ASPECT;
  }

  targetW = Math.round(targetW);
  targetH = Math.round(targetW / VIDEO_ASPECT);

  stageEl.style.width = `${targetW}px`;
  stageEl.style.height = `${targetH}px`;

  // Pick a responsive column count so faces stay detailed on desktop and legible on phones
  const cols = Math.round(clamp(targetW / 7.2, 68, 144));
  const cssCellW = targetW / cols;
  const cssCellH = cssCellW / state.charAspect;
  const rows = Math.max(22, Math.round(targetH / cssCellH));

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const spriteW = Math.max(4, Math.round(cssCellW * dpr));
  const spriteH = Math.max(6, Math.round((targetH / rows) * dpr));

  const canvasW = cols * spriteW;
  const canvasH = rows * spriteH;

  if (
    state.cols !== cols ||
    state.rows !== rows ||
    state.spriteW !== spriteW ||
    state.spriteH !== spriteH ||
    state.dpr !== dpr
  ) {
    state.cols = cols;
    state.rows = rows;
    state.spriteW = spriteW;
    state.spriteH = spriteH;
    state.dpr = dpr;

    asciiCanvas.width = canvasW;
    asciiCanvas.height = canvasH;
    sampleCanvas.width = cols;
    sampleCanvas.height = rows;
    glowCanvas.width = cols;
    glowCanvas.height = rows;

    const total = cols * rows;
    state.lumBuf = new Uint8Array(total);
    state.sharpBuf = new Uint8Array(total);
    state.glowImageData = glowCtx.createImageData(cols, rows);

    buildGlyphAtlas();
  }

  if (video.readyState >= 2) {
    renderAsciiFrame();
  } else {
    asciiCtx.fillStyle = "#000000";
    asciiCtx.fillRect(0, 0, asciiCanvas.width, asciiCanvas.height);
  }
}

/**
 * Compute temporally smoothed adaptive black/white bounds so both moody bar shots
 * and bright outdoor scenes maintain crisp facial feature separation without flicker.
 */
function adaptSceneContrast(count) {
  const { hist, lumBuf } = state;
  hist.fill(0);
  for (let i = 0; i < count; i++) {
    hist[lumBuf[i]]++;
  }

  const lowTarget = Math.floor(count * 0.03);
  const highTarget = Math.floor(count * 0.985);
  let cumulative = 0;
  let pLow = 0;
  let pHigh = 255;
  let foundLow = false;

  for (let v = 0; v < 256; v++) {
    cumulative += hist[v];
    if (!foundLow && cumulative >= lowTarget) {
      pLow = v;
      foundLow = true;
    }
    if (cumulative >= highTarget) {
      pHigh = v;
      break;
    }
  }

  // Clamp bounds so dark fade-ins remain pure #000000 rather than amplifying compression noise
  const targetLow = clamp(pLow, 8, 28);
  const targetHigh = clamp(pHigh, 135, 240);

  state.emaLow = state.emaLow * 0.85 + targetLow * 0.15;
  state.emaHigh = state.emaHigh * 0.85 + targetHigh * 0.15;
  updateLuminanceLUT(state.emaLow, state.emaHigh);
}

/**
 * Sample current video frame into cols x rows grid, apply mild edge boost,
 * and blit pre-rendered phosphor-green glyphs onto the display canvas.
 */
function renderAsciiFrame() {
  if (video.readyState < 2 || document.hidden) return;

  const { cols, rows, spriteW, spriteH, lumBuf, sharpBuf, lumToGlyph, glowImageData } = state;

  // Hardware bilinear downsample of the 4:3 video frame directly to ASCII cell dimensions
  sampleCtx.drawImage(video, 0, 0, cols, rows);
  const rgba = sampleCtx.getImageData(0, 0, cols, rows).data;

  const count = cols * rows;
  for (let i = 0, p = 0; i < count; i++, p += 4) {
    // Fast integer BT.709 luminance
    lumBuf[i] = (54 * rgba[p] + 183 * rgba[p + 1] + 19 * rgba[p + 2]) >> 8;
  }

  adaptSceneContrast(count);

  // Subtle unsharp pass preserves facial features (eyes, mouth, hair, mic) during motion
  const glowPx = glowImageData.data;
  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    const upOff = r > 0 ? rowOff - cols : rowOff;
    const downOff = r < rows - 1 ? rowOff + cols : rowOff;

    for (let c = 0; c < cols; c++) {
      const idx = rowOff + c;
      const center = lumBuf[idx];
      const left = lumBuf[c > 0 ? idx - 1 : idx];
      const right = lumBuf[c < cols - 1 ? idx + 1 : idx];
      const avg = (left + right + lumBuf[upOff + c] + lumBuf[downOff + c]) >> 2;
      const enhanced = center + ((center - avg) >> 1);
      const val = enhanced < 0 ? 0 : enhanced > 255 ? 255 : enhanced;
      sharpBuf[idx] = val;

      // Feed subtle green phosphor bloom layer
      const gp = idx * 4;
      const glowVal = val > 22 ? val : 0;
      glowPx[gp] = glowVal >> 3;
      glowPx[gp + 1] = glowVal;
      glowPx[gp + 2] = glowVal >> 4;
      glowPx[gp + 3] = 255;
    }
  }

  glowCtx.putImageData(glowImageData, 0, 0);

  asciiCtx.fillStyle = "#000000";
  asciiCtx.fillRect(0, 0, asciiCanvas.width, asciiCanvas.height);

  for (let r = 0; r < rows; r++) {
    const rowOff = r * cols;
    const dy = r * spriteH;
    for (let c = 0; c < cols; c++) {
      const gIdx = lumToGlyph[sharpBuf[rowOff + c]];
      if (gIdx > 0) {
        asciiCtx.drawImage(
          atlasCanvas,
          gIdx * spriteW,
          0,
          spriteW,
          spriteH,
          c * spriteW,
          dy,
          spriteW,
          spriteH
        );
      }
    }
  }
}

function stopRenderLoop() {
  state.isPlayingLoop = false;
  if (state.rvfcId !== null && "cancelVideoFrameCallback" in video) {
    video.cancelVideoFrameCallback(state.rvfcId);
    state.rvfcId = null;
  }
  if (state.rafId !== null) {
    cancelAnimationFrame(state.rafId);
    state.rafId = null;
  }
}

function startRenderLoop() {
  if (state.isPlayingLoop) return;
  state.isPlayingLoop = true;

  if ("requestVideoFrameCallback" in video) {
    const onVideoFrame = () => {
      if (!state.isPlayingLoop) return;
      renderAsciiFrame();
      if (!video.paused && !video.ended) {
        state.rvfcId = video.requestVideoFrameCallback(onVideoFrame);
      } else {
        state.isPlayingLoop = false;
      }
    };
    state.rvfcId = video.requestVideoFrameCallback(onVideoFrame);
  } else {
    const onAnimationFrame = () => {
      if (!state.isPlayingLoop) return;
      if (video.currentTime !== state.lastVideoTime) {
        state.lastVideoTime = video.currentTime;
        renderAsciiFrame();
      }
      if (!video.paused && !video.ended) {
        state.rafId = requestAnimationFrame(onAnimationFrame);
      } else {
        state.isPlayingLoop = false;
      }
    };
    state.rafId = requestAnimationFrame(onAnimationFrame);
  }
}

function showOverlay() {
  playOverlay.hidden = false;
}

function hideOverlay() {
  playOverlay.hidden = true;
}

function syncControlLabels() {
  const paused = video.paused;
  togglePlayBtn.textContent = paused ? "[PLAY]" : "[PAUSE]";
  togglePlayBtn.setAttribute("aria-label", paused ? "Resume playback" : "Pause playback");

  const muted = video.muted;
  toggleMuteBtn.textContent = muted ? "[UNMUTE]" : "[MUTE]";
  toggleMuteBtn.setAttribute("aria-label", muted ? "Unmute audio" : "Mute audio");

  const fs = Boolean(document.fullscreenElement);
  toggleFullscreenBtn.textContent = fs ? "[EXIT]" : "[FULL]";
  toggleFullscreenBtn.setAttribute("aria-label", fs ? "Exit fullscreen" : "Enter fullscreen");
}

function announce(msg) {
  statusAnnouncer.textContent = msg;
}

function flashHudBriefly() {
  if (!playOverlay.hidden) return;
  hudControls.classList.add("is-visible");
  clearTimeout(state.hudTimer);
  state.hudTimer = setTimeout(() => {
    hudControls.classList.remove("is-visible");
  }, 1800);
}

async function startWithAudio(fromUserGesture = false) {
  state.awaitingAudioUnlock = false;
  video.muted = false;
  if (fromUserGesture) {
    hideOverlay();
  }

  try {
    await video.play();
    hideOverlay();
    syncControlLabels();
    startRenderLoop();
    renderAsciiFrame();
    announce("Playing Never Gonna Give You Up in ASCII with audio.");
    return true;
  } catch {
    if (fromUserGesture) {
      // Fallback if audio output device is restricted in a locked-down environment
      try {
        video.muted = true;
        await video.play();
        hideOverlay();
        syncControlLabels();
        startRenderLoop();
        renderAsciiFrame();
        return true;
      } catch {
        showOverlay();
      }
    } else {
      // Mobile browsers / NFC taps block unmuted autoplay: show CLICK TO PLAY and
      // attempt muted background playback so the ASCII animation starts immediately.
      state.awaitingAudioUnlock = true;
      showOverlay();
      try {
        video.muted = true;
        await video.play();
        startRenderLoop();
        renderAsciiFrame();
      } catch {
        // Low Power Mode or strict policy blocked muted autoplay too; overlay click starts both.
      }
    }
    syncControlLabels();
    return false;
  }
}

function attemptImmediateAutoplay() {
  // Show overlay if browser stalls unmuted autoplay decision (e.g. mobile WebView)
  const stallGuard = setTimeout(() => {
    if (video.paused || video.muted) {
      state.awaitingAudioUnlock = true;
      showOverlay();
    }
  }, 700);

  startWithAudio(false).then((started) => {
    clearTimeout(stallGuard);
    if (started) {
      hideOverlay();
    }
  });
}

function togglePlayPause() {
  if (video.paused) {
    startWithAudio(true);
  } else {
    video.pause();
    stopRenderLoop();
    syncControlLabels();
    announce("Playback paused.");
  }
}

function toggleMute() {
  video.muted = !video.muted;
  syncControlLabels();
  announce(video.muted ? "Audio muted." : "Audio unmuted.");
}

async function toggleFullscreen() {
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  } catch {
    // Fullscreen unsupported or blocked (e.g., iOS Safari non-video fullscreen)
  }
  syncControlLabels();
}

function init() {
  calibrateFontAndRamp();
  updateLuminanceLUT(state.emaLow, state.emaHigh);
  updateLayoutAndGrid();
  syncControlLabels();

  // Keep layout tightly locked to viewport changes and mobile orientation flips
  let resizePending = false;
  const scheduleResize = () => {
    if (resizePending) return;
    resizePending = true;
    requestAnimationFrame(() => {
      resizePending = false;
      updateLayoutAndGrid();
    });
  };

  if ("ResizeObserver" in window) {
    new ResizeObserver(scheduleResize).observe(viewportEl);
  } else {
    window.addEventListener("resize", scheduleResize);
  }

  video.addEventListener("loadeddata", () => {
    renderAsciiFrame();
  });

  video.addEventListener("play", () => {
    if (!video.muted && !state.awaitingAudioUnlock) {
      hideOverlay();
    }
    syncControlLabels();
    startRenderLoop();
  });

  video.addEventListener("pause", () => {
    stopRenderLoop();
    syncControlLabels();
  });

  video.addEventListener("seeked", () => {
    renderAsciiFrame();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopRenderLoop();
    } else if (!video.paused) {
      startRenderLoop();
      renderAsciiFrame();
    }
  });

  playOverlay.addEventListener("click", () => {
    startWithAudio(true);
  });

  togglePlayBtn.addEventListener("click", togglePlayPause);
  toggleMuteBtn.addEventListener("click", toggleMute);
  toggleFullscreenBtn.addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", syncControlLabels);

  window.addEventListener("keydown", (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const key = event.key.toLowerCase();

    if (!playOverlay.hidden && (key === " " || key === "enter")) {
      event.preventDefault();
      startWithAudio(true);
      return;
    }

    if (key === " " || key === "k") {
      event.preventDefault();
      togglePlayPause();
      flashHudBriefly();
    } else if (key === "m") {
      event.preventDefault();
      toggleMute();
      flashHudBriefly();
    } else if (key === "f") {
      event.preventDefault();
      toggleFullscreen();
      flashHudBriefly();
    }
  });

  // Reveal minimal controls briefly only on explicit pointer/touch interaction
  viewportEl.addEventListener("pointermove", (e) => {
    if (e.pointerType === "mouse") flashHudBriefly();
  });
  asciiCanvas.addEventListener("click", () => {
    if (playOverlay.hidden) flashHudBriefly();
  });

  attemptImmediateAutoplay();
}

init();
