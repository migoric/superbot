/**
 * SuperBot 本机执行桥守护进程（macOS Accessibility）。
 *
 * 协议：stdin/stdout 按行 JSON（stdout 只输出响应 JSON，日志一律走 stderr）。
 *   请求：{"seq":1,"cmd":"snapshot","app":"计算器"?}
 *         {"seq":2,"cmd":"click","elementId":"e03"}
 *         {"seq":3,"cmd":"setText","elementId":"e05","value":"文本"}
 *         {"seq":4,"cmd":"ping"}
 *   响应：{"seq":1,"ok":true,"rev":1,"app":"Calculator","pid":1234,"items":[...],"texts":[...],"truncated":false}
 *
 * 常驻进程持有最近一次快照的元素表（id -> AXUIElement），rev 每次快照递增，
 * 点击/写入只接受最近一次快照里的 id，避免旧 id 点错新界面。
 */
import Cocoa
import ApplicationServices
import CoreGraphics

struct CachedEntry {
    let el: AXUIElement
    let role: String
    let center: CGPoint?
}

var elements: [String: CachedEntry] = [:]
var currentRev = 0
var snapshotPid: pid_t = 0

let INTERACTIVE_ROLES: Set<String> = [
    "AXButton", "AXTextField", "AXTextArea", "AXSearchField", "AXCheckBox", "AXRadioButton",
    "AXComboBox", "AXPopUpButton", "AXMenuButton", "AXLink", "AXMenuItem", "AXSlider",
    "AXIncrementor", "AXDecrementor", "AXStepper", "AXTabButton", "AXDisclosureTriangle", "AXSwitch",
]

let SKIP_SUBTREE_ROLES: Set<String> = [
    "AXMenuBar", // 顶部系统菜单栏隐藏项极多，跳过避免淹没目标窗口按钮
]

let TEXT_ROLES: Set<String> = ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox"]

func axString(_ el: AXUIElement, _ attr: String) -> String? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success else { return nil }
    if let s = v as? String { return s.isEmpty ? nil : s }
    if let n = v as? NSNumber { return n.stringValue }
    return nil
}

func axBool(_ el: AXUIElement, _ attr: String) -> Bool? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success else { return nil }
    if let b = v as? Bool { return b }
    if let n = v as? NSNumber { return n.boolValue }
    return nil
}

func axChildren(_ el: AXUIElement) -> [AXUIElement] {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &v) == .success else { return [] }
    return (v as? [AXUIElement]) ?? []
}

func axPoint(_ el: AXUIElement, _ attr: String) -> CGPoint? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success, let val = v, CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
    var p = CGPoint.zero
    guard AXValueGetValue(unsafeBitCast(val, to: AXValue.self), .cgPoint, &p) else { return nil }
    return p
}

func axSize(_ el: AXUIElement) -> CGSize? {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &v) == .success, let val = v, CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
    var s = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(val, to: AXValue.self), .cgSize, &s) else { return nil }
    return s
}

func centerOf(_ el: AXUIElement) -> CGPoint? {
    guard let p = axPoint(el, kAXPositionAttribute), let s = axSize(el), s.width > 1, s.height > 1 else { return nil }
    return CGPoint(x: p.x + s.width / 2, y: p.y + s.height / 2)
}

func send(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []) else {
        let fallback = "{\"ok\":false,\"error\":\"序列化失败\"}\n"
        FileHandle.standardOutput.write(fallback.data(using: .utf8)!)
        return
    }
    var line = data
    line.append(0x0A)
    FileHandle.standardOutput.write(line)
}

let APP_ALIASES: [String: String] = [
    "计算器": "Calculator", "备忘录": "Notes", "邮件": "Mail", "邮箱": "Mail",
    "访达": "Finder", "finder": "Finder", "文本编辑": "TextEdit", "日历": "Calendar",
    "终端": "Terminal", "系统设置": "System Settings", "设置": "System Settings",
    "浏览器": "Safari", "safari": "Safari", "预览": "Preview", "音乐": "Music",
    "提醒事项": "Reminders", "便笺": "Stickies", "便签": "Stickies",
]

