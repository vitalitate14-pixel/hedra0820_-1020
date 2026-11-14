// 焦点保安：防止后台运行的账号浏览器抢占前台 / 遮挡屏幕。
//
// 由主进程常驻启动，通过 stdin 接收指令（每行一条）：
//   protect <pid>      隐藏式保护（批量登录等纯自动化流程）：露出窗口就隐藏，抢焦点就隐藏并还焦点
//   soft <pid>         轻保护（Muse 工作台 / Flow 池）：绝不隐藏（隐藏后网页会被系统暂停，消息发不出去），
//                      只在它抢到焦点时把焦点还给用户之前的程序；若当前处于隐藏状态则先恢复显示
//   unprotect <pid>    解除保护（用户主动切出来 / 需要人工处理）
//   unhide-all-chrome  恢复所有被隐藏的 Chrome（保安重启后修复旧状态）
//   pause <seconds>    暂停保护 N 秒（0 = 立即恢复）
//   enable | disable   总开关
//   quit
// 通过 stdout 输出 JSON 事件（每行一条），供主进程记录拦截次数。
//
// 用户主动操作识别：最近 1 秒内有鼠标点击（含点 Dock 图标、直接点窗口），或刚按过 Command（Cmd+Tab）→ 放行，
// 并解除对该浏览器的保护。
import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

setvbuf(stdout, nil, _IOLBF, 0)

func emit(_ obj: [String: Any]) {
    var o = obj
    o["t"] = Int64(Date().timeIntervalSince1970 * 1000)
    if let d = try? JSONSerialization.data(withJSONObject: o), let s = String(data: d, encoding: .utf8) {
        print(s)
    }
}

enum Mode { case hide, soft }
var protected: [Int32: Mode] = [:]
/// 登记保护的时间：轮询里的“已在前台就还焦点”只针对刚登记的 8 秒内（启动瞬间抢焦点），避免把正在看该窗口的用户赶走
var registeredAt: [Int32: Date] = [:]
func justRegistered(_ pid: Int32) -> Bool { Date().timeIntervalSince(registeredAt[pid] ?? .distantPast) < 8 }
var enabled = true
var pausedUntil = Date.distantPast
/// 最近激活过的程序（新的在前），用于把焦点还给用户之前正在用的程序
var recentApps: [NSRunningApplication] = NSWorkspace.shared.frontmostApplication.map { [$0] } ?? []
var lastOther: NSRunningApplication? {
    recentApps.first { !$0.isTerminated && protected[$0.processIdentifier] == nil }
}
var lastMouseDownAt = Date.distantPast
var lastCommandDownAt = Date.distantPast

func rememberActivated(_ app: NSRunningApplication) {
    recentApps.removeAll { $0.processIdentifier == app.processIdentifier || $0.isTerminated }
    recentApps.insert(app, at: 0)
    if recentApps.count > 8 { recentApps.removeLast(recentApps.count - 8) }
}

func isActiveNow() -> Bool { enabled && Date() >= pausedUntil }

func restorePrevious() -> Bool {
    guard let prev = lastOther else { return false }
    if #available(macOS 14.0, *) {
        return prev.activate()
    }
    return prev.activate(options: [.activateIgnoringOtherApps])
}

func secondsSinceMouseDown() -> Double {
    let viaMonitor = Date().timeIntervalSince(lastMouseDownAt)
    let viaSource = min(
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: .leftMouseDown),
        CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: .leftMouseDown)
    )
    return min(viaMonitor, viaSource)
}

func userIntentReason() -> String? {
    if secondsSinceMouseDown() < 1.0 { return "mouse" }
    if Date().timeIntervalSince(lastCommandDownAt) < 0.8 { return "cmd" }
    return nil
}

func isChrome(_ app: NSRunningApplication) -> Bool {
    let id = app.bundleIdentifier ?? ""
    return id.hasPrefix("com.google.Chrome") || id == "org.chromium.Chromium"
}

func handle(_ line: String) {
    let parts = line.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: " ").map(String.init)
    guard let cmd = parts.first else { return }
    let num = parts.count > 1 ? Int32(parts[1]) : nil
    switch cmd {
    case "protect":
        if let p = num, p > 0 {
            protected[p] = .hide
            registeredAt[p] = Date()
            emit(["ev": "protect", "pid": Int(p), "mode": "hide", "count": protected.count])
        }
    case "soft":
        if let p = num, p > 0 {
            protected[p] = .soft
            registeredAt[p] = Date()
            if let app = NSRunningApplication(processIdentifier: p), app.isHidden {
                _ = app.unhide()
            }
            emit(["ev": "protect", "pid": Int(p), "mode": "soft", "count": protected.count])
        }
    case "unprotect":
        if let p = num {
            protected.removeValue(forKey: p)
            emit(["ev": "unprotect", "pid": Int(p), "count": protected.count])
        }
    case "unhide-all-chrome":
        var n = 0
        for app in NSWorkspace.shared.runningApplications where isChrome(app) && app.isHidden {
            if protected[app.processIdentifier] == .hide { continue }
            if app.unhide() { n += 1 }
        }
        emit(["ev": "unhide_all", "count": n])
    case "pause":
        let sec = Double(parts.count > 1 ? parts[1] : "0") ?? 0
        pausedUntil = sec > 0 ? Date(timeIntervalSinceNow: sec) : Date.distantPast
        emit(["ev": "pause", "seconds": sec])
    case "enable":
        enabled = true
        emit(["ev": "enable"])
    case "disable":
        enabled = false
        emit(["ev": "disable"])
    case "quit":
        exit(0)
    default:
        break
    }
}

