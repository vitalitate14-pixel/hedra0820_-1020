import Cocoa
import ApplicationServices

func attr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}
func emit(_ value: [String: Any]) {
    if let data = try? JSONSerialization.data(withJSONObject: value), let text = String(data: data, encoding: .utf8) { print(text) }
}
func browser(_ app: NSRunningApplication) -> Bool {
    let identity = ((app.bundleIdentifier ?? "") + " " + (app.localizedName ?? "") + " " + (app.executableURL?.lastPathComponent ?? "")).lowercased()
    return app.activationPolicy == .regular && ["chrome", "chromium", "safari", "firefox", "edge", "brave", "vivaldi", "opera", "arc", "browser", "浏览器"].contains(where: identity.contains)
}
func rect(_ window: AXUIElement) -> CGRect? {
    guard let p = attr(window, kAXPositionAttribute), let s = attr(window, kAXSizeAttribute), CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero; var size = CGSize.zero
    AXValueGetValue(p as! AXValue, .cgPoint, &point)
    AXValueGetValue(s as! AXValue, .cgSize, &size)
    return CGRect(origin: point, size: size)
}
func appIcon(_ app: NSRunningApplication) -> String {
    var icon = ""
    if let image = app.icon {
        let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 48, pixelsHigh: 48, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
        NSGraphicsContext.saveGraphicsState(); NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
        image.draw(in: NSRect(x: 0, y: 0, width: 48, height: 48)); NSGraphicsContext.restoreGraphicsState()
        if let png = bitmap.representation(using: .png, properties: [:]) { icon = "data:image/png;base64," + png.base64EncodedString() }
    }
    return icon
}
let args = CommandLine.arguments
let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
// 后台启动必须在 LaunchServices 层禁止激活；启动后再恢复焦点仍会打断用户。
if args.count > 1 && args[1] == "launch-background" {
    guard args.count == 4, let data = args[3].data(using: .utf8),
          let launchArgs = try? JSONSerialization.jsonObject(with: data) as? [String] else {
        emit(["error": "后台启动参数无效"]); exit(1)
    }
    var bundleURL = URL(fileURLWithPath: args[2]).resolvingSymlinksInPath()
    while bundleURL.pathExtension != "app" && bundleURL.path != "/" {
        bundleURL.deleteLastPathComponent()
    }
    guard bundleURL.pathExtension == "app", Bundle(url: bundleURL) != nil else {
        emit(["error": "后台登录需要选择 Chrome 应用包内的可执行文件"]); exit(1)
    }
    let config = NSWorkspace.OpenConfiguration()
    config.activates = false
    config.hides = true
    config.createsNewApplicationInstance = true
    config.promptsUserIfNeeded = false
    config.arguments = launchArgs
    var finished = false
    NSWorkspace.shared.openApplication(at: bundleURL, configuration: config) { app, error in
        if let app = app {
            emit(["pid": Int(app.processIdentifier)])
        } else {
            emit(["error": error?.localizedDescription ?? "Chrome 后台启动失败"])
        }
        finished = true
    }
    let deadline = Date(timeIntervalSinceNow: 25)
    while !finished && Date() < deadline {
        RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.05))
    }
    if !finished { emit(["error": "Chrome 后台启动超时"]); exit(1) }
    exit(0)
}
// 只读诊断：用于验证后台启动前后前台应用是否变化。
if args.count > 1 && args[1] == "capture-startup-focus" {
    emit(["pid": Int(front ?? -1), "capturedAt": Date().timeIntervalSince1970])
    exit(0)
}
// 请求特定账号浏览器正常退出，交由 Chrome 保存配置；不发送强制终止信号。
if args.count > 2 && args[1] == "quit-app" {
    guard let pid = Int32(args[2]), let app = NSRunningApplication(processIdentifier: pid), browser(app) else {
        emit(["error": "这个浏览器已关闭，请刷新列表。"]); exit(0)
    }
    emit(app.terminate() ? ["ok": true] : ["error": "浏览器未接受正常退出请求。"])
    exit(0)
}
// Dedicated Hedra browsers have their own process. Activating that application
// does not need Accessibility permission or a fragile CG-to-AX window match.
if args.count > 2 && args[1] == "activate-app" {
    guard let pid = Int32(args[2]), let app = NSRunningApplication(processIdentifier: pid), browser(app) else {
        emit(["error": "这个浏览器已关闭，请刷新列表。"]); exit(0)
    }
    app.unhide()
    if AXIsProcessTrusted() {
        let el = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(el, 0.4)
        if let wins = attr(el, kAXWindowsAttribute) as? [AXUIElement] {
            for w in wins {
                if (attr(w, kAXMinimizedAttribute) as? Bool) == true {
                    AXUIElementSetAttributeValue(w, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                }
            }
        }
    }
    let activated = app.activate(options: [.activateIgnoringOtherApps, .activateAllWindows])
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
    emit(activated ? ["ok": true] : ["error": "浏览器未能激活，请稍后重试。"])
    exit(0)
}
if args.count > 1 && args[1] == "permission" {
    let trusted = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
    emit(["trusted": trusted]); exit(0)
}
if !AXIsProcessTrusted() {
    // Window IDs, bounds and application icons are available without recording the screen.
    // Read-only enumeration lets the Dock display icons before control permission is granted.
    var visible = [[String: Any]]()
    var foundFrontWindow = false
    if args.count < 2 || args[1] == "list" {
        let apps = Dictionary(uniqueKeysWithValues: NSWorkspace.shared.runningApplications.filter(browser).map { (Int($0.processIdentifier), $0) })
        let info = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        for window in info {
            guard let pid = window[kCGWindowOwnerPID as String] as? Int, let app = apps[pid], (window[kCGWindowLayer as String] as? Int) == 0, let id = window[kCGWindowNumber as String] as? Int, let dictionary = window[kCGWindowBounds as String] as? NSDictionary, let bounds = CGRect(dictionaryRepresentation: dictionary), bounds.width > 150, bounds.height > 120 else { continue }
            let active = !foundFrontWindow && pid == Int(front ?? -1) && (window[kCGWindowIsOnscreen as String] as? Bool == true)
            if active { foundFrontWindow = true }
            visible.append(["id": "\(pid):\(id)", "pid": pid, "windowId": id, "name": app.localizedName ?? "浏览器", "title": window[kCGWindowName as String] as? String ?? "", "icon": appIcon(app), "active": active])
        }
    }
    emit(["trusted": false, "frontPid": Int(front ?? -1), "windows": visible]); exit(0)
}
let cgWindows = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
var rows = [[String: Any]]()
var target: (NSRunningApplication, AXUIElement)?
var closing = [(String, AXUIElement)]()
for app in NSWorkspace.shared.runningApplications.filter(browser) {
    let element = AXUIElementCreateApplication(app.processIdentifier)
    AXUIElementSetMessagingTimeout(element, 0.75)
    let windows = attr(element, kAXWindowsAttribute) as? [AXUIElement] ?? []
    let focused = attr(element, kAXFocusedWindowAttribute)
    var used = Set<Int>()
    var addedForApp = 0
    let icon = appIcon(app)
    for window in windows {
        let subrole = attr(window, kAXSubroleAttribute) as? String
        let isMinimized = (attr(window, kAXMinimizedAttribute) as? Bool) == true
        guard subrole == kAXStandardWindowSubrole else { continue }
        let title = attr(window, kAXTitleAttribute) as? String ?? ""
        if let bounds = rect(window) {
            let candidates = cgWindows.filter { info in
                guard (info[kCGWindowOwnerPID as String] as? Int) == Int(app.processIdentifier), (info[kCGWindowLayer as String] as? Int) == 0, let id = info[kCGWindowNumber as String] as? Int, !used.contains(id), let dictionary = info[kCGWindowBounds as String] as? NSDictionary, let r = CGRect(dictionaryRepresentation: dictionary) else { return false }
                return abs(r.minX - bounds.minX) < 6 && abs(r.minY - bounds.minY) < 6 && abs(r.width - bounds.width) < 6 && abs(r.height - bounds.height) < 6
            }
            let match = candidates.first(where: { ($0[kCGWindowName as String] as? String) == title }) ?? candidates.first
            if let info = match, let id = info[kCGWindowNumber as String] as? Int {
                used.insert(id)
                let key = "\(app.processIdentifier):\(id)"
                rows.append(["id": key, "pid": Int(app.processIdentifier), "windowId": id, "name": app.localizedName ?? "浏览器", "title": title, "icon": icon, "active": front == app.processIdentifier && focused.map { CFEqual($0, window) } == true])
                addedForApp += 1
                if args.count > 2 && args[1] == "close" && args.dropFirst(2).contains(key) { closing.append((key, window)) }
                if args.count > 2 && args[1] == "activate" && args[2] == key { target = (app, window) }
                continue
            }
        }
        // 最小化到程序坞或跨桌面空间的浏览器窗口，保留在 Mini 悬浮窗列表中避免图标莫名消失
        if isMinimized && (args.count < 2 || args[1] == "list") {
            let key = "\(app.processIdentifier):0"
            rows.append(["id": key, "pid": Int(app.processIdentifier), "windowId": 0, "name": app.localizedName ?? "浏览器", "title": title, "icon": icon, "active": false])
            addedForApp += 1
        }
    }
    // 兜底保护：若 Chrome 页面正卡在加载/弹窗导致 AX 主线程超时（0.75s 未响应），直接回退读取 WindowServer 的 CGWindow 列表，绝不让还开着的浏览器从 Mini 窗消失
    if addedForApp == 0 && (args.count < 2 || args[1] == "list") {
        let pidInt = Int(app.processIdentifier)
        let appCgWindows = cgWindows.compactMap { info -> (Int, CGRect, String, Bool)? in
            guard (info[kCGWindowOwnerPID as String] as? Int) == pidInt,
                  (info[kCGWindowLayer as String] as? Int) == 0,
                  let id = info[kCGWindowNumber as String] as? Int,
                  !used.contains(id),
                  let dictionary = info[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dictionary),
                  bounds.width > 150, bounds.height > 120 else { return nil }
            let cgTitle = info[kCGWindowName as String] as? String ?? ""
            let onScreen = (info[kCGWindowIsOnscreen as String] as? Bool) == true
            return (id, bounds, cgTitle, onScreen)
        }
        let hasMainBrowserWin = appCgWindows.contains { $0.1.width >= 520 && $0.1.height >= 360 }
        var foundFrontForApp = false
        for (id, bounds, cgTitle, onScreen) in appCgWindows {
            // 若该进程已有正常尺寸的浏览器主窗口，跳过无标题的 448×392 同步子框或 320×154 权限气泡
            if hasMainBrowserWin && (bounds.width < 520 || bounds.height < 360) && (cgTitle.isEmpty || cgTitle.contains("想要")) {
                continue
            }
            used.insert(id)
            let active = !foundFrontForApp && front == app.processIdentifier && onScreen
            if active { foundFrontForApp = true }
            rows.append(["id": "\(app.processIdentifier):\(id)", "pid": pidInt, "windowId": id, "name": app.localizedName ?? "浏览器", "title": cgTitle, "icon": icon, "active": active])
        }
    }
}
if args.count > 1 && args[1] == "close" {
    var requested = [String](); var errors = [String]()
    for (key, window) in closing {
        if let button = attr(window, kAXCloseButtonAttribute), CFGetTypeID(button) == AXUIElementGetTypeID(), AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString) == .success { requested.append(key) }
        else { errors.append(key) }
    }
    errors += args.dropFirst(2).filter { key in !closing.contains(where: { $0.0 == key }) }
    emit(["requested": requested, "failed": errors])
} else if args.count > 1 && args[1] == "activate" {
    guard let (app, window) = target else { emit(["error": "窗口已关闭或无法识别，请刷新列表。"]); exit(0) }
    AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    app.activate(options: [.activateIgnoringOtherApps])
    let result = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    AXUIElementSetAttributeValue(AXUIElementCreateApplication(app.processIdentifier), kAXFocusedWindowAttribute as CFString, window)
    emit(result == .success ? ["ok": true] : ["error": "无法切换窗口，请检查辅助功能权限。"])
} else { emit(["trusted": true, "frontPid": Int(front ?? -1), "windows": rows]) }