func resolveAppTarget(_ query: String) -> String {
    let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
    if let mapped = APP_ALIASES[q] { return mapped }
    let lower = q.lowercased()
    for (k, v) in APP_ALIASES where k.lowercased() == lower { return v }
    return q
}

/** 激活或启动目标应用并等它成为前台、有窗口；返回其 pid */
func focusApp(_ appName: String?) -> (pid: pid_t, name: String, error: String?) {
    let qRaw = appName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if qRaw.isEmpty {
        guard let f = NSWorkspace.shared.frontmostApplication else { return (0, "未知", "当前没有前台应用") }
        return (f.processIdentifier, f.localizedName ?? "未知", nil)
    }

    let resolved = resolveAppTarget(qRaw)
    let lowerQ = qRaw.lowercased()
    let lowerResolved = resolved.lowercased()

    func matchApp(_ list: [NSRunningApplication]) -> NSRunningApplication? {
        let reg = list.filter { $0.activationPolicy == .regular }
        return reg.first {
            ($0.localizedName ?? "").caseInsensitiveCompare(qRaw) == .orderedSame ||
            ($0.localizedName ?? "").caseInsensitiveCompare(resolved) == .orderedSame ||
            ($0.bundleIdentifier ?? "").caseInsensitiveCompare(qRaw) == .orderedSame ||
            ($0.bundleIdentifier ?? "").lowercased() == "com.apple." + lowerResolved
        } ?? reg.first {
            ($0.localizedName ?? "").localizedCaseInsensitiveContains(qRaw) ||
            ($0.localizedName ?? "").localizedCaseInsensitiveContains(resolved) ||
            ($0.bundleIdentifier ?? "").lowercased().hasSuffix("." + lowerResolved)
        }
    }

    var target = matchApp(NSWorkspace.shared.runningApplications)

    func launchOrActivate(_ t: NSRunningApplication?) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/open")
        if let bid = t?.bundleIdentifier {
            p.arguments = ["-b", bid]
        } else {
            p.arguments = ["-a", resolved]
        }
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do {
            try p.run()
            p.waitUntilExit()
            if p.terminationStatus != 0, resolved != qRaw {
                let p2 = Process()
                p2.executableURL = URL(fileURLWithPath: "/usr/bin/open")
                p2.arguments = ["-a", qRaw]
                p2.standardOutput = FileHandle.nullDevice
                p2.standardError = FileHandle.nullDevice
                try? p2.run()
                p2.waitUntilExit()
            }
        } catch {
            // 继续走 activate 兜底
        }
        t?.activate(options: [.activateAllWindows])
    }

    // 先确认应用存在（不存在时 open 第一次失败就直接报错，不空等）
    let deadline = Date().addingTimeInterval(6.0)
    var lastActivateAt = Date.distantPast
    while Date() < deadline {
        let running = NSWorkspace.shared.runningApplications
        if target == nil || target?.isTerminated == true {
            target = matchApp(running)
        }
        if target == nil {
            // 还没在运行列表里出现：触发一次 open 启动
            if Date().timeIntervalSince(lastActivateAt) > 1.2 {
                launchOrActivate(nil)
                lastActivateAt = Date()
            }
        } else if let t = target {
            let front = NSWorkspace.shared.frontmostApplication
            if front?.processIdentifier == t.processIdentifier {
                // 已在最前，等窗口出来
                let appEl = AXUIElementCreateApplication(t.processIdentifier)
                if !appWindows(appEl).isEmpty {
                    return (t.processIdentifier, t.localizedName ?? qRaw, nil)
                }
            }
            if Date().timeIntervalSince(lastActivateAt) > 0.6 {
                launchOrActivate(t)
                lastActivateAt = Date()
            }
        }
        Thread.sleep(forTimeInterval: 0.15)
    }

    if let t = target ?? matchApp(NSWorkspace.shared.runningApplications) {
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == t.processIdentifier {
            return (t.processIdentifier, t.localizedName ?? qRaw, nil)
        }
        return (t.processIdentifier, t.localizedName ?? qRaw, "已启动「\(qRaw)」但未能切到最前台（可能被其他全屏应用遮挡）")
    }
    return (0, qRaw, "找不到或无法启动应用「\(qRaw)」，请检查应用名称")
}

