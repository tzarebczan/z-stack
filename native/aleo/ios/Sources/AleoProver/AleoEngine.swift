import AleoProverFFI
import Foundation

/// A call that the prover refused. After a `fatal` error it answers nothing else.
public struct AleoProverError: LocalizedError {
    public let message: String
    public let fatal: Bool
    public var errorDescription: String? { message }
}

/// Proves transactions. Calls block and run one at a time. Only `interrupt` may come from another thread meanwhile.
final class AleoEngine {
    private let engine: OpaquePointer

    init(setup: URL, threads: Int) throws {
        guard let engine = aleo_prover_open(setup.path, UInt32(threads)) else {
            throw AleoProverError(message: "The prover's threads did not start", fatal: true)
        }
        self.engine = engine
    }

    // Whoever makes a call or interrupts one holds a reference, so none is running.
    deinit { aleo_prover_close(engine) }

    /// Returns `result`, which is `NSNull` for calls without one.
    func call(_ message: [String: Any]) throws -> Any {
        let text = String(decoding: try JSONSerialization.data(withJSONObject: message), as: UTF8.self)
        let answer = aleo_prover_call(engine, text)!
        defer { aleo_prover_free_text(answer) }
        let data = Data(bytesNoCopy: answer, count: strlen(answer), deallocator: .none)
        let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] ?? [:]
        if let error = json["error"] as? String {
            throw AleoProverError(message: error, fatal: json["fatal"] as? Bool ?? false)
        }
        return json["result"] ?? NSNull()
    }

    func missing(_ exponent: Int) throws -> [SetupFile] {
        let files = try call(["call": "missing", "setupExponent": exponent]) as? [[String: Any]] ?? []
        return files.map { SetupFile(name: $0["name"] as! String, size: ($0["size"] as! NSNumber).int64Value) }
    }

    /// Checks a file and loads it. One that is wrong is deleted.
    func add(_ file: SetupFile) throws {
        _ = try call(["call": "add", "name": file.name])
    }

    func interrupt() { aleo_prover_interrupt(engine) }
}
