import Foundation

struct SetupFile {
    let name: String
    let size: Int64
}

/// Aleo's public setup files, kept in `directory`. The prover checks what is in them.
struct SetupFiles {
    let directory: URL
    let url: URL

    private static let attempts = 4

    /// Loads what `engine` needs for circuits up to a size, and downloads it first where it has to.
    func load(
        into engine: AleoEngine,
        exponent: Int,
        cancellation: Cancellation,
        onProgress: @escaping (Int64, Int64) -> Void
    ) throws {
        let files = try engine.missing(exponent)
        let total = files.reduce(0) { $0 + $1.size }
        var loaded: Int64 = 0
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for file in files {
            let target = directory.appendingPathComponent(file.name)
            let before = loaded
            let fetch = { try download(file, to: target, cancellation) { onProgress(before + $0, total) } }
            let size = try? FileManager.default.attributesOfItem(atPath: target.path)[.size] as? NSNumber
            let cached = size?.int64Value == file.size
            if !cached { try fetch() }
            do {
                try engine.add(file)
            } catch let error as AleoProverError where cached && !error.fatal {
                // It was damaged on the disk, and is deleted by now.
                try fetch()
                try engine.add(file)
            }
            loaded += file.size
            onProgress(loaded, total)
        }
    }

    private func download(
        _ file: SetupFile, to target: URL, _ cancellation: Cancellation, _ onProgress: @escaping (Int64) -> Void
    ) throws {
        for attempt in 1... {
            do {
                let download = Download(size: file.size, onProgress: onProgress)
                try download.run(url.appendingPathComponent(file.name), to: target, cancellation)
                return
            } catch {
                let refused = (error as? DownloadError)?.temporary == false
                if cancellation.isCancelled || refused || attempt == Self.attempts { throw error }
            }
            Thread.sleep(forTimeInterval: pow(2, Double(attempt)))
        }
    }
}

struct DownloadError: LocalizedError {
    let message: String
    var temporary = true
    var errorDescription: String? { message }
}

/// Ends what is registered with it.
final class Cancellation {
    private let lock = NSLock()
    private var cancelled = false
    private var action: (() -> Void)?

    var isCancelled: Bool { lock.withLock { cancelled } }

    func cancel() {
        let action = lock.withLock {
            cancelled = true
            return self.action
        }
        action?()
    }

    /// Runs `action` once cancelled, which may be at once, until it is replaced.
    func set(_ action: (() -> Void)?) {
        let late = lock.withLock {
            self.action = action
            return cancelled
        }
        if late { action?() }
    }
}

/// One download, which blocks the thread that runs it.
private final class Download: NSObject, URLSessionDownloadDelegate {
    private let size: Int64
    private let onProgress: (Int64) -> Void
    private let done = DispatchSemaphore(value: 0)
    private var target: URL!
    private var failure: Error?

    init(size: Int64, onProgress: @escaping (Int64) -> Void) {
        self.size = size
        self.onProgress = onProgress
    }

    func run(_ url: URL, to target: URL, _ cancellation: Cancellation) throws {
        self.target = target
        let configuration = URLSessionConfiguration.ephemeral
        // Without news for this long, it is started again.
        configuration.timeoutIntervalForRequest = 20
        // For one file, of up to 25 MB.
        configuration.timeoutIntervalForResource = 600
        configuration.urlCache = nil
        let session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
        let task = session.downloadTask(with: url)
        cancellation.set { task.cancel() }
        defer {
            cancellation.set(nil)
            session.finishTasksAndInvalidate()
        }
        task.resume()
        done.wait()
        if let failure { throw failure }
    }

    func urlSession(
        _: URLSession, downloadTask task: URLSessionDownloadTask, didWriteData _: Int64, totalBytesWritten written: Int64,
        totalBytesExpectedToWrite _: Int64
    ) {
        // The answer says what went wrong. It need not arrive in full.
        guard check(task) else { return task.cancel() }
        if written > size {
            failure = DownloadError(message: "A proving key file has the wrong size", temporary: false)
            return task.cancel()
        }
        onProgress(written)
    }

    func urlSession(_: URLSession, downloadTask task: URLSessionDownloadTask, didFinishDownloadingTo file: URL) {
        guard check(task) else { return }
        // The file is gone once this returns.
        do {
            let written = try FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber
            guard written?.int64Value == size else {
                throw DownloadError(message: "A proving key file is incomplete")
            }
            try? FileManager.default.removeItem(at: target)
            try FileManager.default.moveItem(at: file, to: target)
        } catch {
            failure = error
        }
    }

    private func check(_ task: URLSessionTask) -> Bool {
        let status = (task.response as? HTTPURLResponse)?.statusCode ?? 0
        if status == 200 { return true }
        let temporary = status >= 500 || status == 429 || status == 408
        failure = DownloadError(message: "Proving keys are unavailable (HTTP \(status))", temporary: temporary)
        return false
    }

    func urlSession(_: URLSession, task _: URLSessionTask, didCompleteWithError error: Error?) {
        failure = failure ?? error
        done.signal()
    }
}
