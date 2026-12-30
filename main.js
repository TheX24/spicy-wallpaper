"use strict";

// ---------------------------------------------------------------------------
// Spicy Wallpaper - AGPL-3.0, see LICENSE. The SL flavour and the analysis speed controller
// below come from Spicy Lyrics (https://github.com/Spikerko/spicy-lyrics, AGPL-3.0).
//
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
// Paused motion eases out over about this long, then the page stops asking for frames.
const PAUSE_EASE_S = 0.35;
const STILL = 0.002;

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
  debug: false,
  onlineLookup: true,   // send title/artist to Spotify's catalog for the audio analysis
  fallbackColor: DEFAULT_FALLBACK_RGB,
  idleMode: "color",    // "color" | "image" (custom image when there's no cover) | "always" (custom image over covers)
  fps: 0,              // 0 = uncapped (WE passes its own limit)
  visualizer: true,
  visSize: 0.6,        // fraction of the screen's short side
  visX: 50,            // sphere center, % of screen width
  visY: 50,            // ...and height
  visColor: "cover",   // "cover" | "white"
  visLiveGain: 1,
};

const state = {
  panes: [],
  source: null,         // what's drawn: { kind: "base64" | "blob" | "url", value, custom? }
  cover: null,          // latest media cover, { kind: "base64" | "blob", value }
  custom: null,         // user's own image, { kind: "url", value, custom: true }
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
  if (showLabel || settings.debug) {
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

let desktopSlice = null;

function sizePane(pane) {
  const scale = (window.devicePixelRatio || 1) * settings.renderScale;
  const w = Math.max(1, Math.round(pane.el.clientWidth * scale));
  const h = Math.max(1, Math.round(pane.el.clientHeight * scale));
  const slice = desktopSlice;
  // Comparison labels and the divider use the original desktop-wide CSS layout.
  const rect = slice && settings.style !== "compare" && !settings.debug ? {
    x: Math.round(slice.x * scale),
    // WebGL's origin is at the bottom left.
    y: Math.round((slice.height - slice.y) * scale) - h,
    width: Math.max(1, Math.round(slice.width * scale)),
    height: Math.max(1, Math.round(slice.height * scale)),
  } : null;
  if (pane.canvas.width !== w) pane.canvas.width = w;
  if (pane.canvas.height !== h) pane.canvas.height = h;
  pane.kawarp.resize(rect);
}

function layoutStage() {
  const s = desktopSlice;
  const wide = s && (settings.style === "compare" || settings.debug);
  stage.style.inset = wide ? `${-s.y}px auto auto ${-s.x}px` : "";
  stage.style.width = wide ? `${s.width}px` : "";
  stage.style.height = wide ? `${s.height}px` : "";
}

function rebuildPanes() {
  layoutStage();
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
    else if (state.source.kind === "url") await k.loadImage(state.source.value);
    else await k.loadBase64(state.source.value);
  } catch (err) {
    console.error("[spicy-wallpaper] cover failed to load", err);
    if (state.source?.custom) state.customError = String(err?.message || err);
    return;
  }
  wake();
  if (pane.flavour === "sl" && k.transitionDuration !== SL_TRANSITION_MS) {
    setTimeout(() => k.setOptions({ transitionDuration: SL_TRANSITION_MS }), SL_OPTIONS.transitionDuration * 2);
  }
}

// The custom image wins always, or only when there's no cover, depending on the setting.
function applySource() {
  const m = settings.idleMode;
  const next = state.custom && (m === "always" || (m === "image" && !state.cover)) ? state.custom : state.cover;
  const cur = state.source;
  if (next === cur || (next && cur && next.kind === cur.kind && next.value === cur.value)) return;
  state.source = next;
  state.customError = null;
  state.panes.forEach(loadInto);
}

function setCover(cover) {
  state.cover = cover;
  applySource();
}

// WE sends the path already percent-encoded ("C%3A/.../My%20File.png"); decode so we only encode once.
const safeDecode = (v) => { try { return decodeURIComponent(v); } catch { return v; } };

// WE hands over a plain path for file properties; Kawarp wants a URL.
function setCustomImage(path) {
  if (!path) {
    state.custom = null;
  } else {
    const url = /^(file|https?|data|blob):/i.test(path) ? path : "file:///" + encodeURI(safeDecode(path).replaceAll("\\", "/")).replace(/^\/+/, "");
    if (state.custom?.value === url) return;
    state.custom = { kind: "url", value: url, custom: true, color: null, raw: path };
    averageColor(url).then((c) => {
      if (state.custom?.value !== url) return;
      state.custom.color = c && vizColor(c);
      wake();
    });
  }
  applySource();
}

// 1x1 downscale gives the image's average color for the visualizer; a tainted canvas just means no color.
async function averageColor(url) {
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = url;
    await img.decode();
    const c = document.createElement("canvas");
    c.width = c.height = 1;
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0, 1, 1);
    const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
    return [r / 255, gr / 255, b / 255];
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// What's playing, in any player: WE's media integration (Windows media controls) gives
// title/artist/album and a coarse timeline. Spotify is only the lookup catalog for the
// audio analysis (spotify.js); sync.js turns the coarse timeline into a beat-accurate
// position. No match -> the live-audio approximation below.
// ---------------------------------------------------------------------------

const media = {
  clock: new SLSync.MediaClock(),
  track: null,       // { title, artist, album }
  analysis: null,
  match: null,
  reason: "idle",
  lookupTimer: 0,
};
const aligner = new SLSync.Aligner(media.clock);
media.clock.onJump = () => { aligner.clear(); wake(); };
media.clock.onCorrect = (delta) => aligner.shift(delta);

const sameTrack = (a, b) => a && b && a.title === b.title && a.artist === b.artist && a.album === b.album;

function onMediaProperties(e) {
  const track = e?.title ? { title: e.title, artist: e.artist ?? "", album: e.albumTitle ?? "" } : null;
  if (sameTrack(track, media.track)) return;
  media.track = track;
  viz.setTrack(track);
  lookupAnalysis();
  wake();
}

// Also rerun when the "Online song lookup" property flips, so it takes effect mid-song.
function lookupAnalysis() {
  const track = media.track;
  media.analysis = media.match = null;
  media.reason = !track ? "idle" : settings.onlineLookup ? "matching" : "lookup off";
  aligner.setAnalysis(null);
  viz.setAnalysis(null);
  clearTimeout(media.lookupTimer);
  if (!track || !settings.onlineLookup || !window.SLSpotify) return;
  // The new song's timeline tends to land around the same time as its properties;
  // give its duration a moment, since the matcher uses it to tell versions apart.
  media.lookupTimer = setTimeout(async () => {
    const r = await SLSpotify.lookup({ ...track, durationMs: media.clock.duration * 1000 });
    if (media.track !== track || !settings.onlineLookup) return; // song changed or lookup turned off meanwhile
    media.analysis = r.analysis;
    media.match = r.match;
    media.reason = r.reason;
    aligner.setAnalysis(r.analysis);
    viz.setAnalysis(r.analysis);
    wake();
  }, 800);
}

// ---------------------------------------------------------------------------
// SL speed with analysis: BackgroundAnimationController.ts, line for line.
// ---------------------------------------------------------------------------

const BASE_TEMPO = 120.0;
const BEAT_PULSE_MAX = 1.5;
const BEAT_PULSE_DECAY = 5.0;
const MIN_BEAT_CONFIDENCE = 0.4;

// SL uses Array.find; these lists are sorted and back to back, so a binary search finds the same one.
function activeElement(list, t) {
  let lo = 0, hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, el = list[mid];
    if (t < el.start) hi = mid - 1;
    else if (t >= el.start + el.duration) lo = mid + 1;
    else return el;
  }
  return null;
}

