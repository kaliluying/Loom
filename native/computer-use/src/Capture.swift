import AppKit
import CoreGraphics
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct ScreenshotMapping {
    let windowFrame: CGRect
    let imageWidth: Int
    let imageHeight: Int
    let scaleFactor: Double

    func toScreenPoint(x: Double, y: Double) -> CGPoint {
        let sx = imageWidth > 0 ? windowFrame.width / Double(imageWidth) : 1.0
        let sy = imageHeight > 0 ? windowFrame.height / Double(imageHeight) : 1.0
        return CGPoint(
            x: windowFrame.origin.x + x * sx,
            y: windowFrame.origin.y + y * sy
        )
    }

    func normalizedVisionRectToScreen(_ normRect: CGRect) -> CGRect {
        // Vision coordinates have origin at bottom-left of image.
        let x = windowFrame.origin.x + normRect.origin.x * windowFrame.width
        let y = windowFrame.origin.y + (1.0 - normRect.origin.y - normRect.size.height) * windowFrame.height
        let w = normRect.size.width * windowFrame.width
        let h = normRect.size.height * windowFrame.height
        return CGRect(x: x, y: y, width: w, height: h)
    }
}

struct CaptureResult {
    let payload: [String: AnyCodable]
    let cgImage: CGImage
    let mapping: ScreenshotMapping
}

final class CaptureService {
    private let lock = NSLock()
    private var inFlight = false
    private var mappingsByPid: [pid_t: ScreenshotMapping] = [:]
    private let captureQueue = DispatchQueue(label: "com.loom.computer-use.capture", qos: .userInitiated)
    private let timeoutSeconds: TimeInterval = 5.0

