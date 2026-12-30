import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

final class EventDispatch {
    private let elementStore: ElementStore
    private let captureService: CaptureService

    init(elementStore: ElementStore, captureService: CaptureService) {
        self.elementStore = elementStore
        self.captureService = captureService
    }

    // Iron rule: NEVER call app.activate(...) and NEVER post to .cghidEventTap.
    // All synthetic CGEvent calls go strictly through postToPid(pid).

    func click(args: [String: AnyCodable]?, isSecondary: Bool) throws -> [String: AnyCodable] {
        let app = try AXBridge.resolveTargetApp(bundleId: args.string("bundleId"), pid: args.pid("pid"))
        let pid = app.processIdentifier
        let buttonName = isSecondary ? "right" : (args.string("button") ?? "left").lowercased()
        let clickCount = max(1, min(3, args.int("clickCount") ?? 1))
        let coordSpace = (args.string("coordSpace") ?? "screenshot").lowercased()

        var delivered = false
        var method = "cgevent"
        var reason: String?
        var targetPoint: CGPoint?

        if let ref = args.string("ref"), !ref.isEmpty {
            let resolved = try elementStore.resolve(ref: ref, expectedPid: pid) {
                AXBridge.collectRebindCandidates(for: $0)
            }
            switch resolved {
            case let .ax(element, descriptor):
                let preferredAction = isSecondary ? (kAXShowMenuAction as String) : (kAXPressAction as String)
                if clickCount == 1 && AXUIElementPerformAction(element, preferredAction as CFString) == .success {
                    delivered = true
                    method = "ax"
                } else if let frame = AXBridge.copyFrame(element) ?? descriptor.frame {
                    targetPoint = CGPoint(x: frame.midX, y: frame.midY)
                } else {
                    throw CUError(.actionUnsupported, "Element '\(ref)' does not support \(preferredAction) and has no frame.")
                }
            case let .visual(entry):
                targetPoint = CGPoint(x: entry.frame.midX, y: entry.frame.midY)
            }
        } else if let x = args.double("x"), let y = args.double("y") {
            if coordSpace == "screenshot", let mapping = captureService.latestMapping(for: pid) {
                targetPoint = mapping.toScreenPoint(x: x, y: y)
            } else {
                targetPoint = CGPoint(x: x, y: y)
            }
        } else {
            throw CUError(.invalidArg, "Either 'ref' or both 'x' and 'y' must be provided.")
        }

        if !delivered, let point = targetPoint {
            try postMouseClick(pid: pid, point: point, buttonName: buttonName, clickCount: clickCount)
            delivered = true
            method = "cgevent"
        }

        var result: [String: AnyCodable] = [
            "delivered": AnyCodable(delivered),
            "method": AnyCodable(method),
            "app": AnyCodable(appSummary(app)),
        ]
        if let reason = reason {
            result["reason"] = AnyCodable(reason)
        }
        return result
    }