const loudnessFactor = (dB) => 0.5 + Math.max(0, (dB + 40) / 40) * 0.7;

function analysisSpeed(t, data) {
  const section = activeElement(data.sections, t);
  let speed = section
    ? (section.tempo / BASE_TEMPO) * loudnessFactor(section.loudness)
    : (data.track.tempo / BASE_TEMPO) * loudnessFactor(data.track.loudness);

  const beat = activeElement(data.beats, t);
  if (beat && beat.confidence > MIN_BEAT_CONFIDENCE) {
    const progress = (t - beat.start) / beat.duration;
    speed += BEAT_PULSE_MAX * Math.exp(-BEAT_PULSE_DECAY * progress) * beat.confidence;
  }
  return Math.max(0.1, Math.min(speed, 3.0));
}

// ---------------------------------------------------------------------------
// SL speed without analysis, approximated from live audio
//
// We only get a 128-bin spectrum at ~30Hz, so: slow-moving overall level stands in
// for section loudness, bass onsets stand in for beats, and the median gap between
// onsets stands in for tempo.
// ---------------------------------------------------------------------------

const audio = {
  level: 0,            // slow average of overall energy (~3s)
  bassAvg: 0,          // ~0.7s average of bass energy
  lastBeat: 0,
  beatInterval: 0.5,   // seconds, 120bpm until proven otherwise
  beatConfidence: 0,
  onsetGaps: [],
  lastSound: 0,
  energy: 0,           // latest frame, for the visualizer's live mode
};

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function onAudio(arr) {
  const now = performance.now() / 1000;
  let total = 0;
  for (let i = 0; i < 128; i++) total += Math.min(arr[i], 1);
  const energy = total / 128;
  audio.energy = energy;
  let bass = 0;
  for (let i = 0; i < 6; i++) bass += Math.min(arr[i], 1) + Math.min(arr[64 + i], 1);
  bass /= 12;

  if (energy > 0.005) audio.lastSound = now;
  audio.level += (energy - audio.level) * 0.011;
  aligner.feed(energy);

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
  if (!settings.audioReactive) return 1;
  if (media.analysis && media.clock.known) return analysisSpeed(aligner.position(), media.analysis);
  const now = performance.now() / 1000;
  // SL falls back to 1 when a track has no analysis; same when we hear nothing
  if (now - audio.lastSound > 2) return 1;

  // SL maps -40..0 dB to 0.5..1.2; WE levels are already 0..1, so scale by sensitivity
  const loudness = 0.5 + clamp((audio.level * settings.sensitivity) / 0.25, 0, 1) * 0.7;
  const tempo = clamp(0.5 / audio.beatInterval, 0.75, 1.4);
  let speed = tempo * loudness;

  const progress = (now - audio.lastBeat) / audio.beatInterval;
  if (progress < 1) speed += 1.5 * Math.exp(-5 * progress) * audio.beatConfidence;

  return clamp(speed, 0.1, 3);
}

