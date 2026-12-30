import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

typealias AXUIElementGetWindowFunc = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

struct AXElementKey: Hashable {
    let element: AXUIElement

    func hash(into hasher: inout Hasher) {
        hasher.combine(CFHash(element))
    }

    static func == (lhs: AXElementKey, rhs: AXElementKey) -> Bool {
        CFEqual(lhs.element, rhs.element)
    }
}

private struct CGWindowEntry {
    let windowId: CGWindowID
    let title: String?
    let frame: CGRect?
    let isOnScreen: Bool

    var area: CGFloat {
        guard let frame = frame else { return 0 }
        return max(0, frame.width) * max(0, frame.height)
    }
}

private let minUsableWindowDimension: CGFloat = 80
private let skippedFallbackRoles: Set<String> = ["AXMenuBar", "AXMenuBarItem", "AXMenu"]

enum AXBridge {
    private static let axGetWindowFn: AXUIElementGetWindowFunc? = {
        guard let sym = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow") else {
            return nil
        }
        return unsafeBitCast(sym, to: AXUIElementGetWindowFunc.self)
    }()

    static func isAccessibilityGranted(prompt: Bool = false) -> Bool {
        let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
        let options = [key: prompt] as CFDictionary
        return AXIsProcessTrustedWithOptions(options)
    }

    static func listApps() -> [[String: AnyCodable]] {
        let windowCounts = countWindowsByPid()
        return NSWorkspace.shared.runningApplications.compactMap { app in
            guard let name = app.localizedName, !name.isEmpty else { return nil }
            let pid = app.processIdentifier
            return [
                "name": AnyCodable(name),
                "bundleId": AnyCodable(app.bundleIdentifier),
                "pid": AnyCodable(pid),
                "hidden": AnyCodable(app.isHidden),
                "windowCount": AnyCodable(windowCounts[pid] ?? 0),
            ]
        }
    }

    static func launchApp(bundleId: String) throws -> [String: AnyCodable] {
        let trimmed = bundleId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw CUError(.invalidArg, "bundleId is required.")
        }
        let lowercased = trimmed.lowercased()
        // Hard security blocklist check before any workspace lookup or launch.
        try ForbiddenTargets.check(bundleId: trimmed)

        if let running = findRunningApp(matchingBundleId: lowercased) {
            try ForbiddenTargets.check(bundleId: running.bundleIdentifier)
            // Strictly NEVER activate an already running application.
            return [
                "pid": AnyCodable(running.processIdentifier),
                "bundleId": AnyCodable(running.bundleIdentifier ?? trimmed),
                "name": AnyCodable(running.localizedName ?? trimmed),
                "alreadyRunning": AnyCodable(true),
            ]
        }

        let appURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: trimmed)
            ?? findApplicationURL(matchingBundleId: lowercased)
        guard let appURL = appURL else {
            throw CUError(.appNotFound, "Application '\(trimmed)' could not be found.")
        }

        let config = NSWorkspace.OpenConfiguration()
        // Iron rule: never steal user focus or foreground the launched app.
        config.activates = false
        config.addsToRecentItems = false

        let semaphore = DispatchSemaphore(value: 0)
        var launchedApp: NSRunningApplication?
        var launchError: Error?

        NSWorkspace.shared.openApplication(at: appURL, configuration: config) { app, error in
            launchedApp = app
            launchError = error
            semaphore.signal()
        }

        let waitResult = semaphore.wait(timeout: .now() + 10.0)
        if waitResult == .timedOut {
            throw CUError(.internal, "Timed out waiting for application '\(trimmed)' to launch.")
        }
        if let err = launchError {
            throw CUError(.internal, "Failed to launch '\(trimmed)': \(err.localizedDescription)")
        }
        guard let app = launchedApp else {
            throw CUError(.appNotFound, "Application '\(trimmed)' did not return a running instance.")
        }

        return [
            "pid": AnyCodable(app.processIdentifier),
            "bundleId": AnyCodable(app.bundleIdentifier ?? trimmed),
            "name": AnyCodable(app.localizedName ?? trimmed),
            "alreadyRunning": AnyCodable(false),
        ]
    }

    static func resolveTargetApp(bundleId: String?, pid: pid_t?) throws -> NSRunningApplication {
        let normalizedBundleId = bundleId?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        let hasBundleId = normalizedBundleId.map { !$0.isEmpty } ?? false

        if let expectedBundle = normalizedBundleId, !expectedBundle.isEmpty {
            try ForbiddenTargets.check(bundleId: expectedBundle)
        }
        if let pid = pid {
            try ForbiddenTargets.check(pid: pid)
            if let app = NSRunningApplication(processIdentifier: pid) {
                try ForbiddenTargets.check(bundleId: app.bundleIdentifier)
                if hasBundleId, let expectedBundle = normalizedBundleId {
                    let actualBundle = app.bundleIdentifier?.lowercased() ?? ""
                    if actualBundle != expectedBundle {
                        throw CUError(
                            .invalidArg,
                            "pid \(pid) belongs to '\(actualBundle)', which does not match bundleId '\(expectedBundle)'."
                        )
                    }
                }
                return app
            }
            throw CUError(.appNotFound, "No running application found with pid \(pid).")
        }
        if let expectedBundle = normalizedBundleId, !expectedBundle.isEmpty {
            if let app = findRunningApp(matchingBundleId: expectedBundle) {
                try ForbiddenTargets.check(bundleId: app.bundleIdentifier)
                return app
            }
            throw CUError(.appNotFound, "No running application found with bundleId '\(expectedBundle)'.")
        }
        throw CUError(.invalidArg, "Either bundleId or pid must be provided.")
    }

    static func isAppKeyboardFocused(pid: pid_t) -> Bool {
        NSWorkspace.shared.frontmostApplication?.processIdentifier == pid
    }

    static func unminimizeIfNeeded(_ window: AXUIElement) {
        if let isMin: Bool = copyBoolAttribute(window, kAXMinimizedAttribute as CFString), isMin {
            AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        }
    }

    static func primaryWindow(
        for pid: pid_t,
        unminimizeIfNeeded shouldUnminimize: Bool = false
    ) -> (element: AXUIElement?, windowId: CGWindowID?, title: String?, frame: CGRect?) {
        let appElement = AXUIElementCreateApplication(pid)
        let cgEntries = cgWindows(for: pid)
        let cgById = Dictionary(uniqueKeysWithValues: cgEntries.map { ($0.windowId, $0) })

        var rawCandidates: [AXUIElement] = []
        var seen = Set<AXElementKey>()
        let appendUnique: (AXUIElement) -> Void = { elem in
            if seen.insert(AXElementKey(element: elem)).inserted {
                rawCandidates.append(elem)
            }
        }

        if let focused = copyElementAttribute(appElement, kAXFocusedWindowAttribute as CFString) {
            appendUnique(focused)
        }
        if let main = copyElementAttribute(appElement, kAXMainWindowAttribute as CFString) {
            appendUnique(main)
        }
        if let windows = copyElementArrayAttribute(appElement, kAXWindowsAttribute as CFString) {
            for win in windows {
                appendUnique(win)
            }
        }

        struct AXWindowCandidate {
            let element: AXUIElement
            let windowId: CGWindowID?
            let title: String?
            let frame: CGRect
            let isStandard: Bool
            let isOnScreen: Bool
            let area: CGFloat
        }

        var usableCandidates: [AXWindowCandidate] = []
        for elem in rawCandidates {
            let role = copyStringAttribute(elem, kAXRoleAttribute as CFString)
            guard role == kAXWindowRole as String else { continue }
            guard let frame = copyFrame(elem),
                  isUsableWindowFrame(frame) else {
                continue
            }
            let subrole = copyStringAttribute(elem, kAXSubroleAttribute as CFString)
            let title = copyStringAttribute(elem, kAXTitleAttribute as CFString)
            let directWid = getWindowId(for: elem)
            let matchedCG: CGWindowEntry? = {
                if let directWid = directWid, let entry = cgById[directWid] {
                    return entry
                }
                return matchCGWindow(forFrame: frame, title: title, in: cgEntries)
            }()
            let resolvedWid = directWid ?? matchedCG?.windowId
            // If we have a layer-0 CG match map and directWid wasn't in it, verify we didn't grab a menu bar strip.
            let isOnScreen = matchedCG?.isOnScreen ?? false
            let isStandard = subrole == (kAXStandardWindowSubrole as String)
            usableCandidates.append(
                AXWindowCandidate(
                    element: elem,
                    windowId: resolvedWid,
                    title: title ?? matchedCG?.title,
                    frame: frame,
                    isStandard: isStandard,
                    isOnScreen: isOnScreen,
                    area: frame.width * frame.height
                )
            )
        }

        if let best = usableCandidates.max(by: { lhs, rhs in
            if lhs.isOnScreen != rhs.isOnScreen { return !lhs.isOnScreen && rhs.isOnScreen }
            if lhs.isStandard != rhs.isStandard { return !lhs.isStandard && rhs.isStandard }
            return lhs.area < rhs.area
        }) {
            if shouldUnminimize {
                unminimizeIfNeeded(best.element)
            }
            return (best.element, best.windowId, best.title, best.frame)
        }

        // Fallback to best usable layer-0 CGWindow when AX cannot see a valid window.
        if let bestCG = bestCGWindow(in: cgEntries) {
            return (nil, bestCG.windowId, bestCG.title, bestCG.frame)
        }
        return (nil, nil, nil, nil)
    }

    static func getWindowId(for element: AXUIElement) -> CGWindowID? {
        guard let fn = axGetWindowFn else { return nil }
        var wid: CGWindowID = 0
        let err = fn(element, &wid)
        return (err == .success && wid != 0) ? wid : nil
    }

    static func walkElements(
        appPid: pid_t,
        window: AXUIElement?,
        store: ElementStore,
        maxDepth: Int = 12,
        maxNodes: Int = 250
    ) -> [[String: AnyCodable]] {
        let appElement = AXUIElementCreateApplication(appPid)
        store.resetElements(for: appPid)

        var output: [[String: AnyCodable]] = []
        var queue: [(element: AXUIElement, depth: Int, parentRoles: [String])] = []
        var visited = Set<AXElementKey>()
        let enqueue: (AXUIElement, Int, [String]) -> Void = { elem, depth, parents in
            let key = AXElementKey(element: elem)
            if visited.insert(key).inserted {
                queue.append((elem, depth, parents))
            }
        }

        if let window = window {
            enqueue(window, 0, [])
        } else {
            // Prefer window subtrees over AXApplication so menu bars cannot exhaust maxNodes.
            let appWindows = copyElementArrayAttribute(appElement, kAXWindowsAttribute as CFString) ?? []
            let usableWindows = appWindows.filter { elem in
                guard copyStringAttribute(elem, kAXRoleAttribute as CFString) == kAXWindowRole as String else {
                    return false
                }
                return isUsableWindowFrame(copyFrame(elem))
            }
            if !usableWindows.isEmpty {
                for win in usableWindows {
                    enqueue(win, 0, [])
                }
            } else if !appWindows.isEmpty {
                for win in appWindows {
                    enqueue(win, 0, [])
                }
            } else {
                enqueue(appElement, 0, [])
            }
        }

        let startedFromWindow = window != nil
        var visitedCount = 0

        while !queue.isEmpty && visitedCount < maxNodes {
            let (elem, depth, parentRoles) = queue.removeFirst()
            visitedCount += 1

            let role = copyStringAttribute(elem, kAXRoleAttribute as CFString) ?? "AXUnknown"
            if !startedFromWindow && skippedFallbackRoles.contains(role) {
                continue
            }
            let subrole = copyStringAttribute(elem, kAXSubroleAttribute as CFString)
            let title = copyStringAttribute(elem, kAXTitleAttribute as CFString)
            let desc = copyStringAttribute(elem, kAXDescriptionAttribute as CFString)
            let label = desc ?? title
            let value = copyDisplayValue(elem)
            let identifier = copyStringAttribute(elem, kAXIdentifierAttribute as CFString)
            let enabled = copyBoolAttribute(elem, kAXEnabledAttribute as CFString)
            let focused = copyBoolAttribute(elem, kAXFocusedAttribute as CFString)
            let frame = copyFrame(elem)
            let actions = copyActions(elem)

            let shouldExpose = depth == 0
                || !actions.isEmpty
                || (title != nil && !title!.isEmpty)
                || (label != nil && !label!.isEmpty)
                || (value != nil && !value!.isEmpty)
                || isInteractiveRole(role)

            if shouldExpose {
                let descriptor = store.registerElement(
                    pid: appPid,
                    element: elem,
                    role: role,
                    subrole: subrole,
                    title: title,
                    label: label,
                    identifier: identifier,
                    parentRoles: parentRoles,
                    frame: frame,
                    actions: actions
                )
                var item: [String: AnyCodable] = [
                    "ref": AnyCodable(descriptor.ref),
                    "role": AnyCodable(role),
                ]
                if let subrole = subrole { item["subrole"] = AnyCodable(subrole) }
                if let title = title { item["title"] = AnyCodable(title) }
                if let label = label { item["label"] = AnyCodable(label) }
                if let value = value { item["value"] = AnyCodable(value) }
                if let enabled = enabled { item["enabled"] = AnyCodable(enabled) }
                if let focused = focused { item["focused"] = AnyCodable(focused) }
                if let frame = frame { item["frame"] = AnyCodable(rectDict(frame)) }
                if !actions.isEmpty { item["actions"] = AnyCodable(actions) }
                output.append(item)
            }

            if depth < maxDepth && visitedCount < maxNodes {
                if let children = copyElementArrayAttribute(elem, kAXChildrenAttribute as CFString) {
                    let nextParents = Array((parentRoles + [role]).suffix(4))
                    for child in children {
                        if !startedFromWindow {
                            let childRole = copyStringAttribute(child, kAXRoleAttribute as CFString) ?? ""
                            if skippedFallbackRoles.contains(childRole) { continue }
                        }
                        enqueue(child, depth + 1, nextParents)
                    }
                }
            }
        }
        return output
    }

    static func collectRebindCandidates(for pid: pid_t, maxDepth: Int = 12, maxNodes: Int = 250) -> [(AXUIElement, ElementDescriptor)] {
        let win = primaryWindow(for: pid)
        let startedFromWindow = win.element != nil
        let root = win.element ?? AXUIElementCreateApplication(pid)
        var candidates: [(AXUIElement, ElementDescriptor)] = []
        var queue: [(AXUIElement, Int, [String])] = []
        var visited = Set<AXElementKey>()
        let enqueue: (AXUIElement, Int, [String]) -> Void = { elem, depth, parents in
            if visited.insert(AXElementKey(element: elem)).inserted {
                queue.append((elem, depth, parents))
            }
        }
        enqueue(root, 0, [])
        var visitedCount = 0
        while !queue.isEmpty && visitedCount < maxNodes {
            let (elem, depth, parents) = queue.removeFirst()
            visitedCount += 1
            let role = copyStringAttribute(elem, kAXRoleAttribute as CFString) ?? "AXUnknown"
            if !startedFromWindow && skippedFallbackRoles.contains(role) {
                continue
            }
            let subrole = copyStringAttribute(elem, kAXSubroleAttribute as CFString)
            let title = copyStringAttribute(elem, kAXTitleAttribute as CFString)
            let label = copyStringAttribute(elem, kAXDescriptionAttribute as CFString) ?? title
            let identifier = copyStringAttribute(elem, kAXIdentifierAttribute as CFString)
            let desc = ElementDescriptor(
                ref: "",
                pid: pid,
                role: role,
                subrole: subrole,
                title: title,
                label: label,
                identifier: identifier,
                parentRoles: parents,
                frame: copyFrame(elem),
                actions: copyActions(elem)
            )
            candidates.append((elem, desc))
            if depth < maxDepth, let children = copyElementArrayAttribute(elem, kAXChildrenAttribute as CFString) {
                let nextParents = Array((parents + [role]).suffix(4))
                for child in children {
                    if !startedFromWindow {
                        let childRole = copyStringAttribute(child, kAXRoleAttribute as CFString) ?? ""
                        if skippedFallbackRoles.contains(childRole) { continue }
                    }
                    enqueue(child, depth + 1, nextParents)
                }
            }
        }
        return candidates
    }

    // MARK: - Key / Menu Matching

    struct KeySpec {
        let keyCode: CGKeyCode
        let flags: CGEventFlags
        let modifiers: Set<String>
        let char: String?
    }

    static func parseKeySpec(_ raw: String) throws -> KeySpec {
        let parts = raw
            .lowercased()
            .split(separator: "+")
            .map { String($0).trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        guard !parts.isEmpty else {
            throw CUError(.invalidArg, "key must not be empty.")
        }

        var modifiers: Set<String> = []
        var flags: CGEventFlags = []
        var mainKey: String?

        for part in parts {
            switch part {
            case "cmd", "command", "meta", "super":
                modifiers.insert("cmd")
                flags.insert(.maskCommand)
            case "shift":
                modifiers.insert("shift")
                flags.insert(.maskShift)
            case "opt", "option", "alt":
                modifiers.insert("alt")
                flags.insert(.maskAlternate)
            case "ctrl", "control":
                modifiers.insert("ctrl")
                flags.insert(.maskControl)
            default:
                mainKey = part
            }
        }

        guard let keyName = mainKey else {
            throw CUError(.invalidArg, "Key specification '\(raw)' is missing a primary key.")
        }

        let (keyCode, char) = lookupKeyCode(keyName)
        return KeySpec(keyCode: keyCode, flags: flags, modifiers: modifiers, char: char)
    }

    static func findMatchingMenuItem(pid: pid_t, spec: KeySpec) -> AXUIElement? {
        let appElement = AXUIElementCreateApplication(pid)
        guard let menuBar = copyElementAttribute(appElement, kAXMenuBarAttribute as CFString) else {
            return nil
        }
        return searchMenu(element: menuBar, spec: spec, depth: 0)
    }

    private static func searchMenu(element: AXUIElement, spec: KeySpec, depth: Int) -> AXUIElement? {
        guard depth < 6 else { return nil }
        guard let children = copyElementArrayAttribute(element, kAXChildrenAttribute as CFString) else {
            return nil
        }
        for child in children {
            let role = copyStringAttribute(child, kAXRoleAttribute as CFString) ?? ""
            if role == kAXMenuItemRole as String {
                let enabled = copyBoolAttribute(child, kAXEnabledAttribute as CFString) ?? true
                if enabled, menuItemMatches(child, spec: spec) {
                    return child
                }
            }
            if let found = searchMenu(element: child, spec: spec, depth: depth + 1) {
                return found
            }
        }
        return nil
    }

    private static func menuItemMatches(_ item: AXUIElement, spec: KeySpec) -> Bool {
        let cmdModifiers = copyIntAttribute(item, kAXMenuItemCmdModifiersAttribute as CFString) ?? 0
        // In macOS AX, Command is default (bit 3 unset = Command, bit 0 = Shift, bit 1 = Option, bit 2 = Control, bit 3 = NoCommand)
        let wantsCmd = spec.modifiers.contains("cmd")
        let itemHasNoCmd = (cmdModifiers & 8) != 0
        let itemHasCmd = !itemHasNoCmd
        let itemHasShift = (cmdModifiers & 1) != 0
        let itemHasAlt = (cmdModifiers & 2) != 0
        let itemHasCtrl = (cmdModifiers & 4) != 0

        if wantsCmd != itemHasCmd { return false }
        if spec.modifiers.contains("shift") != itemHasShift { return false }
        if spec.modifiers.contains("alt") != itemHasAlt { return false }
        if spec.modifiers.contains("ctrl") != itemHasCtrl { return false }

        if let cmdChar = copyStringAttribute(item, kAXMenuItemCmdCharAttribute as CFString), !cmdChar.isEmpty {
            if let specChar = spec.char, cmdChar.lowercased() == specChar.lowercased() {
                return true
            }
        }
        if let vkey = copyIntAttribute(item, kAXMenuItemCmdVirtualKeyAttribute as CFString), vkey >= 0 {
            if CGKeyCode(vkey) == spec.keyCode {
                return true
            }
        }
        return false
    }

    // MARK: - AX Attribute Helpers

    static func copyStringAttribute(_ elem: AXUIElement, _ attr: CFString) -> String? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(elem, attr, &value)
        guard err == .success, let str = value as? String else { return nil }
        return str
    }

    static func copyBoolAttribute(_ elem: AXUIElement, _ attr: CFString) -> Bool? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(elem, attr, &value)
        guard err == .success, let num = value as? NSNumber else { return nil }
        return num.boolValue
    }

    static func copyIntAttribute(_ elem: AXUIElement, _ attr: CFString) -> Int? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(elem, attr, &value)
        guard err == .success, let num = value as? NSNumber else { return nil }
        return num.intValue
    }

    static func copyElementAttribute(_ elem: AXUIElement, _ attr: CFString) -> AXUIElement? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(elem, attr, &value)
        guard err == .success, let raw = value, CFGetTypeID(raw) == AXUIElementGetTypeID() else { return nil }
        return (raw as! AXUIElement)
    }

    static func copyElementArrayAttribute(_ elem: AXUIElement, _ attr: CFString) -> [AXUIElement]? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(elem, attr, &value)
        guard err == .success, let arr = value as? [AXUIElement] else { return nil }
        return arr
    }

    static func copyDisplayValue(_ elem: AXUIElement) -> String? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(elem, kAXValueAttribute as CFString, &value)
        guard err == .success, let raw = value else { return nil }
        if let s = raw as? String {
            return s.count > 200 ? String(s.prefix(200)) : s
        }
        if let n = raw as? NSNumber {
            return n.stringValue
        }
        return nil
    }

    static func copyFrame(_ elem: AXUIElement) -> CGRect? {
        var posVal: CFTypeRef?
        var sizeVal: CFTypeRef?
        guard AXUIElementCopyAttributeValue(elem, kAXPositionAttribute as CFString, &posVal) == .success,
              AXUIElementCopyAttributeValue(elem, kAXSizeAttribute as CFString, &sizeVal) == .success,
              let pv = posVal, CFGetTypeID(pv) == AXValueGetTypeID(),
              let sv = sizeVal, CFGetTypeID(sv) == AXValueGetTypeID() else {
            return nil
        }
        var point = CGPoint.zero
        var size = CGSize.zero
        if AXValueGetValue(pv as! AXValue, .cgPoint, &point),
           AXValueGetValue(sv as! AXValue, .cgSize, &size) {
            return CGRect(origin: point, size: size)
        }
        return nil
    }

    static func copyActions(_ elem: AXUIElement) -> [String] {
        var names: CFArray?
        let err = AXUIElementCopyActionNames(elem, &names)
        guard err == .success, let list = names as? [String] else { return [] }
        return list
    }

    static func focusedElement(for pid: pid_t) -> AXUIElement? {
        let appElement = AXUIElementCreateApplication(pid)
        return copyElementAttribute(appElement, kAXFocusedUIElementAttribute as CFString)
    }

    private static func isInteractiveRole(_ role: String) -> Bool {
        switch role {
        case kAXButtonRole,
             kAXTextFieldRole,
             kAXTextAreaRole,
             kAXCheckBoxRole,
             kAXRadioButtonRole,
             kAXPopUpButtonRole,
             kAXComboBoxRole,
             kAXMenuItemRole,
             "AXLink",
             kAXSliderRole:
            return true
        default:
            return false
        }
    }

    private static func findRunningApp(matchingBundleId lowercasedBundleId: String) -> NSRunningApplication? {
        NSWorkspace.shared.runningApplications.first {
            $0.bundleIdentifier?.lowercased() == lowercasedBundleId
        }
    }

    private static func findApplicationURL(matchingBundleId lowercasedBundleId: String) -> URL? {
        let fm = FileManager.default
        let searchRoots = [
            "/Applications",
            "/System/Applications",
            "/System/Applications/Utilities",
            (NSHomeDirectory() as NSString).appendingPathComponent("Applications"),
        ]
        for root in searchRoots {
            let rootURL = URL(fileURLWithPath: root, isDirectory: true)
            guard let items = try? fm.contentsOfDirectory(
                at: rootURL,
                includingPropertiesForKeys: nil,
                options: [.skipsHiddenFiles]
            ) else {
                continue
            }
            for item in items where item.pathExtension.lowercased() == "app" {
                if let bundle = Bundle(url: item),
                   bundle.bundleIdentifier?.lowercased() == lowercasedBundleId {
                    return item
                }
            }
        }
        return nil
    }

    private static func countWindowsByPid() -> [pid_t: Int] {
        guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return [:]
        }
        var counts: [pid_t: Int] = [:]
        for info in list {
            guard let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
                  let ownerPid = info[kCGWindowOwnerPID as String] as? Int else { continue }
            if let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
               let bounds = CGRect(dictionaryRepresentation: boundsDict),
               bounds.width > 0, bounds.height > 0 {
                counts[pid_t(ownerPid), default: 0] += 1
            }
        }
        return counts
    }

    private static func isUsableWindowFrame(_ frame: CGRect?) -> Bool {
        guard let frame = frame else { return false }
        return frame.width >= minUsableWindowDimension && frame.height >= minUsableWindowDimension
    }

    private static func cgWindows(for pid: pid_t) -> [CGWindowEntry] {
        guard let list = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
            return []
        }
        var entries: [CGWindowEntry] = []
        for info in list {
            guard let ownerPid = info[kCGWindowOwnerPID as String] as? Int, pid_t(ownerPid) == pid,
                  let layer = info[kCGWindowLayer as String] as? Int, layer == 0,
                  let wid = info[kCGWindowNumber as String] as? UInt32 else { continue }
            var frame: CGRect?
            if let boundsDict = info[kCGWindowBounds as String] as? NSDictionary {
                frame = CGRect(dictionaryRepresentation: boundsDict)
            }
            guard isUsableWindowFrame(frame) else { continue }
            let title = info[kCGWindowName as String] as? String
            let isOnScreen = (info[kCGWindowIsOnscreen as String] as? Bool) ?? false
            entries.append(CGWindowEntry(windowId: CGWindowID(wid), title: title, frame: frame, isOnScreen: isOnScreen))
        }
        return entries
    }

    private static func matchCGWindow(forFrame frame: CGRect, title: String?, in entries: [CGWindowEntry]) -> CGWindowEntry? {
        if entries.isEmpty { return nil }
        let normalizedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return entries.min(by: { lhs, rhs in
            let lFrame = lhs.frame ?? .zero
            let rFrame = rhs.frame ?? .zero
            let lDelta = abs(lFrame.origin.x - frame.origin.x)
                + abs(lFrame.origin.y - frame.origin.y)
                + abs(lFrame.width - frame.width)
                + abs(lFrame.height - frame.height)
            let rDelta = abs(rFrame.origin.x - frame.origin.x)
                + abs(rFrame.origin.y - frame.origin.y)
                + abs(rFrame.width - frame.width)
                + abs(rFrame.height - frame.height)
            let lTitleBonus = (!normalizedTitle.isEmpty && lhs.title == normalizedTitle) ? -50.0 : 0.0
            let rTitleBonus = (!normalizedTitle.isEmpty && rhs.title == normalizedTitle) ? -50.0 : 0.0
            return (lDelta + lTitleBonus) < (rDelta + rTitleBonus)
        })
    }

    private static func bestCGWindow(in entries: [CGWindowEntry]) -> CGWindowEntry? {
        entries.max(by: { lhs, rhs in
            if lhs.isOnScreen != rhs.isOnScreen { return !lhs.isOnScreen && rhs.isOnScreen }
            return lhs.area < rhs.area
        })
    }

    private static func lookupKeyCode(_ name: String) -> (CGKeyCode, String?) {
        switch name {
        case "enter", "return": return (36, "\r")
        case "tab": return (48, "\t")
        case "space": return (49, " ")
        case "delete", "backspace": return (51, nil)
        case "forwarddelete": return (117, nil)
        case "esc", "escape": return (53, nil)
        case "left", "arrowleft": return (123, nil)
        case "right", "arrowright": return (124, nil)
        case "down", "arrowdown": return (125, nil)
        case "up", "arrowup": return (126, nil)
        case "home": return (115, nil)
        case "end": return (119, nil)
        case "pageup": return (116, nil)
        case "pagedown": return (121, nil)
        case "a": return (0, "a")
        case "s": return (1, "s")
        case "d": return (2, "d")
        case "f": return (3, "f")
        case "h": return (4, "h")
        case "g": return (5, "g")
        case "z": return (6, "z")
        case "x": return (7, "x")
        case "c": return (8, "c")
        case "v": return (9, "v")
        case "b": return (11, "b")
        case "q": return (12, "q")
        case "w": return (13, "w")
        case "e": return (14, "e")
        case "r": return (15, "r")
        case "y": return (16, "y")
        case "t": return (17, "t")
        case "1": return (18, "1")
        case "2": return (19, "2")
        case "3": return (20, "3")
        case "4": return (21, "4")
        case "6": return (22, "6")
        case "5": return (23, "5")
        case "=": return (24, "=")
        case "9": return (25, "9")
        case "7": return (26, "7")
        case "-": return (27, "-")
        case "8": return (28, "8")
        case "0": return (29, "0")
        case "]": return (30, "]")
        case "o": return (31, "o")
        case "u": return (32, "u")
        case "[": return (33, "[")
        case "i": return (34, "i")
        case "p": return (35, "p")
        case "l": return (37, "l")
        case "j": return (38, "j")
        case "'": return (39, "'")
        case "k": return (40, "k")
        case ";": return (41, ";")
        case "\\": return (42, "\\")
        case ",": return (43, ",")
        case "/": return (44, "/")
        case "n": return (45, "n")
        case "m": return (46, "m")
        case ".": return (47, ".")
        case "`": return (50, "`")
        default: return (0, name.count == 1 ? name : nil)
        }
    }
}