func appWindows(_ appEl: AXUIElement) -> [AXUIElement] {
    var v: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &v) == .success else { return [] }
    return (v as? [AXUIElement]) ?? []
}

func buildSnapshot(appQuery: String?) -> [String: Any] {
    guard AXIsProcessTrusted() else {
        return ["ok": false, "error": "辅助功能权限未授予（AXIsProcessTrusted=false），请在系统设置 → 隐私与安全性 → 辅助功能里允许本应用"]
    }
    let focus = focusApp(appQuery)
    if let err = focus.error, focus.pid == 0 {
        return ["ok": false, "error": err]
    }
    let pid = focus.pid
    let appEl = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appEl, 2.0)

    // 等窗口出来（新启动的应用首窗可能晚一两百毫秒）
    var wins = appWindows(appEl)
    let wDeadline = Date().addingTimeInterval(3.0)
    while wins.isEmpty && Date() < wDeadline {
        Thread.sleep(forTimeInterval: 0.12)
        wins = appWindows(appEl)
    }

    currentRev += 1
    elements.removeAll(keepingCapacity: true)
    snapshotPid = pid

    var items: [[String: Any]] = []
    var texts: [String] = []
    var textSet = Set<String>()
    var visited = 0
    let nodeBudget = 3500
    let itemLimit = 120
    let textLimit = 30
    var truncated = false

    // 栈 DFS（保持窗口里从上到下大致顺序：反序压栈）
    var stack: [(AXUIElement, Int)] = wins.reversed().map { ($0, 0) }
    while let (el, depth) = stack.popLast() {
        visited += 1
        if visited > nodeBudget { truncated = true; break }
        if depth > 18 { continue }

        let role = axString(el, kAXRoleAttribute) ?? ""
        if SKIP_SUBTREE_ROLES.contains(role) { continue }
        if axBool(el, kAXHiddenAttribute) == true { continue }

        let sz = axSize(el)
        let hasSize = (sz?.width ?? 0) > 0 && (sz?.height ?? 0) > 0

        if INTERACTIVE_ROLES.contains(role), hasSize {
            if items.count >= itemLimit {
                truncated = true
            } else {
                let id = String(format: "e%02d", items.count + 1)
                let title = axString(el, kAXTitleAttribute) ?? axString(el, kAXDescriptionAttribute) ?? axString(el, kAXHelpAttribute)
                var item: [String: Any] = ["id": id, "role": role]
                if let t = title { item["title"] = String(t.prefix(80)) }
                if TEXT_ROLES.contains(role), let val = axString(el, kAXValueAttribute) {
                    item["value"] = String(val.prefix(60))
                }
                if let en = axBool(el, kAXEnabledAttribute) { item["enabled"] = en }
                items.append(item)
                elements[id] = CachedEntry(el: el, role: role, center: centerOf(el))
            }
        } else if role == "AXStaticText", let val = axString(el, kAXValueAttribute) {
            let clean = val.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty, clean.count <= 100, !textSet.contains(clean), texts.count < textLimit {
                textSet.insert(clean)
                texts.append(clean)
            }
        }

        // 菜单打开时子项挂在 AXMenu 下；普通容器直接递归子元素
        let kids = axChildren(el)
        if !kids.isEmpty, items.count < itemLimit + 40 {
            for k in kids.reversed() { stack.append((k, depth + 1)) }
        }
    }

    return [
        "ok": true,
        "rev": currentRev,
        "app": focus.name,
        "pid": Int(pid),
        "items": items,
        "texts": texts,
        "truncated": truncated,
    ]
}

func ensureFrontmostForCachedElement() {
    guard snapshotPid != 0 else { return }
    if NSWorkspace.shared.frontmostApplication?.processIdentifier != snapshotPid {
        NSRunningApplication(processIdentifier: snapshotPid)?.activate(options: [.activateAllWindows])
        Thread.sleep(forTimeInterval: 0.2)
    }
}