// ---------------------------------------------------------------------------
// Visualizer overlay (visualizer.js, Konsl's NCS sphere)
// ---------------------------------------------------------------------------

const viz = {
  canvas: document.getElementById("viz"),
  renderer: null,
  error: null,
  coverColor: null,   // [r, g, b] 0..1 from the media thumbnail
  amp: 0,             // last rendered amplitude, for debug
  lastT: 0,
  motion: 1,          // 1 while playing, eases to 0 on pause

  init() {
    try {
      this.renderer = new SLVisualizer.NCSVisualizer(this.canvas);
    } catch (err) {
      this.error = err.message;
      console.error("[spicy-wallpaper] visualizer unavailable", err);
    }
    this.layout();
  },

  layout() {
    const on = settings.visualizer && !!this.renderer;
    this.canvas.hidden = !on;
    if (!on) return;
    const { x, y, width, height } = desktopSlice ?? { x: 0, y: 0, width: innerWidth, height: innerHeight };
    const css = Math.min(width, height) * settings.visSize;
    this.canvas.style.width = this.canvas.style.height = `${css}px`;
    this.canvas.style.left = `${width * settings.visX / 100 - x}px`;
    this.canvas.style.top = `${height * settings.visY / 100 - y}px`;
    // Keep advancing the shared animation clock even when the sphere is on another screen.
    const left = width * settings.visX / 100 - x - css / 2;
    const top = height * settings.visY / 100 - y - css / 2;
    const outside = left >= innerWidth || top >= innerHeight || left + css <= 0 || top + css <= 0;
    this.canvas.hidden = outside;
    this.renderer.resize(outside ? 16 : Math.min(1600, css * (devicePixelRatio || 1)));
  },

  setTrack(track) {
    // Konsl seeds from analysis meta.timestamp; a hash of the song works the same way:
    // every song gets its own sphere, and the same song always gets the same one.
    let h = 2166136261;
    for (const ch of track ? `${track.title}|${track.artist}` : "") h = Math.imul(h ^ ch.codePointAt(0), 16777619);
    this.seed = h;
    this.renderer?.setAnalysis(null, h);
  },

  setAnalysis(analysis) {
    this.renderer?.setAnalysis(analysis, this.seed ?? 0);
  },

  color() {
    if (settings.visColor === "white") return [1, 1, 1];
    // No cover (nothing playing, or a track without art): match the background's idle color.
    const c = state.source?.custom ? state.source.color : this.coverColor;
    return state.source && c ? c : vizColor(settings.fallbackColor);
  },

  frame(t) {
    if (!settings.visualizer || !this.renderer) return;
    const dt = this.lastT ? Math.min(0.1, (t - this.lastT) / 1000) : 0;
    this.lastT = t;
    this.motion += ((state.paused ? 0 : 1) - this.motion) * (1 - Math.exp(-dt / PAUSE_EASE_S));
    const progress = media.analysis && media.clock.known ? aligner.position() : null;
    const live = liveLoudness();
    this.renderer.setColor(this.color());
    this.renderer.render(progress, dt * this.motion, state.paused ? 0 : live);
    this.amp = this.renderer.lastAmplitude;
  },

  get still() {
    return !settings.visualizer || !this.renderer || this.motion < STILL;
  },
};

