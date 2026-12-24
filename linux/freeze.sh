#!/usr/bin/env bash
# freeze.sh on|off : swap the Plasma wallpaper for a still of its current frame (frees the video
# memory the live page holds, e.g. for a game), and back.
case "${1:-}" in on) v=true ;; off) v=false ;; *) echo "usage: freeze.sh on|off" >&2; exit 2 ;; esac
qdbus=$(command -v qdbus-qt6 || command -v qdbus6 || command -v qdbus) || exit 1
exec "$qdbus" org.kde.plasmashell /PlasmaShell org.kde.PlasmaShell.evaluateScript "
for (const d of desktops()) {
  if (d.wallpaperPlugin != 'dev.tx24.spicywallpaper') continue
  d.currentConfigGroup = ['Wallpaper', 'dev.tx24.spicywallpaper', 'General']
  d.writeConfig('Frozen', $v)
}"
