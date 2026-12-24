import Foundation

/// Proves for the page in an app's web view, which uses `createAleoNativeProver` of `@z-stack/aleo`.
///
/// `receive` takes the page's messages, and `reply` gets a session's answers, on another thread. Connect them only to a page
/// that may prove. The prover never sees the key that spends.
public final class AleoProverHost {
    private final class Session {
        let id: String
        let cancellation = Cancellation()
        /// Used only on the host's queue, except to interrupt it.
        var engine: AleoEngine?
        init(id: String) { self.id = id }
    }

    /// More threads than this gain little and cost memory.
    private static let maxThreads = 16
    private static let progressInterval: TimeInterval = 0.1

    /// One per core.
    public static var defaultThreads: Int { min(max(ProcessInfo.processInfo.activeProcessorCount, 1), maxThreads) }

    private let directory: URL
    private let setup: SetupFiles
    private let threads: Int
    private let onActive: (Bool) -> Void
    private let reply: (_ session: String, _ answer: String) -> Void

    /// Runs the calls of all sessions in turn, so that there is never memory for two provers.
    private let queue = DispatchQueue(label: "aleo-prover", qos: .userInitiated)
    private let lock = NSLock()
    private var session: Session?

    /// - Parameters:
    ///   - setupDirectory: where to keep up to 91 MB of public files, such as in the app's caches directory
    ///   - setupURL: where to download them, which any mirror will do for: their hashes are built in
    ///   - onActive: whether a call is running, for example to keep the screen on
    public init(
        setupDirectory: URL,
        setupURL: URL,
        threads: Int = AleoProverHost.defaultThreads,
        onActive: @escaping (Bool) -> Void = { _ in },
        reply: @escaping (_ session: String, _ answer: String) -> Void
    ) {
        directory = setupDirectory
        setup = SetupFiles(directory: setupDirectory, url: setupURL)
        self.threads = threads
        self.onActive = onActive
        self.reply = reply
    }

    deinit { reset() }

    /// Ignores what is not a message of `createAleoNativeProver`.
    public func receive(_ message: String) {
        guard let call = try? JSONSerialization.jsonObject(with: Data(message.utf8)) as? [String: Any],
            let id = call["session"] as? String, let name = call["call"] as? String
        else { return }
        lock.withLock {
            if name == "close" {
                if session?.id == id { end() }
                return
            }
            if session?.id != id {
                end()
                session = Session(id: id)
            }
            let target = session!
            queue.async { [weak self] in self?.answer(target, name, call) }
        }
    }

    /// Whether a session goes on. Its answers must not reach the page that comes after its own.
    public func isCurrent(_ session: String) -> Bool { lock.withLock { self.session?.id == session } }

    /// Stops what is running and frees the prover's memory. The page's next call fails, and the one after starts anew.
    public func reset() {
        lock.withLock { end() }
    }

    private func end() {
        guard let ended = session else { return }
        session = nil
        ended.cancellation.cancel()
        queue.async { ended.engine = nil }
    }

    private func answer(_ session: Session, _ name: String, _ call: [String: Any]) {
        guard !session.cancellation.isCancelled, let id = call["id"] as? Int else { return }
        var answer: [String: Any] = ["session": session.id, "id": id]
        onActive(true)
        do {
            answer["result"] = try run(session, name, call)
        } catch {
            answer["error"] = error.localizedDescription
            answer["fatal"] = (error as? AleoProverError)?.fatal ?? false
        }
        onActive(false)
        send(answer, from: session)
    }

    private func run(_ session: Session, _ name: String, _ call: [String: Any]) throws -> Any {
        switch name {
        case "start":
            guard session.engine == nil else {
                throw AleoProverError(message: "The prover has already started", fatal: false)
            }
            let engine = try AleoEngine(setup: directory, threads: threads)
            session.engine = engine
            session.cancellation.set { engine.interrupt() }
            let started = try engine.call(["call": "start"])
            let options = call["options"] as? [String: Any]
            try load(session, engine, call, options?["setupExponent"])
            return started
        case "setup":
            try load(session, engine(session), call, call["setupExponent"])
            return NSNull()
        case "load", "quote", "prove", "prepare":
            let engine = try engine(session)
            if name == "prove" { report(["stage": "proving"], to: call, from: session) }
            return try engine.call(call)
        default:
            // The engine has more, which are not for pages.
            throw AleoProverError(message: "There is no call \(name)", fatal: false)
        }
    }

    private func engine(_ session: Session) throws -> AleoEngine {
        guard let engine = session.engine else {
            throw AleoProverError(message: "The prover has not started", fatal: true)
        }
        return engine
    }

    private func load(_ session: Session, _ engine: AleoEngine, _ call: [String: Any], _ exponent: Any?) throws {
        guard let exponent = exponent as? Int else {
            throw AleoProverError(message: "The size of the setup is missing", fatal: false)
        }
        defer { session.cancellation.set { engine.interrupt() } }
        var reported = Date.distantPast
        try setup.load(into: engine, exponent: exponent, cancellation: session.cancellation) { loaded, total in
            guard loaded == total || Date().timeIntervalSince(reported) > Self.progressInterval else { return }
            reported = Date()
            self.report(["stage": "downloading", "loadedBytes": loaded, "totalBytes": total], to: call, from: session)
        }
    }

    private func report(_ progress: [String: Any], to call: [String: Any], from session: Session) {
        send(["session": session.id, "id": call["id"]!, "progress": progress], from: session)
    }

    private func send(_ answer: [String: Any], from session: Session) {
        guard !session.cancellation.isCancelled,
            let data = try? JSONSerialization.data(withJSONObject: answer, options: .fragmentsAllowed)
        else { return }
        reply(session.id, String(decoding: data, as: UTF8.self))
    }
}
