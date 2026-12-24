// Fakes the slice of Wallpaper Engine's web API that main.js uses, fed by linux/server.py.
// Loaded before main.js: main.js checks for wallpaperRegisterAudioListener at load time.
(() => {
  const listeners = {};
  const reg = (name) => (cb) => { listeners[name] = cb; };

  window.wallpaperMediaIntegration = { PLAYBACK_STOPPED: 0, PLAYBACK_PLAYING: 1, PLAYBACK_PAUSED: 2 };
  window.wallpaperRegisterAudioListener = reg("audio");
  window.wallpaperRegisterMediaThumbnailListener = reg("thumbnail");
  window.wallpaperRegisterMediaPlaybackListener = reg("playback");
  window.wallpaperRegisterMediaTimelineListener = reg("timeline");
  window.wallpaperRegisterMediaPropertiesListener = reg("properties");
  window.wallpaperRegisterMediaStatusListener = reg("status");
  const emit = (name, arg) => { try { listeners[name]?.(arg); } catch (e) { console.error("[shim]", name, e); } };

  // spotify.js talks to Spotify directly, which a normal page can't (CORS). WE relaxes that
  // for file:// wallpapers; here the local server forwards those few requests instead.
  const SPOTIFY_HOSTS = new Set(["open.spotify.com", "api-partner.spotify.com", "spclient.wg.spotify.com"]);
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    let host = "";
    try { host = new URL(url).hostname; } catch { /* relative URL */ }
    if (SPOTIFY_HOSTS.has(host)) return realFetch("/linux/proxy?u=" + encodeURIComponent(url), init);
    return realFetch(input, init);
  };

  // Same trick as main.js' averageColor: 1x1 downscale. The data URI is same-origin-safe.
  async function averageColor(src) {
    try {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = c.height = 1;
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0, 1, 1);
      const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
      return [r, gr, b].map((x) => (x / 255).toFixed(4)).join(" ");
    } catch {
      return null;
    }
  }

  const toProps = (obj) => Object.fromEntries(Object.entries(obj).map(([k, value]) => [k, { value }]));

  async function init() {
    try {
      const cfg = await (await realFetch("/linux/props.json")).json();
      // WE hands over a local path for file properties; main.js wants a URL, so route it via the server.
      if (cfg.customimage && !/^(file|https?|data|blob):/i.test(cfg.customimage)) {
        cfg.customimage = `${location.origin}/linux/img?path=${encodeURIComponent(cfg.customimage)}`;
      }
      window.wallpaperPropertyListener?.applyUserProperties(toProps(cfg));
      window.wallpaperPropertyListener?.applyGeneralProperties({ fps: Number(cfg.fps ?? 60) });
    } catch (e) {
      console.error("[shim] props failed, using built-in defaults", e);
    }

    const es = new EventSource("/linux/events");
    es.onmessage = async (m) => {
      const e = JSON.parse(m.data);
      switch (e.t) {
        case "audio": emit("audio", e.bars); break;
        case "playback":
          emit("playback", { state: e.playing ? 1 : 2 });
          break;
        case "timeline": emit("timeline", { position: e.position, duration: e.duration }); break;
        case "status":
          // No player: drop any stale "paused" from the last one, so the speed follows live audio.
          if (!e.enabled) emit("playback", { state: 1 });
          emit("status", { enabled: e.enabled });
          break;
        case "media":
          emit("properties", { title: e.title, artist: e.artist, albumTitle: e.album });
          if (e.art) emit("thumbnail", { thumbnail: e.art, primaryColor: await averageColor(e.art) });
          break;
      }
    };
  }

  window.addEventListener("load", init);
})();
