"use strict";

// ---------------------------------------------------------------------------
// Two flavours of the same renderer:
//   vanilla - `new Kawarp(canvas)` with stock options, constant speed.
//   sl      - Spicy Lyrics' options (dynamicBackground.ts KawarpOptionsStatic),
//             its CSS filter, its pause slowdown, and an approximation of its
//             audio-driven speed (BackgroundAnimationController.ts).
// ---------------------------------------------------------------------------

const SL_OPTIONS = {
  warpIntensity: 1,
  blurPasses: 8,
  animationSpeed: 0.1,
  saturation: 1.5,
  dithering: 0.008,
  transitionDuration: 500,
  tintIntensity: 0,
  scale: 1,
};
// SL starts at 500ms so the first cover fades in fast, then settles on 1000ms
const SL_TRANSITION_MS = 1000;
const SL_PAUSED_SPEED = 0.1;

// Shown when nothing is playing. Browsers won't expose the Windows accent (Chromium
// hard-codes AccentColor to #0075FF for privacy), so it's a WE color property instead,
// defaulting to TX24's accent (#451F2D).
const DEFAULT_FALLBACK_RGB = [0x45 / 255, 0x1f / 255, 0x2d / 255];

// One color makes a flat blob, so fan it out into nearby hues and lightnesses.
// Lightness floors matter: SL's brightness(0.65) turns a dark accent into black.
function fallbackGradient([r, g, b]) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  let h = 0, s = 0;
  if (d > 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h *= 60;
  }
  const hsl = (dh, sm, lf) =>
    `hsl(${(h + dh + 360) % 360}, ${Math.round(Math.min(1, s * sm) * 100)}%, ${Math.round(lf * 100)}%)`;
  return [
    hsl(0, 1, Math.max(l, 0.2)),
    hsl(25, 1, Math.min(0.75, Math.max(l * 1.8, 0.45))),
    hsl(-20, 1.1, Math.min(0.65, Math.max(l * 1.4, 0.32))),
    hsl(10, 0.7, Math.max(l * 0.7, 0.14)),
  ];
}

const settings = {
  style: "sl",          // "sl" | "vanilla" | "compare"
  audioReactive: true,
  sensitivity: 1,
  renderScale: 0.5,     // it's a blur, nobody can tell 0.5x from native
  showSpeed: false,
  fallbackColor: DEFAULT_FALLBACK_RGB,
  fps: 0,              // 0 = uncapped (WE passes its own limit)
};

const state = {
  panes: [],
  source: null,         // { kind: "base64" | "blob", value }
  paused: false,
};

const stage = document.getElementById("stage");
const inWallpaperEngine = () => typeof window.wallpaperRegisterAudioListener === "function";

// ---------------------------------------------------------------------------
// Panes
// ---------------------------------------------------------------------------

function createPane(flavour, showLabel) {
  const el = document.createElement("div");
  el.className = `pane ${flavour}`;
  const canvas = document.createElement("canvas");
  el.appendChild(canvas);

  let label = null;
  if (showLabel || settings.showSpeed) {
    label = document.createElement("div");
    label.className = "label";
    label.innerHTML = `<span class="name"></span><span class="speed"></span>`;
    label.querySelector(".name").textContent = showLabel
      ? (flavour === "sl" ? "Spicy Lyrics" : "Vanilla Kawarp")
      : "";
    el.appendChild(label);
  }
  stage.appendChild(el);

  const kawarp = flavour === "sl" ? new Kawarp(canvas, SL_OPTIONS) : new Kawarp(canvas);
  // Prime lastFrameTime without letting Kawarp run its own rAF loop; we drive frames.
  kawarp.start();
  kawarp.stop();

  const pane = { flavour, el, canvas, kawarp, label, speedEl: label?.querySelector(".speed") };
  sizePane(pane);
  return pane;
}

function sizePane(pane) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(pane.el.clientWidth * dpr * settings.renderScale));
  const h = Math.max(1, Math.round(pane.el.clientHeight * dpr * settings.renderScale));
  if (pane.canvas.width !== w || pane.canvas.height !== h) {
    pane.canvas.width = w;
    pane.canvas.height = h;
    pane.kawarp.resize();
  }
}

