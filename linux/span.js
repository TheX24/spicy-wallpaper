// Several Plasma screens = several instances of this page, each showing a slice of one big canvas
// (the QML supplies the desktop coordinates). Run independently they'd drift apart at the seam, so the
// instances elect a leader (Web Locks): the leader's frame state is broadcast and followers draw
// exactly that. With one screen the page is simply its own leader and nothing changes.
// Loaded after main.js: its top-level `state` / `viz` are visible here by name.
(() => {
  window.setDesktopSlice = (x, y, width, height) => {
    if (width <= 0 || height <= 0) return;
    desktopSlice = { x, y, width, height };
    layoutStage();
    state.panes.forEach(sizePane);
    viz.layout();
    wake();
  };

  if (!navigator.locks || !window.BroadcastChannel) return;
  const ch = new BroadcastChannel("spicy-span");
  let leader = false;
  let latest = null;            // follower: newest leader frame
  let lastDraw = [0, 0];        // leader: noiseOffset, amplitude of the sphere's last draw
  let sentCover;                // leader: last cover object we broadcast

  // Kawarp: a follower renders at the leader's animation time instead of accumulating its own.
  const kProto = window.Kawarp.prototype;
  const kRender = kProto.renderFrame;
  kProto.renderFrame = function (time) {
    if (!leader && latest && time === undefined) {
      const i = state.panes.findIndex((p) => p.kawarp === this);
      const t = latest.t[i] ?? latest.t[0];
      if (t !== undefined) {
        // Kawarp only eases its speed on its own clock, and main.js waits for that before it stops.
        this._animationSpeed += (this._targetAnimationSpeed - this._animationSpeed) * 0.05;
        // Carry on from here if this page becomes the leader.
        this.accumulatedTime = t;
        this.lastFrameTime = performance.now();
        return kRender.call(this, t);
      }
    }
    return kRender.call(this, time);
  };

  // Sphere: draw() is pure in (noiseOffset, amplitude); a follower swaps in the leader's.
  const vProto = SLVisualizer.NCSVisualizer.prototype;
  const vDraw = vProto.draw;
  vProto.draw = function (n, a) {
    if (!leader && latest) { n = latest.n; a = latest.a; } else lastDraw = [n, a];
    return vDraw.call(this, n, a);
  };
  const ownColor = viz.color.bind(viz);
  viz.color = () => (!leader && latest ? latest.col : ownColor());

  ch.onmessage = ({ data: m }) => {
    if (leader) {
      if (m.hello) { sentCover = undefined; wake(); }   // a follower (re)started: resend the cover
      return;
    }
    if (m.hello) return;   // meant for the leader; it isn't a frame
    latest = m;
    if ("cover" in m) { state.cover = m.cover; applySource(); }
    // Draws this one frame even when paused, so both screens stop on the same picture.
    wake();
  };
  ch.postMessage({ hello: true });

  function lead() {
    leader = true;
    // The background already carries the old leader's time; the sphere keeps its own.
    if (latest && viz.renderer) { viz.renderer.liveOffset = latest.n; viz.renderer.liveAmp = latest.a; }
    latest = null;
    onFrameDrawn = () => {
      const msg = { t: state.panes.map((p) => p.kawarp.accumulatedTime), n: lastDraw[0], a: lastDraw[1], col: ownColor() };
      if (state.cover !== sentCover) { msg.cover = sentCover = state.cover; }
      ch.postMessage(msg);
    };
    wake();
  }

  // Held until this page dies or a window covers its screen; then a waiting follower is promoted.
  // A covered page draws nothing, so leading from there would freeze the screens still in view.
  let stepDown = null;
  let waiting = null;
  function queue() {
    waiting = new AbortController();
    navigator.locks.request("spicy-leader", { signal: waiting.signal }, () => {
      waiting = null;
      if (covered) return;
      lead();
      return new Promise((release) => { stepDown = release; });
    }).catch(() => {});   // aborted: covered before its turn came
  }
  window.addEventListener("spicycovered", () => {
    if (covered) {
      waiting?.abort();
      waiting = null;
      leader = false;
      onFrameDrawn = null;
      stepDown?.();
      stepDown = null;
    } else {
      ch.postMessage({ hello: true });   // whoever leads now sends where it is
      queue();
    }
  });
  queue();

  window.__spicySpan = () => ({ leader, latest }); // for debugging in devtools
})();