// 读取 stdin 指令；主进程退出（stdin 关闭）时保安随之退出
FileHandle.standardInput.readabilityHandler = { h in
    let data = h.availableData
    if data.isEmpty {
        DispatchQueue.main.async { exit(0) }
        return
    }
    guard let text = String(data: data, encoding: .utf8) else { return }
    DispatchQueue.main.async {
        for line in text.split(separator: "\n") { handle(String(line)) }
    }
}

// 全局监听用户的鼠标点击 / Command 键（需要辅助功能权限；没有权限时退回 CGEventSource 查询）
_ = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .otherMouseDown]) { _ in
    lastMouseDownAt = Date()
}
_ = NSEvent.addGlobalMonitorForEvents(matching: [.flagsChanged]) { e in
    if e.modifierFlags.contains(.command) { lastCommandDownAt = Date() }
}
Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { _ in
    if CGEventSource.flagsState(.combinedSessionState).contains(.maskCommand) {
        lastCommandDownAt = Date()
    }
}

// 规则 1：受保护的 Chrome 被激活
NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main
) { n in
    guard let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
    let pid = app.processIdentifier
    guard let mode = protected[pid] else {
        rememberActivated(app)
        return
    }
    guard isActiveNow() else { return }
    if let reason = userIntentReason() {
        protected.removeValue(forKey: pid)
        emit(["ev": "allow", "pid": Int(pid), "reason": reason])
        rememberActivated(app)
        return
    }
    let t0 = Date()
    if mode == .hide { app.hide() }
    let restored = restorePrevious()
    emit([
        "ev": "intercept",
        "pid": Int(pid),
        "mode": mode == .hide ? "hide" : "soft",
        "restoreTo": lastOther?.localizedName ?? "",
        "restored": restored,
        "handleMs": Int(Date().timeIntervalSince(t0) * 1000),
    ])
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
        guard let m = protected[pid], isActiveNow() else { return }
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid && userIntentReason() == nil {
            if m == .hide { app.hide() }
            _ = restorePrevious()
            emit(["ev": "intercept_retry", "pid": Int(pid)])
        }
    }
}

NSWorkspace.shared.notificationCenter.addObserver(
    forName: NSWorkspace.didTerminateApplicationNotification, object: nil, queue: .main
) { n in
    guard let app = n.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
    if protected.removeValue(forKey: app.processIdentifier) != nil {
        emit(["ev": "exit", "pid": Int(app.processIdentifier), "count": protected.count])
    }
}

// 规则 2（仅隐藏式保护）：窗口露出来了 → 隐藏；在登记前就抢到前台的 → 隐藏并还焦点
Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { _ in
    guard isActiveNow(), !protected.isEmpty else { return }
    for (pid, mode) in protected {
        guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
            protected.removeValue(forKey: pid)
            continue
        }
        if mode == .soft {
            // 轻保护：登记前就抢到前台、且不是用户操作 → 只还焦点
            if app.isActive && justRegistered(pid) && userIntentReason() == nil {
                let restored = restorePrevious()
                emit(["ev": "intercept", "pid": Int(pid), "mode": "soft", "restoreTo": lastOther?.localizedName ?? "",
                      "restored": restored, "handleMs": 0, "via": "poll"])
            }
            continue
        }
        if app.isHidden { continue }
        if app.isActive {
            if userIntentReason() != nil || !justRegistered(pid) {
                protected.removeValue(forKey: pid)
                emit(["ev": "allow", "pid": Int(pid), "reason": "poll_user"])
                continue
            }
            app.hide()
            let restored = restorePrevious()
            emit(["ev": "intercept", "pid": Int(pid), "mode": "hide", "restoreTo": lastOther?.localizedName ?? "",
                  "restored": restored, "handleMs": 0, "via": "poll"])
        } else {
            app.hide()
            emit(["ev": "rehide", "pid": Int(pid)])
        }
    }
}

emit(["ev": "ready", "axTrusted": AXIsProcessTrusted()])
RunLoop.main.run()
