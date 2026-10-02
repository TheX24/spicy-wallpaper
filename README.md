# SL Wallpaper

A Wallpaper Engine web wallpaper that renders Spicy Lyrics' Kawarp background from whatever is playing, using Wallpaper Engine's media integration (Windows media controls) for the cover and its audio listener for speed.

## Styles

- **Spicy Lyrics** (default): SL's Kawarp options (`KawarpOptionsStatic` in SL's `dynamicBackground.ts`), its `saturate(2.5) brightness(0.65)` filter, 500ms first-cover fade then 1000ms, and 0.1x speed while paused.
- **Vanilla Kawarp**: stock `new Kawarp(canvas)`.
- **Compare**: both side by side.

SL drives animation speed from Spotify audio analysis, which Wallpaper Engine doesn't have. The SL style approximates it from the live spectrum: slow overall level for section loudness, bass onsets for beats, median onset gap for tempo, with SL's `1.5 * exp(-5 * progress)` beat pulse and `[0.1, 3]` clamp.

## Install

Wallpaper Engine → **Create Wallpaper** → pick `index.html`. Media integration must be enabled in Wallpaper Engine's settings; without it you get a fallback gradient.

## Preview without Wallpaper Engine

Serve the folder (`python -m http.server 8766`) and open it. Drop an image or click the hint to pick one; `1` SL, `2` vanilla, `3` compare, `Space` toggles pause. There's no audio outside Wallpaper Engine, so SL speed sits at 1x.

## Third-party

`vendor/kawarp.js` is [@kawarp/core](https://github.com/better-lyrics/kawarp) 1.2.0 by Better Lyrics, MIT (`vendor/KAWARP_LICENSE`), with its ESM exports replaced by a `window.Kawarp` global so it loads over `file://`.