    func typeText(args: [String: AnyCodable]?) throws -> [String: AnyCodable] {
        guard let text = args.string("text") else {
            throw CUError(.invalidArg, "'text' is required.")
        }
        let app = try AXBridge.resolveTargetApp(bundleId: args.string("bundleId"), pid: args.pid("pid"))
        let pid = app.processIdentifier

        var targetElement: AXUIElement?
        if let ref = args.string("ref"), !ref.isEmpty {
            let resolved = try elementStore.resolve(ref: ref, expectedPid: pid) {
                AXBridge.collectRebindCandidates(for: $0)
            }
            if case let .ax(element, _) = resolved {
                targetElement = element
            }
        } else {
            targetElement = AXBridge.focusedElement(for: pid)
        }

        if let element = targetElement {
            // Prefer AXSelectedTextAttribute (inserts at caret), then AXValueAttribute.
            if AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFTypeRef) == .success {
                return [
                    "delivered": AnyCodable(true),
                    "method": AnyCodable("ax"),
                    "app": AnyCodable(appSummary(app)),
                ]
            }
            if AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, text as CFTypeRef) == .success {
                return [
                    "delivered": AnyCodable(true),
                    "method": AnyCodable("ax"),
                    "app": AnyCodable(appSummary(app)),
                ]
            }
        }

        // Only fall back to CGEventPostToPid when the target already owns keyboard focus.
        guard AXBridge.isAppKeyboardFocused(pid: pid) else {
            return [
                "delivered": AnyCodable(false),
                "method": AnyCodable("suppressed"),
                "reason": AnyCodable("Target app is not keyboard-focused and element does not support AX text write."),
                "app": AnyCodable(appSummary(app)),
            ]
        }

        try postUnicodeText(pid: pid, text: text)
        return [
            "delivered": AnyCodable(true),
            "method": AnyCodable("cgevent"),
            "app": AnyCodable(appSummary(app)),
        ]
    }

    func pressKey(args: [String: AnyCodable]?) throws -> [String: AnyCodable] {
        guard let key = args.string("key"), !key.isEmpty else {
            throw CUError(.invalidArg, "'key' is required.")
        }
        let app = try AXBridge.resolveTargetApp(bundleId: args.string("bundleId"), pid: args.pid("pid"))
        let pid = app.processIdentifier
        let spec = try AXBridge.parseKeySpec(key)

        // For background apps (or modifier shortcuts), prefer matching an enabled menu item via AXPress.
        if let menuItem = AXBridge.findMatchingMenuItem(pid: pid, spec: spec) {
            if AXUIElementPerformAction(menuItem, kAXPressAction as CFString) == .success {
                return [
                    "delivered": AnyCodable(true),
                    "method": AnyCodable("menu_action"),
                    "app": AnyCodable(appSummary(app)),
                ]
            }
        }

        // Only post key events via CGEventPostToPid if the target already owns keyboard focus.
        guard AXBridge.isAppKeyboardFocused(pid: pid) else {
            return [
                "delivered": AnyCodable(false),
                "method": AnyCodable("suppressed"),
                "reason": AnyCodable("Target app is not keyboard-focused and no matching enabled menu item was found."),
                "app": AnyCodable(appSummary(app)),
            ]
        }

        try postKeyEvent(pid: pid, spec: spec)
        return [
            "delivered": AnyCodable(true),
            "method": AnyCodable("cgevent"),
            "app": AnyCodable(appSummary(app)),
        ]
    }

    func setValue(args: [String: AnyCodable]?) throws -> [String: AnyCodable] {
        guard let ref = args.string("ref"), !ref.isEmpty else {
            throw CUError(.invalidArg, "'ref' is required.")
        }
        guard let value = args.string("value") else {
            throw CUError(.invalidArg, "'value' is required.")
        }
        let app = try AXBridge.resolveTargetApp(bundleId: args.string("bundleId"), pid: args.pid("pid"))
        let pid = app.processIdentifier

        let resolved = try elementStore.resolve(ref: ref, expectedPid: pid) {
            AXBridge.collectRebindCandidates(for: $0)
        }
        guard case let .ax(element, _) = resolved else {
            throw CUError(.actionUnsupported, "Cannot call set_value on a visual reference '\(ref)'.")
        }

        let err = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFTypeRef)
        guard err == .success else {
            throw CUError(.actionUnsupported, "Element '\(ref)' rejected AXValue write (AXError \(err.rawValue)).")
        }

        return [
            "delivered": AnyCodable(true),
            "method": AnyCodable("ax"),
            "app": AnyCodable(appSummary(app)),
        ]
    }

    func scroll(args: [String: AnyCodable]?) throws -> [String: AnyCodable] {
        guard let direction = args.string("direction")?.lowercased(),
              ["up", "down", "left", "right"].contains(direction) else {
            throw CUError(.invalidArg, "'direction' must be one of: up, down, left, right.")
        }
        let app = try AXBridge.resolveTargetApp(bundleId: args.string("bundleId"), pid: args.pid("pid"))
        let pid = app.processIdentifier
        let amount = Int32(max(1, min(50, args.int("amount") ?? 5)))
        let coordSpace = (args.string("coordSpace") ?? "screenshot").lowercased()

        var deltaY: Int32 = 0
        var deltaX: Int32 = 0
        switch direction {
        case "up": deltaY = amount
        case "down": deltaY = -amount
        case "left": deltaX = amount
        case "right": deltaX = -amount
        default: break
        }

        var point: CGPoint?
        if let ref = args.string("ref"), !ref.isEmpty {
            let resolved = try elementStore.resolve(ref: ref, expectedPid: pid) {
                AXBridge.collectRebindCandidates(for: $0)
            }
            switch resolved {
            case let .ax(element, descriptor):
                if let frame = AXBridge.copyFrame(element) ?? descriptor.frame {
                    point = CGPoint(x: frame.midX, y: frame.midY)
                }
            case let .visual(entry):
                point = CGPoint(x: entry.frame.midX, y: entry.frame.midY)
            }
        } else if let x = args.double("x"), let y = args.double("y") {
            if coordSpace == "screenshot", let mapping = captureService.latestMapping(for: pid) {
                point = mapping.toScreenPoint(x: x, y: y)
            } else {
                point = CGPoint(x: x, y: y)
            }
        }

        guard let source = CGEventSource(stateID: .privateState),
              let event = CGEvent(
                  scrollWheelEvent2Source: source,
                  units: .line,
                  wheelCount: 2,
                  wheel1: deltaY,
                  wheel2: deltaX,
                  wheel3: 0
              ) else {
            throw CUError(.internal, "Failed to create CGEvent scroll event.")
        }

        if let point = point {
            event.location = point
        }
        event.postToPid(pid)

        return [
            "delivered": AnyCodable(true),
            "method": AnyCodable("cgevent"),
            "app": AnyCodable(appSummary(app)),
        ]
    }

    func drag(args: [String: AnyCodable]?) throws -> [String: AnyCodable] {
        guard let fromX = args.double("fromX"),
              let fromY = args.double("fromY"),
              let toX = args.double("toX"),
              let toY = args.double("toY") else {
            throw CUError(.invalidArg, "'fromX', 'fromY', 'toX', and 'toY' are required.")
        }
        let app = try AXBridge.resolveTargetApp(bundleId: args.string("bundleId"), pid: args.pid("pid"))
        let pid = app.processIdentifier
        let coordSpace = (args.string("coordSpace") ?? "screenshot").lowercased()

        let start: CGPoint
        let end: CGPoint
        if coordSpace == "screenshot", let mapping = captureService.latestMapping(for: pid) {
            start = mapping.toScreenPoint(x: fromX, y: fromY)
            end = mapping.toScreenPoint(x: toX, y: toY)
        } else {
            start = CGPoint(x: fromX, y: fromY)
            end = CGPoint(x: toX, y: toY)
        }

        guard let source = CGEventSource(stateID: .privateState) else {
            throw CUError(.internal, "Failed to create CGEventSource.")
        }
        guard let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: start, mouseButton: .left),
              let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: end, mouseButton: .left) else {
            throw CUError(.internal, "Failed to create drag CGEvents.")
        }

        down.postToPid(pid)
        let steps = 8
        for i in 1...steps {
            let t = Double(i) / Double(steps)
            let p = CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t)
            if let dragEvt = CGEvent(mouseEventSource: source, mouseType: .leftMouseDragged, mouseCursorPosition: p, mouseButton: .left) {
                dragEvt.postToPid(pid)
            }
            usleep(8_000)
        }
        up.postToPid(pid)

        return [
            "delivered": AnyCodable(true),
            "method": AnyCodable("cgevent"),
            "app": AnyCodable(appSummary(app)),
        ]
    }

    // MARK: - CGEvent Helpers (strictly postToPid, never cghidEventTap)

    private func postMouseClick(pid: pid_t, point: CGPoint, buttonName: String, clickCount: Int) throws {
        guard let source = CGEventSource(stateID: .privateState) else {
            throw CUError(.internal, "Failed to create CGEventSource.")
        }

        let button: CGMouseButton
        let downType: CGEventType
        let upType: CGEventType

        switch buttonName {
        case "right":
            button = .right
            downType = .rightMouseDown
            upType = .rightMouseUp
        case "middle":
            button = .center
            downType = .otherMouseDown
            upType = .otherMouseUp
        default:
            button = .left
            downType = .leftMouseDown
            upType = .leftMouseUp
        }

        for count in 1...clickCount {
            guard let down = CGEvent(mouseEventSource: source, mouseType: downType, mouseCursorPosition: point, mouseButton: button),
                  let up = CGEvent(mouseEventSource: source, mouseType: upType, mouseCursorPosition: point, mouseButton: button) else {
                throw CUError(.internal, "Failed to create mouse click CGEvents.")
            }
            down.setIntegerValueField(.mouseEventClickState, value: Int64(count))
            up.setIntegerValueField(.mouseEventClickState, value: Int64(count))
            down.postToPid(pid)
            up.postToPid(pid)
            if count < clickCount {
                usleep(20_000)
            }
        }
    }

    private func postUnicodeText(pid: pid_t, text: String) throws {
        guard let source = CGEventSource(stateID: .privateState) else {
            throw CUError(.internal, "Failed to create CGEventSource.")
        }
        let utf16 = Array(text.utf16)
        let chunkSize = 20
        var idx = 0
        while idx < utf16.count {
            let end = min(idx + chunkSize, utf16.count)
            var slice = Array(utf16[idx..<end])
            guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false) else {
                throw CUError(.internal, "Failed to create unicode keyboard CGEvents.")
            }
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            down.postToPid(pid)
            up.postToPid(pid)
            idx = end
        }
    }

    private func postKeyEvent(pid: pid_t, spec: AXBridge.KeySpec) throws {
        guard let source = CGEventSource(stateID: .privateState),
              let down = CGEvent(keyboardEventSource: source, virtualKey: spec.keyCode, keyDown: true),
              let up = CGEvent(keyboardEventSource: source, virtualKey: spec.keyCode, keyDown: false) else {
            throw CUError(.internal, "Failed to create keyboard CGEvents.")
        }
        down.flags = spec.flags
        up.flags = spec.flags
        down.postToPid(pid)
        up.postToPid(pid)
    }

    private func appSummary(_ app: NSRunningApplication) -> [String: AnyCodable] {
        [
            "name": AnyCodable(app.localizedName ?? ""),
            "bundleId": AnyCodable(app.bundleIdentifier),
            "pid": AnyCodable(app.processIdentifier),
        ]
    }
}
