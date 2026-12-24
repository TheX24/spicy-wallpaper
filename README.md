# Spicy Wallpaper

A Wallpaper Engine web wallpaper that renders Spicy Lyrics' Kawarp background from whatever is playing, using Wallpaper Engine's media integration (Windows media controls) for the cover and its audio listener for speed.

## Styles

- **Spicy Lyrics** (default): SL's Kawarp options (`KawarpOptionsStatic` in SL's `dynamicBackground.ts`), its `saturate(2.5) brightness(0.65)` filter, 500ms first-cover fade then 1000ms, and an ease to a full stop while paused.
- **Vanilla Kawarp**: stock `new Kawarp(canvas)`.
- **Compare**: both side by side.

**Custom image** (Background group) swaps the media cover for a picture of your own, either only when nothing is playing or always. The visualizer takes its tint from the image's average color.


## Speed: SL's controller, for any player

SL drives animation speed from Spotify's audio analysis (`BackgroundAnimationController.ts`, ported line for line in `main.js`). The wallpaper gets that analysis no matter which app is playing:

1. **What's playing** comes from Wallpaper Engine's media integration (Windows media controls): title, artist, album, a timeline.
2. **Spotify is only the catalog** (`spotify.js`, ported from Spicy Player Next): an anonymous web-player token from the embed page, a `searchDesktop` search, Spicy Player's matcher (title/artist/duration scoring, version-conflict and winner-margin checks), then `audio-attributes/v1/audio-analysis`. Video titles like `Artist - Song (Official Audio) ft. X` get a cleaned query. Results (including misses) are cached a month in localStorage, packed to ~70 KB a song.
3. **Position** (`sync.js`): WE's timeline is whole seconds every ~5 s, so `MediaClock` free-runs and squeezes itself into each `[pos, pos+1)` report, and `Aligner` slides the analysis' segment-loudness curve against the live spectrum (±1.3 s, Pearson on onset flux) and keeps the median of recent agreeing lags. Clock corrections shift the aligner instead of resetting it; only a seek (>3 s) or a new song starts over.

No match, no analysis, or Spotify changed something: the live-audio approximation takes over (slow overall level for section loudness, bass onsets for beats, median onset gap for tempo).

This only works because Wallpaper Engine runs `file://` wallpapers with CORS relaxed; a normal browser tab can't read the embed page. It's Spotify's undocumented web contract, so expect the occasional breakage. `SEARCH_SHA256` in `spotify.js` is a persisted-query hash Spotify rotates; when search starts failing with "rotated", that's the line to update.

**Online song lookup** (Privacy, on by default) is the off switch for all of this: off, nothing leaves the machine and speed and the visualizer run on live audio only. Flipping it mid-song drops or refetches the analysis right away.

Turn on **Show debug info** in the wallpaper's properties to see the match, the clock, the aligner's offset and correlation, and which speed source is active.

## Visualizer

`visualizer.js` is the NCS particle sphere from [Konsl's spicetify-visualizer](https://github.com/Konsl/spicetify-visualizer), ported from React to plain WebGL2 with its shaders unchanged: a 322×322 grid pushed through 3D Perlin noise and wrapped onto a feathered sphere, drawn as ~104k instanced dots, Gaussian-blurred for the glow, tinted with the cover's primary color. Its size and noise speed follow the analysis loudness curve at the aligner's position; without a Spotify match they follow the live spectrum instead (its RMS remapped onto the analysis' range). Size, position, color and live gain are wallpaper properties.

## Install

Wallpaper Engine → **Create Wallpaper** → pick `index.html`. Media integration must be enabled in Wallpaper Engine's settings; without it you get a fallback gradient.

WE works on its own copy in `wallpaper_engine\projects\myprojects\spicy_wallpaper`. `.\deploy.ps1` (PowerShell 7) copies changed files there; for `project.json` it only replaces the repo's keys (title, description, properties) and leaves WE's publish metadata (workshopid, version, tags, ratings) alone. Then **Update** in WE's editor pushes it to the Workshop. Edit in the repo, not WE's folder: deploy overwrites it.

## Linux (KDE Plasma 6)

Wallpaper Engine has no Linux version, so `linux/` runs the same page without it. A small local server (`linux/server.py`) stands in for WE's hooks: now-playing info, cover and position from MPRIS (any player), the audio spectrum from `cava`, and a forwarder for the Spotify lookup (a normal page is CORS-blocked). A Plasma wallpaper plugin hosts the page in a `WebEngineView`. The WE files are untouched, and `deploy.ps1` skips `linux/`.

Needs `python3`, `busctl` (systemd), `cava` and Qt WebEngine (Fedora: `sudo dnf install cava qt6-qtwebengine`).

```bash
bash linux/install.sh
```

Then right-click the desktop → Configure Desktop and Wallpaper → Wallpaper type → **Spicy Wallpaper**. To check it first, open `http://127.0.0.1:8767/linux/index.html` in a browser. `bash linux/install.sh --uninstall` removes everything.

Settings use the same keys as the WE properties in `project.json`; put overrides in `~/.config/spicy-wallpaper/config.json`, e.g. `{"style": "vanilla", "visualizer": false, "fps": 30, "customimage": "/home/me/pic.png", "debug": true}`. `fps` defaults to 60; the sphere is ~104k dots, so lower it if your GPU complains.

Multi-monitor works like WE's stretch: Plasma makes one instance per screen, so each loads a view the size of all screens combined and shows its own slice, and the pages sync through `linux/span.js` (one elected leader computes the animation, the others draw its numbers) so the seam doesn't drift. Each instance renders the full canvas, so it costs roughly one render per screen. Re-run `install.sh` after changing the repo: it installs a copy under `~/.local/share/spicy-wallpaper`.

## Preview without Wallpaper Engine

Serve the folder (`python -m http.server 8766`) and open it. Drop an image or click the hint to pick one; `1` SL, `2` vanilla, `3` compare, `Space` toggles pause. There's no audio or media info outside Wallpaper Engine (and the browser blocks the Spotify token), so SL speed sits at 1x.

## Third-party

The SL style's Kawarp options, fade timings, pause speed, CSS filter and the analysis speed controller (`BackgroundAnimationController.ts`) come from [Spicy Lyrics](https://github.com/Spikerko/spicy-lyrics) by Spikerko and contributors, AGPL-3.0. That's why this project is AGPL-3.0 too.

`vendor/kawarp.js` is [@kawarp/core](https://github.com/better-lyrics/kawarp) 1.2.0 by Better Lyrics, MIT (`vendor/KAWARP_LICENSE`), with its ESM exports replaced by a `window.Kawarp` global so it loads over `file://`.

`visualizer.js` is ported from [spicetify-visualizer](https://github.com/Konsl/spicetify-visualizer) by Konsl, MIT (`vendor/KONSL_VISUALIZER_LICENSE`).

## License

AGPL-3.0 (`LICENSE`), because of the Spicy Lyrics code above. `vendor/kawarp.js` and `visualizer.js` (ported from Konsl) are MIT and keep their own notices in `vendor/`.