// The live spectrum's RMS sits around 0.30-0.42 on music where the analysis curve the sphere is
// tuned for spans 0.4-0.9 (measured side by side in WE), so stretch it onto the same range.
const liveLoudness = () =>
  Math.min(1, Math.max(0, (Math.sqrt(audio.energy) - 0.12) * 2.8 * settings.visLiveGain));

// WE's thumbnail colors may come as "#rrggbb", "rgb(r, g, b)" or "r g b" floats
function parseColor(v) {
  if (!v) return null;
  if (typeof v === "string" && v.startsWith("#") && v.length >= 7) {
    return [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16) / 255);
  }
  const n = String(v).match(/[\d.]+/g)?.map(Number);
  if (!n || n.length < 3) return null;
  return n.slice(0, 3).some((x) => x > 1) ? n.slice(0, 3).map((x) => x / 255) : n.slice(0, 3);
}

// Glowing dots on SL's dimmed background need some light in them: keep the hue, lift the floor.
function vizColor(rgb) {
  const max = Math.max(...rgb);
  if (max <= 0) return [0.85, 0.85, 0.85];
  const lift = Math.max(1, 0.85 / max);
  return rgb.map((c) => Math.min(1, c * lift));
}

// ---------------------------------------------------------------------------
// Render loop (ours, so WE's FPS limit is respected)
// ---------------------------------------------------------------------------

let lastFrame = 0;
let lastLabelUpdate = 0;
let frameRequest = 0;
let onFrameDrawn = null;   // linux/span.js shares each drawn frame with the other screens
let covered = false;       // a window hides the whole page (set by the host, see setCovered)

