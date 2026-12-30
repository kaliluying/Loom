import CoreGraphics
import Foundation
import Vision

enum VisualIndex {
    /// Runs Vision OCR as a fallback when the AX tree is empty or very sparse.
    static func indexText(
        in image: CGImage,
        pid: pid_t,
        mapping: ScreenshotMapping,
        store: ElementStore,
        maxItems: Int = 120
    ) -> [[String: AnyCodable]] {
        store.resetVisualRefs(for: pid)

        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false

        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return []
        }

        guard let observations = request.results, !observations.isEmpty else {
            return []
        }

        var refs: [[String: AnyCodable]] = []
        for obs in observations.prefix(maxItems) {
            guard let candidate = obs.topCandidates(1).first else { continue }
            let text = candidate.string.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { continue }
            let frame = mapping.normalizedVisionRectToScreen(obs.boundingBox)
            let entry = store.registerVisual(pid: pid, text: text, frame: frame)
            refs.append([
                "ref": AnyCodable(entry.ref),
                "text": AnyCodable(entry.text),
                "frame": AnyCodable(rectDict(entry.frame)),
            ])
        }
        return refs
    }
}