    static func isScreenLocked() -> Bool {
        guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
            return false
        }
        if let lockedBool = dict["CGSSessionScreenIsLocked"] as? Bool {
            return lockedBool
        }
        if let lockedNum = dict["CGSSessionScreenIsLocked"] as? NSNumber {
            return lockedNum.boolValue
        }
        return false
    }

    static func isScreenRecordingGranted() -> Bool {
        CGPreflightScreenCaptureAccess()
    }

    static func requestScreenRecording() -> Bool {
        CGRequestScreenCaptureAccess()
    }

    private func markCaptureFinished() {
        lock.lock()
        inFlight = false
        lock.unlock()
    }

    func latestMapping(for pid: pid_t) -> ScreenshotMapping? {
        lock.lock()
        defer { lock.unlock() }
        return mappingsByPid[pid]
    }

    private static func isUsableSCWindow(_ window: SCWindow) -> Bool {
        window.windowLayer == 0 && window.frame.width >= 80 && window.frame.height >= 80
    }

    private static func backingScaleFactor(for frame: CGRect) -> Double {
        let primaryHeight = NSScreen.screens.first?.frame.height ?? 0
        let cgConverted = CGRect(
            x: frame.origin.x,
            y: primaryHeight > 0 ? primaryHeight - frame.origin.y - frame.height : frame.origin.y,
            width: frame.width,
            height: frame.height
        )
        if let screen = NSScreen.screens.first(where: { $0.frame.intersects(cgConverted) }) {
            return max(1.0, min(2.0, Double(screen.backingScaleFactor)))
        }
        if let mainScale = NSScreen.main?.backingScaleFactor {
            return max(1.0, min(2.0, Double(mainScale)))
        }
        return 1.0
    }

    private static func captureSCWindow(_ scWindow: SCWindow) async throws -> CGImage {
        let filter = SCContentFilter(desktopIndependentWindow: scWindow)
        let config = SCStreamConfiguration()
        let baseScale = backingScaleFactor(for: scWindow.frame)
        let scale = scWindow.frame.width > 1600 ? 1.0 : baseScale
        config.width = max(1, Int((scWindow.frame.width * scale).rounded()))
        config.height = max(1, Int((scWindow.frame.height * scale).rounded()))
        config.showsCursor = false
        return try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
    }

    private static func bestFallbackSCWindow(
        in windows: [SCWindow],
        pid: pid_t,
        excluding triedWindowId: CGWindowID?
    ) -> SCWindow? {
        let candidates = windows.filter { win in
            win.owningApplication?.processID == pid
                && isUsableSCWindow(win)
                && win.windowID != triedWindowId
        }
        return candidates.max(by: { lhs, rhs in
            if lhs.isOnScreen != rhs.isOnScreen {
                return !lhs.isOnScreen && rhs.isOnScreen
            }
            let lArea = lhs.frame.width * lhs.frame.height
            let rArea = rhs.frame.width * rhs.frame.height
            return lArea < rArea
        })
    }

    func captureWindow(pid: pid_t, windowId: CGWindowID, windowFrame: CGRect?) throws -> CaptureResult {
        guard Self.isScreenRecordingGranted() else {
            throw CUError(
                .scNotGranted,
                "Screen Recording permission is not granted.",
                hint: "Grant Screen Recording access to Loom Computer Use in System Settings."
            )
        }
        guard !Self.isScreenLocked() else {
            throw CUError(
                .screenLocked,
                "macOS screen is locked; unlock the display to capture windows.",
                hint: "Unlock the macOS session and retry."
            )
        }

        // Circuit breaker against hung replayd calls.
        lock.lock()
        if inFlight {
            lock.unlock()
            throw CUError(.captureBusy, "Another window capture is currently in progress or stalled.", hint: "Retry shortly.")
        }
        inFlight = true
        lock.unlock()

        let semaphore = DispatchSemaphore(value: 0)
        var capturedImage: CGImage?
        var resolvedFrame = windowFrame ?? .zero
        var captureError: Error?

        captureQueue.async {
            Task {
                defer {
                    self.markCaptureFinished()
                    semaphore.signal()
                }
                do {
                    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
                    if content.displays.isEmpty {
                        throw CUError(
                            .screenLocked,
                            "macOS screen is locked or no active displays are available; unlock the display to capture windows.",
                            hint: "Unlock the macOS session and retry."
                        )
                    }
                    let primary = content.windows.first(where: { $0.windowID == windowId && Self.isUsableSCWindow($0) })
                        ?? Self.bestFallbackSCWindow(in: content.windows, pid: pid, excluding: nil)
                    guard let scWindow = primary else {
                        throw CUError(.elementNotFound, "Window id \(windowId) not found in ScreenCaptureKit shareable content.")
                    }
                    do {
                        resolvedFrame = scWindow.frame
                        capturedImage = try await Self.captureSCWindow(scWindow)
                    } catch {
                        // Retry once with the best alternative usable window for the same PID (e.g. when the requested window is off-screen / -3811).
                        if let fallback = Self.bestFallbackSCWindow(in: content.windows, pid: pid, excluding: scWindow.windowID) {
                            resolvedFrame = fallback.frame
                            capturedImage = try await Self.captureSCWindow(fallback)
                        } else {
                            throw error
                        }
                    }
                } catch {
                    captureError = error
                }
            }
        }

        let waitResult = semaphore.wait(timeout: .now() + timeoutSeconds)
        if waitResult == .timedOut {
            throw CUError(.captureBusy, "ScreenCaptureKit timed out waiting for replayd.", hint: "Window capture may be temporarily busy.")
        }
        if let err = captureError {
            if let cuErr = err as? CUError {
                throw cuErr
            }
            throw CUError(.internal, "ScreenCaptureKit failed: \(err.localizedDescription)")
        }
        guard let image = capturedImage else {
            throw CUError(.internal, "ScreenCaptureKit returned an empty image.")
        }

        let scaleFactor = resolvedFrame.width > 0 ? Double(image.width) / Double(resolvedFrame.width) : 1.0
        let mapping = ScreenshotMapping(
            windowFrame: resolvedFrame,
            imageWidth: image.width,
            imageHeight: image.height,
            scaleFactor: scaleFactor
        )

        lock.lock()
        mappingsByPid[pid] = mapping
        lock.unlock()

        let jpegData = try Self.encodeJPEG(image: image, quality: 0.72)
        let payload: [String: AnyCodable] = [
            "base64": AnyCodable(jpegData.base64EncodedString()),
            "mimeType": AnyCodable("image/jpeg"),
            "width": AnyCodable(image.width),
            "height": AnyCodable(image.height),
            "scaleFactor": AnyCodable(scaleFactor),
        ]
        return CaptureResult(payload: payload, cgImage: image, mapping: mapping)
    }

    private static func encodeJPEG(image: CGImage, quality: Double) throws -> Data {
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw CUError(.internal, "Failed to create JPEG image destination.")
        }
        let options = [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary
        CGImageDestinationAddImage(dest, image, options)
        guard CGImageDestinationFinalize(dest) else {
            throw CUError(.internal, "Failed to encode screenshot as JPEG.")
        }
        return data as Data
    }
}
