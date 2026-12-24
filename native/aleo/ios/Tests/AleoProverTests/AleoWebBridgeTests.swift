import WebKit
import XCTest

@testable import AleoProver

/// Proves for a page that uses `@z-stack/aleo`, in a web view.
@MainActor
final class AleoWebBridgeTests: XCTestCase {
    private static let mirror = URL(string: "https://s3.us-west-1.amazonaws.com/mainnet.parameters")!
    private var webView: WKWebView!
    private var bridge: AleoWebBridge!

    /// Runs `script`, the body of an async function, on a page of `origin`, and returns its result.
    private func run(_ origin: String, _ script: String) async throws -> Any? {
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(Files(), forURLScheme: "wallet")
        webView = WKWebView(frame: .zero, configuration: configuration)
        bridge = AleoWebBridge(webView: webView, origin: URL(string: "wallet://test")!, setupURL: Self.mirror)
        let loaded = Loaded()
        webView.navigationDelegate = loaded
        webView.load(URLRequest(url: URL(string: "\(origin)/")!))
        await fulfillment(of: [loaded.expectation], timeout: 60)
        return try await webView.callAsyncJavaScript(script, contentWorld: .page)
    }

    func testProvesForThePage() async throws {
        let result = try await run(
            "wallet://test",
            """
            const app = aleo.findAleoNativeApp();
            const prover = aleo.createAleoNativeProver(app);
            const fixture = await (await fetch("/transfer.json")).json();
            const seen = new Set();
            await prover.warmUp({ onProgress: ({ stage }) => seen.add(stage) });
            await prover.load(fixture.programs, Object.values(fixture.verifyingKeys));
            const { authorization, fee, height, paths: statePaths } = fixture;
            const quote = await prover.quote(authorization, height);
            const transaction = await prover.prove({ authorization, fee, height, statePaths });
            prover.dispose();
            return {
              id: JSON.parse(transaction).id,
              threads: app.threads,
              microcredits: typeof quote.microcredits,
              downloading: seen.has("downloading"),
            };
            """)
        let answer = try XCTUnwrap(result as? [String: Any])
        XCTAssertEqual((answer["id"] as? String)?.hasPrefix("at1"), true)
        XCTAssertEqual(answer["threads"] as? Int, AleoProverHost.defaultThreads)
        XCTAssertEqual(answer["microcredits"] as? String, "bigint")
        XCTAssertEqual(answer["downloading"] as? Bool, true)
    }

    func testIgnoresOtherPages() async throws {
        let result = try await run("wallet://elsewhere", "return aleo.findAleoNativeApp() === null")
        XCTAssertEqual(result as? Bool, true)
    }
}

private final class Loaded: NSObject, WKNavigationDelegate {
    let expectation = XCTestExpectation(description: "The page is loaded")
    func webView(_: WKWebView, didFinish _: WKNavigation!) { expectation.fulfill() }
}

/// Serves the test's files to every origin.
private final class Files: NSObject, WKURLSchemeHandler {
    func webView(_: WKWebView, start task: WKURLSchemeTask) {
        let url = task.request.url!
        let name = url.lastPathComponent
        let page = Data(#"<!doctype html><script src="/prover.js"></script>"#.utf8)
        let types = ["prover.js": "text/javascript", "transfer.json": "application/json"]
        let file = types[name].flatMap { _ in Bundle.module.url(forResource: "Resources/\(name)", withExtension: nil) }
        let data = file.flatMap { try? Data(contentsOf: $0) } ?? page
        let headers = ["Content-Type": types[name] ?? "text/html", "Content-Length": "\(data.count)"]
        task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: headers)!)
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_: WKWebView, stop _: WKURLSchemeTask) {}
}
