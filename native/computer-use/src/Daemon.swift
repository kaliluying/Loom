import AppKit
import Darwin
import Foundation

final class Daemon {
    private let socketPath: String
    private let idleTimeoutSec: TimeInterval
    private let startTime = Date()
    private let elementStore = ElementStore()
    private let captureService = CaptureService()
    private lazy var eventDispatch = EventDispatch(elementStore: elementStore, captureService: captureService)

    private var serverFD: Int32 = -1
    private var socketInode: ino_t = 0
    private let acceptQueue = DispatchQueue(label: "com.loom.computer-use.accept", qos: .utility)
    private let handleQueue = DispatchQueue(label: "com.loom.computer-use.handle", qos: .userInitiated, attributes: .concurrent)

    private let stateLock = NSLock()
    private var lastActivity = Date()
    private var isStopping = false
    private var idleTimer: DispatchSourceTimer?
    private var sigtermSource: DispatchSourceSignal?
    private var sigintSource: DispatchSourceSignal?

    init(socketPath: String, idleTimeoutSec: TimeInterval) {
        self.socketPath = socketPath
        self.idleTimeoutSec = max(10, idleTimeoutSec)
    }

    func run() -> Int32 {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)

        do {
            try setupSocket()
        } catch {
            fputs("[LoomComputerUse] Socket setup failed: \(error)\n", stderr)
            return 1
        }

        setupSignalHandlers()
        setupIdleTimer()

        acceptQueue.async { [weak self] in
            self?.acceptLoop()
        }