// Asking for frames keeps the whole page compositing even when nothing moves, so a paused page
// stops asking once it's still. Anything that changes the picture has to call this afterwards.
function wake() {
  if (!frameRequest && !covered) frameRequest = requestAnimationFrame(frame);
}

// Plasma has no say in a page's frames the way WE does, so its QML calls this instead.
function setCovered(on) {
  if (covered === on) return;
  covered = on;
  window.dispatchEvent(new Event("spicycovered"));
  wake();
}

const isStill = () => state.paused && !settings.debug && viz.still &&
  state.panes.every((p) => !p.kawarp.isTransitioning && p.kawarp._animationSpeed < STILL);

function frame(t) {
  frameRequest = 0;
  if (settings.fps > 0 && t - lastFrame < 1000 / settings.fps - 1) return wake();
  const gap = t - lastFrame;
  lastFrame = t;

  const sl = slSpeed();
  const updateLabels = t - lastLabelUpdate > 200;
  if (updateLabels) lastLabelUpdate = t;

  for (const p of state.panes) {
    const k = p.kawarp;
    if (p.flavour === "sl") k.animationSpeed = sl;
    // Set directly: the public setter won't go below 0.1.
    k._targetAnimationSpeed = state.paused ? 0 : k._targetAnimationSpeed || 1;
    // WE suspends rAF while a fullscreen app is up; don't fast-forward on resume
    if (gap > 250) k.lastFrameTime = performance.now();
    k.renderFrame();
    if (updateLabels && p.speedEl && settings.debug) {
      p.speedEl.textContent = `${k._animationSpeed.toFixed(2)}x`;
    }
  }
  viz.frame(t);
  if (updateLabels && settings.debug) renderDebug();
  onFrameDrawn?.();
  if (!isStill()) wake();
}

const debugEl = document.getElementById("debug");

function renderDebug() {
  const m = media;
  const lines = [];
  lines.push(m.track ? `${m.track.title} — ${m.track.artist}` : "nothing playing");
  lines.push(m.match ? `spotify: ${m.match.title} — ${m.match.artists.join(", ")} (score ${m.match.score}, ${m.reason})`
    : `spotify: ${m.reason}`);
  if (m.analysis) {
    const a = aligner;
    lines.push(`pos ${aligner.position().toFixed(2)}s  clock ${m.clock.position().toFixed(2)}s  ` +
      `offset ${a.offset >= 0 ? "+" : ""}${a.offset.toFixed(2)}s ${a.locked ? "locked" : "searching"}  r ${a.r.toFixed(2)}`);
    lines.push(`speed source: analysis (tempo ${m.analysis.track.tempo.toFixed(0)})`);
  } else {
    lines.push("speed source: live audio approximation");
  }
  lines.push(state.custom
    ? `custom image (${settings.idleMode}): ${state.source?.custom ? "showing" : "not showing"}` +
      `${state.customError ? ` - FAILED: ${state.customError}` : ""}
  raw: ${state.custom.raw}
  url: ${state.custom.value}`
    : "custom image: none set");
  lines.push(viz.renderer
    ? `visualizer: ${settings.visualizer ? (media.analysis ? "analysis" : "live audio") : "off"}  amp ${viz.amp.toFixed(2)}  ` +
      `live ${liveLoudness().toFixed(2)}  color ${viz.color().map((c) => c.toFixed(2)).join(" ")}`
    : `visualizer: unavailable (${viz.error})`);
  debugEl.textContent = lines.join("\n");
}

// ---------------------------------------------------------------------------
// Wallpaper Engine wiring
// ---------------------------------------------------------------------------

