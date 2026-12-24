// Several Plasma screens = several instances of this page, each showing a slice of one big canvas
// (the QML sizes/offsets the view). Run independently they'd drift apart at the seam, so the
// instances elect a leader (Web Locks): the leader's frame state is broadcast and followers draw
// exactly that. With one screen the page is simply its own leader and nothing changes.
// Loaded after main.js: its top-level `state` / `viz` are visible here by name.
(() => {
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
      if (t !== undefined) return kRender.call(this, t);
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
      if (m.hello) sentCover = undefined;   // a follower (re)started: resend the cover
      return;
    }
    latest = m;
    if ("cover" in m) { state.cover = m.cover; applySource(); }
  };
  ch.postMessage({ hello: true });

  function lead() {
    leader = true;
    latest = null;
    requestAnimationFrame(function tick() {
      requestAnimationFrame(tick);
      const msg = { t: state.panes.map((p) => p.kawarp.accumulatedTime), n: lastDraw[0], a: lastDraw[1], col: ownColor() };
      if (state.cover !== sentCover) { msg.cover = sentCover = state.cover; }
      ch.postMessage(msg);
    });
  }

  // Held for as long as this page lives; a waiting follower gets promoted when the leader dies.
  navigator.locks.request("spicy-leader", () => { lead(); return new Promise(() => {}); });

  window.__spicySpan = () => ({ leader, latest }); // for debugging in devtools
})();
