import QtQuick
import QtWebEngine
import org.kde.plasma.plasmoid

// Hosts the wallpaper page served by spicy-wallpaper.service (linux/server.py).
// Plasma makes one instance per screen. To get one canvas across all of them (like Wallpaper
// Engine's "stretch"), every instance loads a view the size of ALL screens combined and shifts
// it so this screen shows its own slice; the pages sync with each other (linux/span.js).
WallpaperItem {
    id: root
    clip: true

    // Bounding box of every screen, in the same logical coordinates as Screen.virtualX/Y.
    property rect canvas: Qt.rect(Screen.virtualX, Screen.virtualY, Screen.width, Screen.height)

    function updateCanvas() {
        const screens = Qt.application.screens
        if (!screens || screens.length === 0) return
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
        for (const s of screens) {
            x0 = Math.min(x0, s.virtualX)
            y0 = Math.min(y0, s.virtualY)
            x1 = Math.max(x1, s.virtualX + s.width)
            y1 = Math.max(y1, s.virtualY + s.height)
        }
        canvas = Qt.rect(x0, y0, x1 - x0, y1 - y0)
    }
    Component.onCompleted: updateCanvas()
    Connections {
        target: Qt.application
        function onScreensChanged() { root.updateCanvas() }
    }

    // Freeze mode (linux/freeze.sh): grab the current frame, then unload the page so it stops
    // holding video memory (for games). Only a change to Frozen triggers it, so a restart while
    // frozen (say a crash mid-game) comes back live.
    property var shot: null   // the grab result; the still's image lives as long as this does
    property bool live: true
    readonly property bool frozen: root.configuration.Frozen
    onFrozenChanged: {
        if (!frozen) { live = true; return }
        scene.grabToImage(function (result) {
            if (!root.frozen) return
            root.shot = result
            root.live = false
        })
    }

    // Disk-backed profile so localStorage (the month-long Spotify cache) survives restarts.
    WebEngineProfilePrototype {
        id: prof
        storageName: "spicy-wallpaper"
    }

    // Screen-sized, so a grab of it is exactly what this screen shows.
    Item {
        id: scene
        anchors.fill: parent
        clip: true

        // Shows while the server is down or the page is loading.
        Rectangle {
            anchors.fill: parent
            color: "#45202d"
        }

        // The frozen frame; stays up after unfreezing until the page has loaded again.
        Image {
            anchors.fill: parent
            visible: root.shot !== null
            source: root.shot ? root.shot.url : ""
        }

        Loader {
            id: web
            width: root.canvas.width
            height: root.canvas.height
            x: root.canvas.x - Screen.virtualX
            y: root.canvas.y - Screen.virtualY
            active: root.live
            sourceComponent: Component {
                WebEngineView {
                    url: root.configuration.Url
                    enabled: false   // a wallpaper shouldn't eat clicks meant for the desktop
                    backgroundColor: "transparent"
                    profile: prof.instance()
                    onLoadingChanged: function (req) {
                        if (req.status === WebEngineView.LoadFailedStatus) retry.restart()
                        // a beat for the first frame before dropping the still
                        if (req.status === WebEngineView.LoadSucceededStatus) unshot.restart()
                    }
                    Timer {
                        id: retry
                        interval: 5000
                        onTriggered: reload()
                    }
                }
            }
        }
    }

    Timer {
        id: unshot
        interval: 1500
        onTriggered: if (root.live) root.shot = null
    }
}