function rebuildPanes() {
  for (const p of state.panes) {
    p.kawarp.dispose();
    p.el.remove();
  }
  const flavours = settings.style === "compare" ? ["sl", "vanilla"] : [settings.style];
  const compare = flavours.length > 1;
  state.panes = flavours.map((f) => createPane(f, compare));
  state.panes.forEach(loadInto);
}

async function loadInto(pane) {
  const k = pane.kawarp;
  try {
    if (!state.source) k.loadGradient(fallbackGradient(settings.fallbackColor));
    else if (state.source.kind === "blob") await k.loadBlob(state.source.value);
    else await k.loadBase64(state.source.value);
  } catch (err) {
    console.error("[sl-wallpaper] cover failed to load", err);
    return;
  }
  if (pane.flavour === "sl" && k.transitionDuration !== SL_TRANSITION_MS) {
    setTimeout(() => k.setOptions({ transitionDuration: SL_TRANSITION_MS }), SL_OPTIONS.transitionDuration * 2);
  }
}

function setSource(source) {
  state.source = source;
  state.panes.forEach(loadInto);
}

// ---------------------------------------------------------------------------
// SL speed, approximated from live audio
//
// SL's controller works off Spotify audio analysis:
//   speed = (sectionTempo / 120) * loudnessFactor(sectionLoudness)
//         + 1.5 * exp(-5 * progressIntoBeat) * beatConfidence
//   clamped to [0.1, 3]
// We don't get that data in Wallpaper Engine, only a 128-bin spectrum at ~30Hz,
// so: slow-moving overall level stands in for section loudness, bass onsets stand
// in for beats, and the median gap between onsets stands in for tempo.
// ---------------------------------------------------------------------------

