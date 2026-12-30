import ApplicationServices
import CoreGraphics
import Foundation

struct ElementDescriptor {
    let ref: String
    let pid: pid_t
    let role: String
    let subrole: String?
    let title: String?
    let label: String?
    let identifier: String?
    let parentRoles: [String]
    let frame: CGRect?
    let actions: [String]

    func fingerprintMatches(_ other: ElementDescriptor) -> Bool {
        if role != other.role { return false }
        if subrole != other.subrole { return false }
        if parentRoles != other.parentRoles { return false }
        // Require at least one distinguishing attribute to match strictly
        let hasIdentity = (identifier != nil && !identifier!.isEmpty)
            || (title != nil && !title!.isEmpty)
            || (label != nil && !label!.isEmpty)
        guard hasIdentity else { return false }
        if identifier != other.identifier { return false }
        if title != other.title { return false }
        if label != other.label { return false }
        return true
    }
}

struct VisualRefEntry {
    let ref: String
    let pid: pid_t
    let text: String
    let frame: CGRect
}

enum ResolvedElement {
    case ax(element: AXUIElement, descriptor: ElementDescriptor)
    case visual(VisualRefEntry)
}

private func axObserverCallback(
    observer _: AXObserver,
    element: AXUIElement,
    notification: CFString,
    refcon: UnsafeMutableRawPointer?
) {
    guard let refcon = refcon else { return }
    if notification as String == kAXUIElementDestroyedNotification {
        let store = Unmanaged<ElementStore>.fromOpaque(refcon).takeUnretainedValue()
        store.invalidateElement(element)
    }
}

final class ElementStore {
    private let lock = NSLock()
    private var nextElementIndex: Int = 1
    private var nextVisualIndex: Int = 1

    private var elementsByRef: [String: (AXUIElement, ElementDescriptor)] = [:]
    private var destroyedRefs: Set<String> = []
    private var visualByRef: [String: VisualRefEntry] = [:]
    private var observersByPid: [pid_t: AXObserver] = [:]

    deinit {
        lock.lock()
        let observers = Array(observersByPid.values)
        observersByPid.removeAll()
        lock.unlock()
        for observer in observers {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
        }
    }

    func resetElements(for pid: pid_t) {
        lock.lock()
        defer { lock.unlock() }
        let staleKeys = elementsByRef.compactMap { (key, value) in
            value.1.pid == pid ? key : nil
        }
        for key in staleKeys {
            elementsByRef.removeValue(forKey: key)
            destroyedRefs.remove(key)
        }
        nextElementIndex = max(1, nextElementIndex)
    }

    func resetVisualRefs(for pid: pid_t) {
        lock.lock()
        defer { lock.unlock() }
        let staleKeys = visualByRef.compactMap { (key, value) in
            value.pid == pid ? key : nil
        }
        for key in staleKeys {
            visualByRef.removeValue(forKey: key)
        }
    }

    func registerElement(
        pid: pid_t,
        element: AXUIElement,
        role: String,
        subrole: String?,
        title: String?,
        label: String?,
        identifier: String?,
        parentRoles: [String],
        frame: CGRect?,
        actions: [String]
    ) -> ElementDescriptor {
        lock.lock()
        let ref = "e\(nextElementIndex)"
        nextElementIndex += 1
        let descriptor = ElementDescriptor(
            ref: ref,
            pid: pid,
            role: role,
            subrole: subrole,
            title: title,
            label: label,
            identifier: identifier,
            parentRoles: parentRoles,
            frame: frame,
            actions: actions
        )
        elementsByRef[ref] = (element, descriptor)
        destroyedRefs.remove(ref)
        let observer = ensureObserverLocked(for: pid)
        lock.unlock()

        if let observer = observer {
            let refcon = Unmanaged.passUnretained(self).toOpaque()
            AXObserverAddNotification(observer, element, kAXUIElementDestroyedNotification as CFString, refcon)
        }
        return descriptor
    }

    func registerVisual(pid: pid_t, text: String, frame: CGRect) -> VisualRefEntry {
        lock.lock()
        defer { lock.unlock() }
        let ref = "v\(nextVisualIndex)"
        nextVisualIndex += 1
        let entry = VisualRefEntry(ref: ref, pid: pid, text: text, frame: frame)
        visualByRef[ref] = entry
        return entry
    }

    fileprivate func invalidateElement(_ element: AXUIElement) {
        lock.lock()
        defer { lock.unlock() }
        for (ref, pair) in elementsByRef where CFEqual(pair.0, element) {
            destroyedRefs.insert(ref)
        }
    }

    func resolve(
        ref: String,
        expectedPid: pid_t?,
        rebindCandidatesProvider: (pid_t) -> [(AXUIElement, ElementDescriptor)]
    ) throws -> ResolvedElement {
        if ref.hasPrefix("v") {
            lock.lock()
            let entry = visualByRef[ref]
            lock.unlock()
            guard let entry = entry else {
                throw CUError(.elementNotFound, "Visual reference '\(ref)' not found.", hint: "Run get_app_state again to refresh references.")
            }
            if let expectedPid = expectedPid, entry.pid != expectedPid {
                throw CUError(.refStale, "Visual reference '\(ref)' belongs to a different process.")
            }
            return .visual(entry)
        }

        lock.lock()
        let entry = elementsByRef[ref]
        let markedDestroyed = destroyedRefs.contains(ref)
        lock.unlock()

        guard let (element, descriptor) = entry else {
            throw CUError(.elementNotFound, "Element reference '\(ref)' not found.", hint: "Run get_app_state again to obtain fresh element refs.")
        }

        if let expectedPid = expectedPid, descriptor.pid != expectedPid {
            throw CUError(.refStale, "Element reference '\(ref)' belongs to pid \(descriptor.pid), expected \(expectedPid).")
        }

        if !markedDestroyed && Self.isElementAlive(element) {
            return .ax(element: element, descriptor: descriptor)
        }

        // Safe unique rebinding by descriptor fingerprint
        let candidates = rebindCandidatesProvider(descriptor.pid)
        let matches = candidates.filter { $0.1.fingerprintMatches(descriptor) }
        if matches.count == 1 {
            let rebound = matches[0]
            lock.lock()
            elementsByRef[ref] = (rebound.0, ElementDescriptor(
                ref: ref,
                pid: descriptor.pid,
                role: rebound.1.role,
                subrole: rebound.1.subrole,
                title: rebound.1.title,
                label: rebound.1.label,
                identifier: rebound.1.identifier,
                parentRoles: rebound.1.parentRoles,
                frame: rebound.1.frame,
                actions: rebound.1.actions
            ))
            destroyedRefs.remove(ref)
            lock.unlock()
            return .ax(element: rebound.0, descriptor: descriptor)
        }

        let reason = matches.isEmpty
            ? "Element '\(ref)' is no longer valid and could not be uniquely rebound."
            : "Element '\(ref)' is stale and matched \(matches.count) ambiguous candidates."
        throw CUError(.refStale, reason, hint: "Call get_app_state to refresh element references.")
    }

    private func ensureObserverLocked(for pid: pid_t) -> AXObserver? {
        if let existing = observersByPid[pid] {
            return existing
        }
        var observer: AXObserver?
        let err = AXObserverCreate(pid, axObserverCallback, &observer)
        guard err == .success, let created = observer else {
            return nil
        }
        observersByPid[pid] = created
        DispatchQueue.main.async {
            CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .defaultMode)
        }
        return created
    }

    private static func isElementAlive(_ element: AXUIElement) -> Bool {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &value)
        return err == .success && value != nil
    }
}