        app.run()
        cleanupSocket()
        return 0
    }

    private func setupSocket() throws {
        let dir = (socketPath as NSString).deletingLastPathComponent
        if !dir.isEmpty {
            try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        }
        unlink(socketPath)

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw CUError(.internal, "socket() failed with errno \(errno)")
        }

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let maxLen = MemoryLayout.size(ofValue: addr.sun_path)
        let pathBytes = Array(socketPath.utf8CString)
        guard pathBytes.count <= maxLen else {
            close(fd)
            throw CUError(.invalidArg, "Socket path exceeds Unix domain socket limit (\(maxLen - 1) bytes): \(socketPath)")
        }

        withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            let raw = UnsafeMutableRawPointer(ptr).assumingMemoryBound(to: CChar.self)
            raw.initialize(repeating: 0, count: maxLen)
            pathBytes.withUnsafeBufferPointer { src in
                if let base = src.baseAddress {
                    memcpy(raw, base, pathBytes.count)
                }
            }
        }

        let bindRes = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                Darwin.bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bindRes == 0 else {
            let err = errno
            close(fd)
            throw CUError(.internal, "bind(\(socketPath)) failed with errno \(err)")
        }

        // Restrict socket permissions strictly to the current user (0600).
        if chmod(socketPath, 0o600) != 0 {
            let err = errno
            close(fd)
            unlink(socketPath)
            throw CUError(.internal, "chmod(0600, \(socketPath)) failed with errno \(err)")
        }

        guard listen(fd, 16) == 0 else {
            let err = errno
            close(fd)
            unlink(socketPath)
            throw CUError(.internal, "listen() failed with errno \(err)")
        }

        var st = stat()
        if stat(socketPath, &st) == 0 {
            stateLock.lock()
            socketInode = st.st_ino
            stateLock.unlock()
        }

        serverFD = fd
    }

    private func setupSignalHandlers() {
        signal(SIGTERM, SIG_IGN)
        signal(SIGINT, SIG_IGN)
        signal(SIGPIPE, SIG_IGN)

        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in
            self?.stop()
        }
        term.resume()
        sigtermSource = term

        let intr = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        intr.setEventHandler { [weak self] in
            self?.stop()
        }
        intr.resume()
        sigintSource = intr
    }

    private func setupIdleTimer() {
        let timer = DispatchSource.makeTimerSource(queue: .main)
        let interval = min(15.0, max(1.0, idleTimeoutSec / 4.0))
        timer.schedule(deadline: .now() + interval, repeating: interval)
        timer.setEventHandler { [weak self] in
            guard let self = self else { return }
            self.stateLock.lock()
            let idle = Date().timeIntervalSince(self.lastActivity)
            let stopping = self.isStopping
            self.stateLock.unlock()
            if !stopping && idle >= self.idleTimeoutSec {
                self.stop()
            }
        }
        timer.resume()
        idleTimer = timer
    }

    private func touchActivity() {
        stateLock.lock()
        lastActivity = Date()
        stateLock.unlock()
    }

    private func acceptLoop() {
        while true {
            stateLock.lock()
            let stopping = isStopping
            let fd = serverFD
            stateLock.unlock()
            if stopping || fd < 0 { break }

            var clientAddr = sockaddr_un()
            var clientLen = socklen_t(MemoryLayout<sockaddr_un>.size)
            let clientFD = withUnsafeMutablePointer(to: &clientAddr) { ptr -> Int32 in
                ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                    accept(fd, sockPtr, &clientLen)
                }
            }
            if clientFD < 0 {
                if errno == EINTR { continue }
                break
            }

            touchActivity()
            handleQueue.async { [weak self] in
                self?.serveClient(fd: clientFD)
            }
        }
    }

    private func serveClient(fd: Int32) {
        defer { close(fd) }
        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 4096)

        while true {
            let n = read(fd, &chunk, chunk.count)
            if n <= 0 { break }
            buffer.append(contentsOf: chunk[0..<n])

            while let newlineIdx = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer[buffer.startIndex..<newlineIdx]
                buffer.removeSubrange(buffer.startIndex...newlineIdx)
                guard !lineData.isEmpty else { continue }
                guard let line = String(data: lineData, encoding: .utf8) else {
                    writeAll(fd: fd, data: JSONCodec.encodeResponse(.failure(id: "unknown", code: .invalidArg, message: "Invalid UTF-8 request")))
                    continue
                }
                touchActivity()
                let (response, shouldStop) = handleLine(line)
                if shouldStop {
                    // Close listening socket and unlink our own inode before sending
                    // the shutdown ack so a reconnecting client cannot hit the dying daemon.
                    closeListenerAndCleanupSocket()
                }
                writeAll(fd: fd, data: JSONCodec.encodeResponse(response))
                if shouldStop {
                    terminateApp()
                    return
                }
            }
        }
    }

    private func writeAll(fd: Int32, data: Data) {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var total = 0
            while total < raw.count {
                let written = write(fd, base.advanced(by: total), raw.count - total)
                if written <= 0 {
                    if written < 0 && errno == EINTR { continue }
                    break
                }
                total += written
            }
        }
    }

    private func handleLine(_ line: String) -> (WireResponse, Bool) {
        let req: WireRequest
        do {
            req = try JSONCodec.decodeRequest(line)
        } catch {
            return (.failure(id: "unknown", code: .invalidArg, message: "Malformed JSON request: \(error.localizedDescription)"), false)
        }

        if req.cmd == "shutdown" {
            return (.success(id: req.id, data: ["stopping": AnyCodable(true)]), true)
        }

        do {
            let data = try dispatchCommand(cmd: req.cmd, args: req.args)
            return (.success(id: req.id, data: data), false)
        } catch let err as CUError {
            return (.failure(id: req.id, error: err), false)
        } catch {
            return (.failure(id: req.id, code: .internal, message: error.localizedDescription), false)
        }
    }

    private func dispatchCommand(cmd: String, args: [String: AnyCodable]?) throws -> [String: AnyCodable] {
        switch cmd {
        case "ping":
            let binaryPath = Bundle.main.executablePath ?? CommandLine.arguments.first ?? ""
            return [
                "version": AnyCodable(CUProtocol.version),
                "pid": AnyCodable(getpid()),
                "uptimeSec": AnyCodable(max(0, Date().timeIntervalSince(startTime))),
                "binaryPath": AnyCodable(binaryPath),
            ]

        case "permissions":
            let binaryPath = Bundle.main.executablePath ?? CommandLine.arguments.first
            return [
                "supported": AnyCodable(true),
                "accessibility": AnyCodable(AXBridge.isAccessibilityGranted(prompt: false)),
                "screenRecording": AnyCodable(CaptureService.isScreenRecordingGranted()),
                "helperPath": AnyCodable(binaryPath),
            ]

        case "grant":
            let ax = AXBridge.isAccessibilityGranted(prompt: true)
            let sc = CaptureService.requestScreenRecording()
            let shouldOpenSettings = args.bool("openSettings") ?? false
            var openedSettings = false
            var settingsPane: String? = nil
            if shouldOpenSettings && (!ax || !sc) {
                let pane = !ax ? "accessibility" : "screenRecording"
                let urlString = !ax
                    ? "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
                    : "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
                if let url = URL(string: urlString) {
                    if Thread.isMainThread {
                        openedSettings = NSWorkspace.shared.open(url)
                    } else {
                        openedSettings = DispatchQueue.main.sync {
                            NSWorkspace.shared.open(url)
                        }
                    }
                    if openedSettings {
                        settingsPane = pane
                    }
                }
            }
            var data: [String: AnyCodable] = [
                "prompted": AnyCodable(true),
                "accessibility": AnyCodable(ax),
                "screenRecording": AnyCodable(sc),
                "openedSettings": AnyCodable(openedSettings),
            ]
            if let settingsPane = settingsPane {
                data["settingsPane"] = AnyCodable(settingsPane)
            }
            return data

        case "list_apps":
            return ["apps": AnyCodable(AXBridge.listApps())]

        case "launch_app":
            guard let bundleId = args.string("bundleId"), !bundleId.isEmpty else {
                throw CUError(.invalidArg, "'bundleId' is required.")
            }
            return try AXBridge.launchApp(bundleId: bundleId)

        case "get_app_state":
            return try handleGetAppState(args: args)

        case "click":
            var res = try eventDispatch.click(args: args, isSecondary: false)
            attachBestEffortScreenshot(to: &res, appDict: res["app"], includeScreenshot: args.bool("includeScreenshot") ?? true)
            return res

        case "secondary_click":
            var res = try eventDispatch.click(args: args, isSecondary: true)
            attachBestEffortScreenshot(to: &res, appDict: res["app"], includeScreenshot: args.bool("includeScreenshot") ?? true)
            return res

        case "type_text":
            var res = try eventDispatch.typeText(args: args)
            attachBestEffortScreenshot(to: &res, appDict: res["app"], includeScreenshot: args.bool("includeScreenshot") ?? true)
            return res

        case "press_key":
            var res = try eventDispatch.pressKey(args: args)
            attachBestEffortScreenshot(to: &res, appDict: res["app"], includeScreenshot: args.bool("includeScreenshot") ?? true)
            return res

        case "set_value":
            var res = try eventDispatch.setValue(args: args)
            attachBestEffortScreenshot(to: &res, appDict: res["app"], includeScreenshot: args.bool("includeScreenshot") ?? true)
            return res

        case "scroll":
            var res = try eventDispatch.scroll(args: args)
            attachBestEffortScreenshot(to: &res, appDict: res["app"], includeScreenshot: args.bool("includeScreenshot") ?? true)
            return res

        case "drag":
            var res = try eventDispatch.drag(args: args)
            attachBestEffortScreenshot(to: &res, appDict: res["app"], includeScreenshot: args.bool("includeScreenshot") ?? true)
            return res

        default:
            throw CUError(.invalidArg, "Unknown command '\(cmd)'.")
        }
    }

    private func handleGetAppState(args: [String: AnyCodable]?) throws -> [String: AnyCodable] {
        let app = try AXBridge.resolveTargetApp(bundleId: args.string("bundleId"), pid: args.pid("pid"))
        let pid = app.processIdentifier
        let includeScreenshot = args.bool("includeScreenshot") ?? true
        let includeOcr = args.bool("includeOcr") ?? false

        let win = AXBridge.primaryWindow(for: pid)
        var appInfo: [String: AnyCodable] = [
            "name": AnyCodable(app.localizedName ?? ""),
            "bundleId": AnyCodable(app.bundleIdentifier),
            "pid": AnyCodable(pid),
            "windowId": AnyCodable(win.windowId.map { Int($0) }),
            "windowTitle": AnyCodable(win.title),
        ]
        if let frame = win.frame {
            appInfo["frame"] = AnyCodable(rectDict(frame))
        }

        let elements: [[String: AnyCodable]]
        if AXBridge.isAccessibilityGranted(prompt: false) {
            elements = AXBridge.walkElements(appPid: pid, window: win.element, store: elementStore)
        } else {
            elements = []
        }

        var response: [String: AnyCodable] = [
            "app": AnyCodable(appInfo),
            "elements": AnyCodable(elements),
            "visualRefs": AnyCodable([[String: AnyCodable]]()),
        ]

        let wantsCapture = (includeScreenshot || includeOcr || elements.count <= 2)
        if wantsCapture, CaptureService.isScreenRecordingGranted(), let wid = win.windowId {
            do {
                let capture = try captureService.captureWindow(pid: pid, windowId: wid, windowFrame: win.frame)
                if includeScreenshot {
                    response["screenshot"] = AnyCodable(capture.payload)
                }
                if includeOcr || elements.count <= 2 {
                    let visualRefs = VisualIndex.indexText(
                        in: capture.cgImage,
                        pid: pid,
                        mapping: capture.mapping,
                        store: elementStore
                    )
                    response["visualRefs"] = AnyCodable(visualRefs)
                }
            } catch let err as CUError {
                response["screenshotError"] = AnyCodable(screenshotErrorDict(code: err.code.rawValue, message: err.message))
            } catch {
                response["screenshotError"] = AnyCodable(screenshotErrorDict(code: CUErrorCode.internal.rawValue, message: error.localizedDescription))
            }
        }

        return response
    }

    private func screenshotErrorDict(code: String, message: String) -> [String: AnyCodable] {
        [
            "code": AnyCodable(code),
            "message": AnyCodable(message),
        ]
    }

    private func attachBestEffortScreenshot(
        to result: inout [String: AnyCodable],
        appDict: AnyCodable?,
        includeScreenshot: Bool
    ) {
        guard includeScreenshot,
              CaptureService.isScreenRecordingGranted(),
              let dict = appDict?.value as? [String: AnyCodable],
              let pidVal = dict["pid"]?.intValue else {
            return
        }
        let pid = pid_t(pidVal)
        let win = AXBridge.primaryWindow(for: pid)
        guard let wid = win.windowId else { return }
        do {
            let capture = try captureService.captureWindow(pid: pid, windowId: wid, windowFrame: win.frame)
            result["screenshot"] = AnyCodable(capture.payload)
        } catch let err as CUError {
            result["screenshotError"] = AnyCodable(screenshotErrorDict(code: err.code.rawValue, message: err.message))
        } catch {
            result["screenshotError"] = AnyCodable(screenshotErrorDict(code: CUErrorCode.internal.rawValue, message: error.localizedDescription))
        }
    }

    private func closeListenerAndCleanupSocket() {
        stateLock.lock()
        let fd = serverFD
        serverFD = -1
        stateLock.unlock()

        if fd >= 0 {
            close(fd)
        }
        cleanupSocket()
    }

    private func terminateApp() {
        stateLock.lock()
        if isStopping {
            stateLock.unlock()
            return
        }
        isStopping = true
        stateLock.unlock()

        DispatchQueue.main.async {
            NSApplication.shared.terminate(nil)
        }
    }

    private func stop() {
        closeListenerAndCleanupSocket()
        terminateApp()
    }

    private func cleanupSocket() {
        stateLock.lock()
        let expectedInode = socketInode
        socketInode = 0
        stateLock.unlock()

        guard expectedInode != 0 else { return }
        var st = stat()
        if stat(socketPath, &st) == 0 && st.st_ino == expectedInode {
            unlink(socketPath)
        }
    }
}