func cgClick(at p: CGPoint) {
    let src = CGEventSource(stateID: .hidSystemState)
    CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(30_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
    usleep(50_000)
    CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
}

func doClick(_ id: String) -> [String: Any] {
    guard let entry = elements[id] else {
        return ["ok": false, "error": "元素 \(id) 不在最近一次快照中（界面可能已变化），请先重新 screen_snapshot"]
    }
    ensureFrontmostForCachedElement()

    let pressResult = AXUIElementPerformAction(entry.el, kAXPressAction as CFString)
    if pressResult == .success {
        usleep(120_000)
        return ["ok": true, "rev": currentRev, "method": "ax-press"]
    }

    // AXPress 不支持时回退真实鼠标点击元素中心
    let pt = centerOf(entry.el) ?? entry.center
    guard let p = pt, p.x >= 0, p.y >= 0 else {
        return ["ok": false, "error": "元素 \(id) 无法定位点击坐标（AX 错误 \(pressResult.rawValue)）"]
    }
    cgClick(at: p)
    usleep(120_000)
    return ["ok": true, "rev": currentRev, "method": "cg-event"]
}

func postKey(_ keyCode: CGKeyCode, flags: CGEventFlags = []) {
    let src = CGEventSource(stateID: .hidSystemState)
    let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true)
    down?.flags = flags
    down?.post(tap: .cghidEventTap)
    let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false)
    up?.flags = flags
    up?.post(tap: .cghidEventTap)
}

func typeUnicode(_ text: String) {
    let src = CGEventSource(stateID: .hidSystemState)
    // 按 Character 分批，绝不拆散组合字符或 emoji
    let batchSize = 8
    var group: [Character] = []
    func flush() {
        if group.isEmpty { return }
        let s = String(group)
        var units = Array(s.utf16)
        if let ev = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true) {
            ev.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            ev.post(tap: .cghidEventTap)
        }
        if let evUp = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) {
            evUp.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
            evUp.post(tap: .cghidEventTap)
        }
        group.removeAll(keepingCapacity: true)
        usleep(12_000)
    }
    for ch in text {
        group.append(ch)
        if group.count >= batchSize { flush() }
    }
    flush()
}

func doSetText(_ id: String, value: String) -> [String: Any] {
    guard let entry = elements[id] else {
        return ["ok": false, "error": "元素 \(id) 不在最近一次快照中，请先重新 screen_snapshot"]
    }
    ensureFrontmostForCachedElement()
    AXUIElementSetAttributeValue(entry.el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    usleep(80_000)

    if AXUIElementSetAttributeValue(entry.el, kAXValueAttribute as CFString, value as CFTypeRef) == .success {
        usleep(80_000)
        return ["ok": true, "rev": currentRev, "method": "ax-value"]
    }

    // 回退：点一下聚焦 + Cmd+A 全选 + Unicode 键盘输入
    if let p = centerOf(entry.el) ?? entry.center {
        cgClick(at: p)
        usleep(100_000)
    }
    postKey(0, flags: .maskCommand) // 'a' virtual key = 0
    usleep(50_000)
    typeUnicode(value)
    usleep(100_000)
    return ["ok": true, "rev": currentRev, "method": "keyboard"]
}

// 主循环：逐行读 stdin
while let line = readLine(strippingNewline: true) {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        send(["seq": 0, "ok": false, "error": "请求不是合法 JSON"])
        continue
    }
    let seq = obj["seq"] as? Int ?? 0
    let cmd = obj["cmd"] as? String ?? ""
    var resp: [String: Any]
    switch cmd {
    case "ping":
        resp = ["ok": true, "trusted": AXIsProcessTrusted()]
    case "snapshot":
        resp = buildSnapshot(appQuery: obj["app"] as? String)
    case "click":
        resp = doClick(obj["elementId"] as? String ?? "")
    case "setText":
        resp = doSetText(obj["elementId"] as? String ?? "", value: obj["value"] as? String ?? "")
    default:
        resp = ["ok": false, "error": "未知命令 \(cmd)"]
    }
    resp["seq"] = seq
    send(resp)
}