const audio = {
  level: 0,            // slow average of overall energy (~3s)
  bassAvg: 0,          // ~0.7s average of bass energy
  lastBeat: 0,
  beatInterval: 0.5,   // seconds, 120bpm until proven otherwise
  beatConfidence: 0,
  onsetGaps: [],
  lastSound: 0,
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function onAudio(arr) {
  const now = performance.now() / 1000;
  let total = 0;
  for (let i = 0; i < 128; i++) total += Math.min(arr[i], 1);
  const energy = total / 128;
  let bass = 0;
  for (let i = 0; i < 6; i++) bass += Math.min(arr[i], 1) + Math.min(arr[64 + i], 1);
  bass /= 12;

  if (energy > 0.005) audio.lastSound = now;
  audio.level += (energy - audio.level) * 0.011;

  const isOnset = bass > audio.bassAvg * 1.35 + 0.02 && bass > 0.08 && now - audio.lastBeat > 0.28;
  if (isOnset) {
    const gap = now - audio.lastBeat;
    if (gap < 1.2) {
      audio.onsetGaps.push(gap);
      if (audio.onsetGaps.length > 8) audio.onsetGaps.shift();
      const sorted = [...audio.onsetGaps].sort((a, b) => a - b);
      audio.beatInterval = clamp(sorted[sorted.length >> 1], 0.3, 1.0);
    }
    audio.lastBeat = now;
    // SL ignores beats under 0.4 confidence; strength of the onset is our confidence
    audio.beatConfidence = clamp(bass / Math.max(audio.bassAvg, 0.01) - 1, 0.4, 1);
  }
  audio.bassAvg += (bass - audio.bassAvg) * 0.05;
}

function slSpeed() {
  if (state.paused) return SL_PAUSED_SPEED;
  const now = performance.now() / 1000;
  // SL falls back to 1 when a track has no analysis; same when we hear nothing
  if (!settings.audioReactive || now - audio.lastSound > 2) return 1;

  // SL maps -40..0 dB to 0.5..1.2; WE levels are already 0..1, so scale by sensitivity
  const loudness = 0.5 + clamp((audio.level * settings.sensitivity) / 0.25, 0, 1) * 0.7;
  const tempo = clamp(0.5 / audio.beatInterval, 0.75, 1.4);
  let speed = tempo * loudness;

  const progress = (now - audio.lastBeat) / audio.beatInterval;
  if (progress < 1) speed += 1.5 * Math.exp(-5 * progress) * audio.beatConfidence;

  return clamp(speed, 0.1, 3);
}

// ---------------------------------------------------------------------------
// Render loop (ours, so WE's FPS limit is respected)
// ---------------------------------------------------------------------------

let lastFrame = 0;
let lastLabelUpdate = 0;

function frame(t) {
  requestAnimationFrame(frame);
  if (settings.fps > 0 && t - lastFrame < 1000 / settings.fps - 1) return;
  const gap = t - lastFrame;
  lastFrame = t;

  const sl = slSpeed();
  const updateLabels = t - lastLabelUpdate > 200;
  if (updateLabels) lastLabelUpdate = t;

  for (const p of state.panes) {
    const k = p.kawarp;
    if (p.flavour === "sl") k.animationSpeed = sl;
    // WE suspends rAF while a fullscreen app is up; don't fast-forward on resume
    if (gap > 250) k.lastFrameTime = performance.now();
    k.renderFrame();
    if (updateLabels && p.speedEl && settings.showSpeed) {
      p.speedEl.textContent = `${k._animationSpeed.toFixed(2)}x`;
    }
  }
}

// ---------------------------------------------------------------------------
// Wallpaper Engine wiring
// ---------------------------------------------------------------------------

window.wallpaperPropertyListener = {
  applyUserProperties(p) {
    let rebuild = false;
    if (p.style) { settings.style = p.style.value; rebuild = true; }
    if (p.audioreactive) settings.audioReactive = p.audioreactive.value;
    if (p.sensitivity) settings.sensitivity = p.sensitivity.value;
    if (p.renderscale) { settings.renderScale = p.renderscale.value; state.panes.forEach(sizePane); }
    if (p.showspeed) { settings.showSpeed = p.showspeed.value; rebuild = true; }
    if (p.fallbackcolor) {
      // WE colors arrive as "r g b" floats in 0..1
      const rgb = p.fallbackcolor.value.split(" ").map(Number);
      if (rgb.length === 3 && rgb.every(Number.isFinite)) {
        settings.fallbackColor = rgb;
        if (!state.source && !rebuild) state.panes.forEach(loadInto);
      }
    }
    if (rebuild) rebuildPanes();
  },
  applyGeneralProperties(p) {
    if (p.fps !== undefined) settings.fps = p.fps;
  },
};

rebuildPanes();
window.addEventListener("resize", () => state.panes.forEach(sizePane));
requestAnimationFrame(frame);

if (inWallpaperEngine()) {
  window.wallpaperRegisterAudioListener(onAudio);

  window.wallpaperRegisterMediaThumbnailListener((e) => {
    if (!e.thumbnail || e.thumbnail === state.source?.value) return;
    setSource({ kind: "base64", value: e.thumbnail });
  });

  window.wallpaperRegisterMediaPlaybackListener((e) => {
    state.paused = e.state !== window.wallpaperMediaIntegration.PLAYBACK_PLAYING;
  });

  window.wallpaperRegisterMediaStatusListener((e) => {
    if (!e.enabled) setSource(null);
  });
} else {
  // Plain-browser preview: pick/drop a cover, switch styles from the keyboard.
  const hint = document.getElementById("hint");
  const file = document.getElementById("file");
  hint.hidden = false;
  settings.showSpeed = true;
  rebuildPanes();

  const useFile = (f) => f && f.type.startsWith("image/") && setSource({ kind: "blob", value: f });
  hint.addEventListener("click", () => file.click());
  file.addEventListener("change", () => useFile(file.files[0]));
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => { e.preventDefault(); useFile(e.dataTransfer.files[0]); });
  window.addEventListener("keydown", (e) => {
    const styles = { "1": "sl", "2": "vanilla", "3": "compare" };
    if (styles[e.key]) { settings.style = styles[e.key]; rebuildPanes(); }
    if (e.key === " ") { state.paused = !state.paused; e.preventDefault(); }
  });
}