window.wallpaperPropertyListener = {
  applyUserProperties(p) {
    let rebuild = false;
    if (p.style && settings.style !== p.style.value) { settings.style = p.style.value; rebuild = true; }
    if (p.audioreactive) settings.audioReactive = p.audioreactive.value;
    if (p.sensitivity) settings.sensitivity = p.sensitivity.value;
    if (p.renderscale) { settings.renderScale = p.renderscale.value; state.panes.forEach(sizePane); }
    if (p.visualizer) settings.visualizer = p.visualizer.value;
    if (p.vissize) settings.visSize = p.vissize.value;
    if (p.viscolor) settings.visColor = p.viscolor.value;
    if (p.visgain) settings.visLiveGain = p.visgain.value;
    if (p.visx) settings.visX = p.visx.value;
    if (p.visy) settings.visY = p.visy.value;
    if (p.visualizer || p.vissize || p.visx || p.visy) viz.layout();
    if (p.onlinelookup && p.onlinelookup.value !== settings.onlineLookup) {
      settings.onlineLookup = p.onlinelookup.value;
      lookupAnalysis();
    }
    if (p.debug && settings.debug !== p.debug.value) { settings.debug = p.debug.value; debugEl.hidden = !settings.debug; rebuild = true; }
    if (p.customimage) setCustomImage(p.customimage.value);
    if (p.idlemode) { settings.idleMode = p.idlemode.value; applySource(); }
    if (p.fallbackcolor) {
      // WE colors arrive as "r g b" floats in 0..1
      const rgb = p.fallbackcolor.value.split(" ").map(Number);
      if (rgb.length === 3 && rgb.every(Number.isFinite)) {
        settings.fallbackColor = rgb;
        if (!state.source && !rebuild) state.panes.forEach(loadInto);
      }
    }
    if (rebuild) rebuildPanes();
    wake();
  },
  applyGeneralProperties(p) {
    if (p.fps !== undefined) settings.fps = p.fps;
  },
};

rebuildPanes();
viz.init();
window.addEventListener("resize", () => { state.panes.forEach(sizePane); viz.layout(); wake(); });
wake();

if (inWallpaperEngine()) {
  window.wallpaperRegisterAudioListener(onAudio);

  window.wallpaperRegisterMediaThumbnailListener((e) => {
    if (!e.thumbnail || e.thumbnail === state.cover?.value) return;
    setCover({ kind: "base64", value: e.thumbnail });
    const c = parseColor(e.primaryColor);
    viz.coverColor = c && vizColor(c);
    wake();
  });

  window.wallpaperRegisterMediaPlaybackListener((e) => {
    const paused = e.state !== window.wallpaperMediaIntegration.PLAYBACK_PLAYING;
    media.clock.setPlaying(!paused);
    if (paused === state.paused) return;   // the Linux server repeats this every second
    state.paused = paused;
    wake();
  });

  window.wallpaperRegisterMediaTimelineListener((e) => media.clock.timeline(e.position, e.duration));
  window.wallpaperRegisterMediaPropertiesListener(onMediaProperties);

  window.wallpaperRegisterMediaStatusListener((e) => {
    if (e.enabled) return;
    setCover(null);
    onMediaProperties(null);
  });
} else {
  // Plain-browser preview: pick/drop a cover, switch styles from the keyboard.
  const hint = document.getElementById("hint");
  const file = document.getElementById("file");
  hint.hidden = false;
  settings.debug = true;
  debugEl.hidden = false;
  rebuildPanes();

  const useFile = (f) => f && f.type.startsWith("image/") && setCover({ kind: "blob", value: f });
  hint.addEventListener("click", () => file.click());
  file.addEventListener("change", () => useFile(file.files[0]));
  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => { e.preventDefault(); useFile(e.dataTransfer.files[0]); });
  window.addEventListener("keydown", (e) => {
    const styles = { "1": "sl", "2": "vanilla", "3": "compare" };
    if (styles[e.key]) { settings.style = styles[e.key]; rebuildPanes(); }
    if (e.key === " ") { state.paused = !state.paused; wake(); e.preventDefault(); }
  });
}
