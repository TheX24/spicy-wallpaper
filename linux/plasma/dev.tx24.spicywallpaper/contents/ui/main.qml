import QtQuick
import QtWebEngine
import org.kde.plasma.plasmoid
import org.kde.taskmanager as TaskManager
import org.kde.kwindowsystem

// Hosts the wallpaper page served by spicy-wallpaper.service (linux/server.py).
// Each screen hosts a screen-sized page. Tell it which part of the shared desktop to draw.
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
    onOwnScreenChanged: updateCanvas()
    Connections {
        target: Qt.application
        function onScreensChanged() { root.updateCanvas() }
    }

    // A fullscreen or maximized window on this screen hides the wallpaper, so the page can stop
    // drawing. It keeps its last frame, so there's nothing to reload when the window goes away.
    property bool covered: false
    // Read here, on an item: inside the model, Screen doesn't follow the wallpaper to its screen.
    readonly property rect ownScreen: Qt.rect(Screen.virtualX, Screen.virtualY, Screen.width, Screen.height)
    function updateCovered() {
        const role = TaskManager.AbstractTasksModel
        let found = false
        for (let i = 0; i < windows.count && !found; i++) {
            const at = windows.index(i, 0)
            found = windows.data(at, role.IsFullScreen) === true || windows.data(at, role.IsMaximized) === true
        }
        // "Show desktop" hides windows without minimizing them.
        covered = found && !KWindowSystem.showingDesktop
    }
    onCoveredChanged: web.tellCovered()

    Connections {
        target: KWindowSystem
        function onShowingDesktopChanged() { root.updateCovered() }
    }
    TaskManager.VirtualDesktopInfo { id: desktopInfo }
    TaskManager.ActivityInfo { id: activityInfo }
    TaskManager.TasksModel {
        id: windows
        groupMode: TaskManager.TasksModel.GroupDisabled
        filterByScreen: true
        screenGeometry: root.ownScreen
        filterByVirtualDesktop: true
        virtualDesktop: desktopInfo.currentDesktop
        filterByActivity: true
        activity: activityInfo.currentActivity
        filterMinimized: true
        filterHidden: true
        onScreenGeometryChanged: settle.restart()
        onCountChanged: settle.restart()
        onDataChanged: settle.restart()
        onModelReset: settle.restart()
    }
    // Window changes come in bursts, and a window's opening animation still shows the wallpaper.
    Timer {
        id: settle
        interval: 400
        running: true
        onTriggered: root.updateCovered()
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
            anchors.fill: parent
            readonly property rect slice: Qt.rect(root.ownScreen.x - root.canvas.x,
                                                  root.ownScreen.y - root.canvas.y,
                                                  root.canvas.width, root.canvas.height)
            readonly property WebEngineView page: item as WebEngineView
            onSliceChanged: tellSlice()
            function tellSlice() {
                if (!page) return
                const args = [slice.x, slice.y, slice.width, slice.height]
                page.runJavaScript("window.setDesktopSlice?.(" + args.join(",") + ")")
            }
            active: root.live
            function tellCovered() {
                if (page) page.runJavaScript("setCovered(" + root.covered + ")")
            }
            sourceComponent: Component {
                WebEngineView {
                    url: root.configuration.Url
                    enabled: false   // a wallpaper shouldn't eat clicks meant for the desktop
                    backgroundColor: "transparent"
                    profile: prof.instance()
                    onLoadingChanged: function (req) {
                        if (req.status === WebEngineView.LoadFailedStatus) retry.restart()
                        // a beat for the first frame before dropping the still
                        if (req.status === WebEngineView.LoadSucceededStatus) {
                            unshot.restart()
                            web.tellSlice()
                            web.tellCovered()
                        }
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
