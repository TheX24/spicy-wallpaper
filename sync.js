"use strict";

// ---------------------------------------------------------------------------
// Where are we in the song, precisely enough to hit beats?
//
// Wallpaper Engine's timeline only reports whole seconds, about every 5 s. So:
//   MediaClock - free-runs between reports; each report "pos: 8" means the true position
//                is in [8, 9), so the clock gets squeezed into that window (and hard-reset
//                when it's far outside, i.e. a seek or a new track).
//   Aligner    - slides the analysis' loudness curve against the live spectrum's loudness
//                and keeps the lag where they agree best. That fixes the last sub-second,
//                plus whatever latency the audio capture adds, for any player.
// ---------------------------------------------------------------------------

(function (root) {
  const now = () => performance.now();
  const SEEK_S = 3;            // clock disagreements beyond this are a seek, not drift

  class MediaClock {
    constructor(clock = now) {
      this.now = clock;
      this.playing = false;
      this.basePos = 0;      // seconds at baseAt
      this.baseAt = clock();
      this.duration = 0;
      this.known = false;    // had at least one timeline report for this track
      this.onJump = null;    // called on seek / track change
    }

    position(at = this.now()) {
      return this.playing ? this.basePos + (at - this.baseAt) / 1000 : this.basePos;
    }

    setPlaying(playing) {
      if (playing === this.playing) return;
      const at = this.now();
      this.basePos = this.position(at);
      this.baseAt = at;
      this.playing = playing;
    }

    timeline(pos, duration) {
      const at = this.now();
      const durationChanged = Math.abs(duration - this.duration) > 1;
      this.duration = duration;
      const predicted = this.position(at);
      // A new song, or a jump too big to be clock error: start over.
      if (!this.known || durationChanged || Math.abs(predicted - (pos + 0.5)) > SEEK_S) {
        this.basePos = pos + 0.5;
        this.baseAt = at;
        this.known = true;
        this.onJump?.();
        return;
      }
      // Otherwise squeeze into [pos, pos + 1). WE replays a stale report on startup, so the
      // first real one can be a second or two off; that's a correction, not a seek.
      let delta = 0;
      if (predicted < pos) delta = pos - predicted;
      else if (predicted > pos + 1) delta = pos + 1 - predicted;
      if (delta) {
        this.basePos += delta;
        this.onCorrect?.(delta);
      }
    }

    reset() {
      this.known = false;
      this.basePos = 0;
      this.baseAt = this.now();
      this.onJump?.();
    }
  }

  // -------------------------------------------------------------------------

  const RATE = 30;             // WE's audio callback rate; also the analysis curve's sample rate
  const WINDOW_S = 10;         // how much recent audio to compare
  const LAG_HISTORY = 5;       // accepted lags the offset is the median of
  const MAX_LAG_S = 0.9;       // clock error is < 1 s once WE's reports have squeezed it
  // Repetitive music correlates nearly as well a beat or two over. Lags far from the clock
  // pay this much r per second, so an alias only wins when it's clearly better.
  const LAG_PENALTY = 0.2;
  const MIN_R = 0.3;           // correlation needed to trust a lag
  const MIN_LEAD = 0.12;       // ...and by how much it has to beat the typical lag

  class Aligner {
    constructor(clock) {
      this.clock = clock;
      this.curve = null;       // analysis loudness flux, RATE samples per second
      this.samples = [];       // { pos, flux } from live audio
      this.lastEnergy = 0;
      this.offset = 0;         // seconds to add to clock.position()
      this.locked = false;
      this.r = 0;
      this.lastSolve = 0;
    }

    setAnalysis(analysis) {
      this.curve = analysis ? fluxCurve(analysis) : null;
      this.clear();
    }

    /**
     * The clock moved by delta. Samples were stamped with the old clock, and a locked offset was
     * measured against it, so move both: the best estimate stays put, and the next solve decides.
     */
    shift(delta) {
      for (const s of this.samples) s.pos += delta;
      if (this.locked) {
        this.lags = this.lags.map((l) => l - delta);
        this.offset -= delta;
      }
    }

    clear() {
      this.samples = [];
      this.lags = [];
      this.offset = 0;
      this.locked = false;
      this.r = 0;
    }

    /** One WE audio frame: overall energy in 0..1. */
    feed(energy) {
      if (!this.clock.playing || !this.clock.known) { this.lastEnergy = energy; return; }
      // Amplitude-ish, so quiet passages still have shape; flux = how much louder than last frame.
      const v = Math.sqrt(energy);
      const flux = Math.max(0, v - this.lastEnergy);
      this.lastEnergy = v;
      this.samples.push({ pos: this.clock.position(), flux });
      if (this.samples.length > WINDOW_S * RATE) this.samples.shift();

      const t = now();
      if (this.curve && t - this.lastSolve > 1000 && this.samples.length > RATE * 4) {
        this.lastSolve = t;
        this.solve();
      }
    }

    solve() {
      const s = this.samples, c = this.curve;
      const live = s.map((x) => x.flux);
      const liveMean = mean(live), liveDev = std(live, liveMean);
      if (liveDev < 1e-4) return; // silence tells us nothing

      const steps = Math.round(MAX_LAG_S * RATE);
      const scores = [];
      let best = -1, bestScore = -Infinity, bestLag = 0;
      for (let k = -steps; k <= steps; k++) {
        const lag = k / RATE;
        const ref = s.map((x) => c[Math.round((x.pos + lag) * RATE)] ?? 0);
        const r = pearson(live, liveMean, liveDev, ref);
        scores.push(r);
        const score = r - LAG_PENALTY * Math.abs(lag);
        if (score > bestScore) { bestScore = score; best = r; bestLag = lag; }
      }
      const typical = median(scores);
      this.r = best;
      if (best < MIN_R || best - typical < MIN_LEAD) return;
      // Median of the recent accepted lags: one noisy window (or a weak first lock) can't
      // yank the beat around, and a real change still wins after three solves.
      this.lags.push(bestLag);
      if (this.lags.length > LAG_HISTORY) this.lags.shift();
      this.offset = median(this.lags);
      this.locked = true;
    }

    /** Best estimate of the song position in seconds. */
    position() {
      return this.clock.position() + this.offset;
    }
  }

  // Segment loudness as a curve: loudness_start -> loudness_max at loudness_max_time -> next start,
  // in linear amplitude, then positive differences (onsets), like the live side.
  function fluxCurve(a) {
    const amp = ampCurve(a), n = amp.length;
    const flux = new Float32Array(n);
    for (let j = 1; j < n; j++) flux[j] = Math.max(0, amp[j] - amp[j - 1]);
    return flux;
  }

  function ampCurve(a) {
    const n = Math.ceil((a.track.duration || 0) * RATE) + RATE;
    const amp = new Float32Array(n);
    const segs = a.segments;
    for (let i = 0; i < segs.length; i++) {
      const g = segs[i];
      const peakT = g.start + g.loudness_max_time;
      const end = g.start + g.duration;
      const endDb = segs[i + 1]?.loudness_start ?? g.loudness_start;
      const from = Math.max(0, Math.floor(g.start * RATE)), to = Math.min(n - 1, Math.ceil(end * RATE));
      for (let j = from; j <= to; j++) {
        const t = j / RATE;
        const db = t <= peakT
          ? lerp(g.loudness_start, g.loudness_max, (t - g.start) / Math.max(1e-3, peakT - g.start))
          : lerp(g.loudness_max, endDb, (t - peakT) / Math.max(1e-3, end - peakT));
        amp[j] = Math.pow(10, db / 20);
      }
    }
    return amp;
  }

  const lerp = (a, b, t) => a + (b - a) * Math.min(1, Math.max(0, t));
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const std = (xs, m) => Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / xs.length);
  const median = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
  function pearson(a, am, ad, b) {
    const bm = mean(b), bd = std(b, bm);
    if (bd < 1e-6) return 0;
    let acc = 0;
    for (let i = 0; i < a.length; i++) acc += (a[i] - am) * (b[i] - bm);
    return acc / (a.length * ad * bd);
  }

  root.SLSync = { MediaClock, Aligner, fluxCurve, ampCurve, RATE };
})(typeof window !== "undefined" ? window : globalThis);
