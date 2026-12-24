import WebKit

/// Lets a page prove with this app: `findAleoNativeApp` of `@z-stack/aleo` finds the bridge there.
///
/// Create it before the web view loads anything, and call `reset` from `webView(_:didCommit:)`. Pages of other origins,
/// and frames, get no answers.
@MainActor
public final class AleoWebBridge: NSObject, WKScriptMessageHandler {
    /// Phones sold with 4 GB report less. A proof takes about 1.3 GB.
    private static let enoughBytes: UInt64 = 3_000_000_000
    private static let name = "aleoNativeProver"

    private weak var webView: WKWebView?
    private let origin: URL
    private var host: AleoProverHost!

    /// - Parameters:
    ///   - origin: the only one whose page may prove, such as `https://wallet.example`
    ///   - onActive: whether a call is running, on the main thread, for example to keep the screen on
    public init(
        webView: WKWebView,
        origin: URL,
        setupURL: URL,
        threads: Int = AleoProverHost.defaultThreads,
        onActive: @escaping @MainActor (Bool) -> Void = { _ in }
    ) {
        self.webView = webView
        self.origin = origin
        super.init()
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        host = AleoProverHost(
            setupDirectory: caches.appendingPathComponent("aleo-setup"),
            setupURL: setupURL,
            threads: threads,
            onActive: { active in DispatchQueue.main.async { onActive(active) } },
            reply: { [weak self] session, answer in DispatchQueue.main.async { self?.send(answer, of: session) } }
        )
        let lowMemory = ProcessInfo.processInfo.physicalMemory < Self.enoughBytes
        // The object that Android adds by itself.
        let script = """
            if (location.protocol === "\(origin.scheme!):" && location.host === "\(origin.hostAndPort)") {
              const handler = webkit.messageHandlers.\(Self.name);
              window.\(Self.name) = { onmessage: null, postMessage: (text) => handler.postMessage(text) };
              window.\(Self.name)Info = { protocol: 1, threads: \(threads), lowMemory: \(lowMemory) };
            }
            """
        let controller = webView.configuration.userContentController
        controller.addUserScript(
            WKUserScript(source: "(() => { \(script) })();", injectionTime: .atDocumentStart, forMainFrameOnly: true))
        controller.add(WeakHandler(self), name: Self.name)
    }

    /// Ends the proofs of the page that was there before.
    public func reset() { host.reset() }

    public func userContentController(_: WKUserContentController, didReceive message: WKScriptMessage) {
        let sender = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, sender.protocol == origin.scheme, sender.host == origin.host,
            // 0 stands for the scheme's own port.
            sender.port == origin.port ?? 0, let text = message.body as? String
        else { return }
        host.receive(text)
    }

    /// `reset` runs on the main thread too, so that no answer reaches a later page.
    private func send(_ answer: String, of session: String) {
        guard host.isCurrent(session), let webView, let url = webView.url, url.scheme == origin.scheme, url.hostAndPort == origin.hostAndPort
        else { return }
        webView.callAsyncJavaScript(
            "window.\(Self.name)?.onmessage?.({ data });", arguments: ["data": answer], in: nil, in: .page)
    }
}

/// A web view's configuration holds on to its handlers.
private final class WeakHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) { self.target = target }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(controller, didReceive: message)
    }
}

extension URL {
    fileprivate var hostAndPort: String { port.map { "\(host ?? ""):\($0)" } ?? host ?? "" }
}
