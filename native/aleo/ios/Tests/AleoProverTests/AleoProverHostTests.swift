import XCTest

@testable import AleoProver

/// Proves a real transfer on the device, with the messages that a page would send. Downloads 91 MB the first time.
final class AleoProverHostTests: XCTestCase {
    private static let mirror = URL(string: "https://s3.us-west-1.amazonaws.com/mainnet.parameters")!
    private let directory = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("aleo-setup-tests")
    private let answers = Answers()
    private var host: AleoProverHost!
    private var fixture: [String: Any]!

    override func setUpWithError() throws {
        // The build script of the tests copies it here.
        let url = try XCTUnwrap(Bundle.module.url(forResource: "Files/transfer", withExtension: "json"))
        fixture = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
        host = AleoProverHost(setupDirectory: directory, setupURL: Self.mirror) { [answers] in answers.add($1) }
    }

    override func tearDown() { host.reset() }

    private func send(_ session: String, _ id: Int, _ call: String, _ fields: [String: Any] = [:]) throws {
        let message = fields.merging(["session": session, "id": id, "call": call]) { $1 }
        host.receive(String(decoding: try JSONSerialization.data(withJSONObject: message), as: UTF8.self))
    }

    /// The answer to a call, after its progress.
    private func answer(_ session: String, _ id: Int) throws -> [String: Any] {
        while true {
            let answer = try XCTUnwrap(answers.next(within: 15 * 60), "No answer to call \(id)")
            XCTAssertEqual(answer["session"] as? String, session)
            XCTAssertEqual(answer["id"] as? Int, id)
            if answer["progress"] == nil { return answer }
        }
    }

    private func load(_ session: String) throws {
        try send(session, 0, "start", ["options": ["setupExponent": 19]])
        XCTAssertNotNil(try answer(session, 0)["result"])
        let keys = try XCTUnwrap(fixture["verifyingKeys"] as? [String: String])
        try send(session, 1, "load", ["programs": fixture["programs"]!, "verifyingKeys": Array(keys.values)])
        XCTAssertNotNil(try answer(session, 1)["result"])
    }

    private var proof: [String: Any] {
        let request = [
            "authorization": fixture["authorization"]!, "fee": fixture["fee"]!, "height": fixture["height"]!,
            "statePaths": fixture["paths"]!,
        ]
        return ["request": request]
    }

    func testProvesATransfer() throws {
        try load("a")
        for id in 2...3 {
            let start = Date()
            try send("a", id, "prove", proof)
            let answer = try answer("a", id)
            let text = try XCTUnwrap(answer["result"] as? String, "\(answer["error"] ?? "")")
            let transaction = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
            XCTAssertEqual((transaction["id"] as? String)?.hasPrefix("at1"), true)
            XCTAssertNotNil((transaction["fee"] as? [String: Any])?["proof"])
            print("proved in \(Date().timeIntervalSince(start)) s")
        }
    }

    func testANewSessionEndsTheOneBefore() throws {
        try load("a")
        try send("a", 2, "prove", proof)
        let progress = try XCTUnwrap(answers.next(within: 60)?["progress"] as? [String: Any])
        XCTAssertEqual(progress["stage"] as? String, "proving")
        Thread.sleep(forTimeInterval: 2)
        let start = Date()
        try send("b", 0, "start", ["options": ["setupExponent": 16]])
        // Nothing more is heard of the first, whose proof would take much longer than this.
        XCTAssertNotNil(try answer("b", 0)["result"])
        XCTAssertLessThan(Date().timeIntervalSince(start), 20)
    }

    func testRefusesWhatIsNotForPages() throws {
        try send("a", 0, "start", ["options": ["setupExponent": 16]])
        XCTAssertNotNil(try answer("a", 0)["result"])
        try send("a", 1, "start", ["options": ["setupExponent": 16]])
        XCTAssertEqual(try answer("a", 1)["error"] as? String, "The prover has already started")
        try send("a", 2, "add", ["name": "neg-powers-of-beta-15.usrs"])
        XCTAssertEqual(try answer("a", 2)["error"] as? String, "There is no call add")
        XCTAssertTrue(host.isCurrent("a"))
        host.reset()
        XCTAssertFalse(host.isCurrent("a"))
    }

    func testReplacesADamagedFile() throws {
        // Without files that only the other tests need.
        try? FileManager.default.removeItem(at: directory)
        try send("a", 0, "start", ["options": ["setupExponent": 16]])
        XCTAssertNotNil(try answer("a", 0)["result"])
        let file = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)[0]
        let damaged = Data(count: try Data(contentsOf: file).count)
        try damaged.write(to: file)
        try send("b", 0, "start", ["options": ["setupExponent": 16]])
        XCTAssertNotNil(try answer("b", 0)["result"])
        XCTAssertNotEqual(try Data(contentsOf: file), damaged)
    }
}

private final class Answers {
    private let lock = NSCondition()
    private var waiting: [[String: Any]] = []

    func add(_ text: String) {
        let answer = try! JSONSerialization.jsonObject(with: Data(text.utf8)) as! [String: Any]
        lock.withLock {
            waiting.append(answer)
            lock.signal()
        }
    }

    func next(within seconds: TimeInterval) -> [String: Any]? {
        let deadline = Date(timeIntervalSinceNow: seconds)
        lock.lock()
        defer { lock.unlock() }
        while waiting.isEmpty { if !lock.wait(until: deadline) { return nil } }
        return waiting.removeFirst()
    }
}
