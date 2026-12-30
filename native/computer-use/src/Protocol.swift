import CoreGraphics
import Foundation

enum CUProtocol {
    static let version = "0.1.0"
    static let bundleId = "com.loom.computer-use"
}

enum CUErrorCode: String, Codable {
    case invalidArg = "invalid_arg"
    case axNotGranted = "ax_not_granted"
    case scNotGranted = "sc_not_granted"
    case forbiddenTarget = "forbidden_target"
    case appNotFound = "app_not_found"
    case elementNotFound = "element_not_found"
    case refStale = "ref_stale"
    case actionUnsupported = "action_unsupported"
    case captureBusy = "capture_busy"
    case screenLocked = "screen_locked"
    case unsupportedPlatform = "unsupported_platform"
    case `internal` = "internal"
}

struct CUError: Error {
    let code: CUErrorCode
    let message: String
    let hint: String?

    init(_ code: CUErrorCode, _ message: String, hint: String? = nil) {
        self.code = code
        self.message = message
        self.hint = hint
    }

    var payload: WireErrorPayload {
        WireErrorPayload(code: code.rawValue, message: message, hint: hint)
    }
}

struct WireErrorPayload: Codable {
    let code: String
    let message: String
    let hint: String?
}

struct WireRequest: Codable {
    let id: String
    let cmd: String
    let args: [String: AnyCodable]?
}

struct WireResponse: Codable {
    let id: String
    let ok: Bool
    let data: [String: AnyCodable]?
    let error: WireErrorPayload?

    static func success(id: String, data: [String: AnyCodable]) -> WireResponse {
        WireResponse(id: id, ok: true, data: data, error: nil)
    }

    static func failure(id: String, error: CUError) -> WireResponse {
        WireResponse(id: id, ok: false, data: nil, error: error.payload)
    }

    static func failure(id: String, code: CUErrorCode, message: String, hint: String? = nil) -> WireResponse {
        WireResponse(id: id, ok: false, data: nil, error: WireErrorPayload(code: code.rawValue, message: message, hint: hint))
    }
}

struct AnyCodable: Codable {
    let value: Any

    init(_ value: Any?) {
        if let v = value {
            self.value = v
        } else {
            self.value = NSNull()
        }
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            value = NSNull()
        } else if let bool = try? container.decode(Bool.self) {
            value = bool
        } else if let int = try? container.decode(Int64.self) {
            value = int
        } else if let double = try? container.decode(Double.self) {
            value = double
        } else if let string = try? container.decode(String.self) {
            value = string
        } else if let array = try? container.decode([AnyCodable].self) {
            value = array.map { $0.value }
        } else if let dict = try? container.decode([String: AnyCodable].self) {
            value = dict.mapValues { $0.value }
        } else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unsupported JSON value")
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch value {
        case is NSNull:
            try container.encodeNil()
        case let bool as Bool:
            try container.encode(bool)
        case let int as Int:
            try container.encode(int)
        case let int64 as Int64:
            try container.encode(int64)
        case let uint32 as UInt32:
            try container.encode(Int64(uint32))
        case let pid as pid_t:
            try container.encode(Int64(pid))
        case let double as Double:
            if double.isFinite {
                try container.encode(double)
            } else {
                try container.encodeNil()
            }
        case let cgFloat as CGFloat:
            let d = Double(cgFloat)
            if d.isFinite {
                try container.encode(d)
            } else {
                try container.encodeNil()
            }
        case let float as Float:
            let d = Double(float)
            if d.isFinite {
                try container.encode(d)
            } else {
                try container.encodeNil()
            }
        case let string as String:
            try container.encode(string)
        case let array as [AnyCodable]:
            try container.encode(array)
        case let array as [Any]:
            try container.encode(array.map { AnyCodable($0) })
        case let dict as [String: AnyCodable]:
            try container.encode(dict)
        case let dict as [String: Any]:
            try container.encode(dict.mapValues { AnyCodable($0) })
        default:
            try container.encode(String(describing: value))
        }
    }

    var stringValue: String? {
        value as? String
    }

    var boolValue: Bool? {
        value as? Bool
    }

    var intValue: Int? {
        if let v = value as? Int { return v }
        if let v = value as? Int32 { return Int(v) }
        if let v = value as? Int64 { return Int(exactly: v) }
        if let v = value as? UInt32 { return Int(v) }
        if let v = value as? CGFloat {
            let d = Double(v)
            if d.isFinite, d.rounded() == d { return Int(exactly: d) }
        }
        if let v = value as? Double, v.isFinite, v.rounded() == v { return Int(exactly: v) }
        return nil
    }

    var doubleValue: Double? {
        if let v = value as? Double { return v.isFinite ? v : nil }
        if let v = value as? CGFloat {
            let d = Double(v)
            return d.isFinite ? d : nil
        }
        if let v = value as? Float {
            let d = Double(v)
            return d.isFinite ? d : nil
        }
        if let v = value as? Int { return Double(v) }
        if let v = value as? Int32 { return Double(v) }
        if let v = value as? Int64 { return Double(v) }
        if let v = value as? UInt32 { return Double(v) }
        return nil
    }
}

extension Optional where Wrapped == [String: AnyCodable] {
    func string(_ key: String) -> String? {
        self?[key]?.stringValue
    }

    func bool(_ key: String) -> Bool? {
        self?[key]?.boolValue
    }

    func int(_ key: String) -> Int? {
        self?[key]?.intValue
    }

    func double(_ key: String) -> Double? {
        self?[key]?.doubleValue
    }

    func pid(_ key: String) -> pid_t? {
        guard let v = self?[key]?.intValue, v > 0 else { return nil }
        return pid_t(v)
    }
}

enum JSONCodec {
    static func decodeRequest(_ line: String) throws -> WireRequest {
        guard let data = line.data(using: .utf8) else {
            throw CUError(.invalidArg, "Request line is not valid UTF-8")
        }
        return try JSONDecoder().decode(WireRequest.self, from: data)
    }

    static func encodeResponse(_ response: WireResponse) -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes]
        if let encoded = try? encoder.encode(response) {
            var out = encoded
            out.append(0x0A) // newline
            return out
        }
        let fallback = #"{"id":"unknown","ok":false,"error":{"code":"internal","message":"Failed to encode response"}}"# + "\n"
        return Data(fallback.utf8)
    }
}

func rectDict(_ rect: CGRect) -> [String: AnyCodable] {
    [
        "x": AnyCodable(Double(rect.origin.x.rounded())),
        "y": AnyCodable(Double(rect.origin.y.rounded())),
        "width": AnyCodable(Double(rect.size.width.rounded())),
        "height": AnyCodable(Double(rect.size.height.rounded())),
    ]
}
