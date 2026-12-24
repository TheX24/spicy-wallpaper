#!/usr/bin/env bash
# Installs Spicy Wallpaper for KDE Plasma 6 on Linux. Run with: bash linux/install.sh
#   bash linux/install.sh --uninstall   to remove it again
# Copies everything under ~/.local (so a login never races a mount) and runs the server as a
# systemd user service. Then pick "Spicy Wallpaper" as the wallpaper type in Desktop settings.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP="$HOME/.local/share/spicy-wallpaper"
PLUGIN_ID="dev.tx24.spicywallpaper"
PLUGIN="$HOME/.local/share/plasma/wallpapers/$PLUGIN_ID"
UNIT="$HOME/.config/systemd/user/spicy-wallpaper.service"

if [[ "${1:-}" == "--uninstall" ]]; then
  systemctl --user disable --now spicy-wallpaper.service 2>/dev/null || true
  rm -rf "$APP" "$PLUGIN" "$UNIT"
  systemctl --user daemon-reload
  echo "Removed. If Spicy Wallpaper is still selected, pick another wallpaper in Desktop settings."
  echo "Your config (~/.config/spicy-wallpaper) was left alone."
  exit 0
fi

for bin in python3 busctl systemctl; do
  command -v "$bin" >/dev/null || { echo "missing required tool: $bin" >&2; exit 1; }
done
command -v cava >/dev/null || echo "warning: cava not found, so no audio reactivity (sudo dnf install cava)" >&2
[[ -d /usr/lib64/qt6/qml/QtWebEngine || -d /usr/lib/qt6/qml/QtWebEngine || -d /usr/lib/x86_64-linux-gnu/qt6/qml/QtWebEngine ]] \
  || echo "warning: QtWebEngine QML module not found (Fedora: qt6-qtwebengine, Debian/Ubuntu: qml6-module-qtwebengine)" >&2

# App files keep the repo layout: server.py serves its parent directory.
rm -rf "$APP"
mkdir -p "$APP/linux" "$APP/vendor"
cp "$REPO"/{main.js,sync.js,spotify.js,visualizer.js,style.css,project.json} "$APP/"
cp "$REPO"/vendor/* "$APP/vendor/"
cp "$REPO"/linux/{server.py,shim.js,span.js,index.html,freeze.sh} "$APP/linux/"

rm -rf "$PLUGIN"
mkdir -p "$(dirname "$PLUGIN")"
cp -r "$REPO/linux/plasma/$PLUGIN_ID" "$PLUGIN"

mkdir -p "$(dirname "$UNIT")" "$HOME/.config/spicy-wallpaper"
cat > "$UNIT" <<EOF
[Unit]
Description=Spicy Wallpaper server (media + audio feed for the Plasma wallpaper)

[Service]
ExecStart=$(command -v python3) $APP/linux/server.py
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable spicy-wallpaper.service >/dev/null 2>&1
systemctl --user restart spicy-wallpaper.service

echo "Installed. Server: http://127.0.0.1:8767/linux/index.html (try it in a browser first)"
echo "Next: right-click the desktop > Configure Desktop and Wallpaper > Wallpaper type > Spicy Wallpaper."
echo "If it isn't listed: systemctl --user restart plasma-plasmashell"
echo "Settings (optional): ~/.config/spicy-wallpaper/config.json, e.g. {\"style\":\"vanilla\",\"fps\":30,\"customimage\":\"/path/pic.png\"}"
