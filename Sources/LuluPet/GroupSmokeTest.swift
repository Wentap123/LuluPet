import AppKit
import LuluCore
import LuluSync

/// Opt-in native integration test, using the real GroupModel, HTTP service and original sprite views.
/// It operates only on a freshly created test room and renders only this application's own NSViews.
@MainActor
enum GroupSmokeTest {
    struct Failure: LocalizedError { let errorDescription: String? }
    static func require(_ condition: Bool, _ reason: String) throws {
        guard condition else { throw Failure(errorDescription: reason) }
    }
    static func until(_ reason: String, _ check: () -> Bool) async throws {
        for _ in 0..<100 {
            if check() { return }
            try await Task.sleep(for: .milliseconds(200))
        }
        throw Failure(errorDescription: "Timed out: \(reason)")
    }
    static func render(_ view: NSView?, to url: URL) throws {
        guard let view, view.bounds.width > 0, view.bounds.height > 0,
              let bitmap = view.bitmapImageRepForCachingDisplay(in: view.bounds) else {
            throw Failure(errorDescription: "Missing native view: \(url.lastPathComponent)")
        }
        view.layoutSubtreeIfNeeded()
        view.cacheDisplay(in: view.bounds, to: bitmap)
        guard let data = bitmap.representation(using: .png, properties: [:]) else { throw Failure(errorDescription: "PNG render failed") }
        try data.write(to: url)
    }
    static func run(model: GroupModel, panel: NSWindow, desktop: GroupDesktop, destination: URL) async {
        var evidence: [String] = []
        do {
            try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
            let base = URL(string: ProcessInfo.processInfo.environment["LULU_GROUP_TEST_URL"] ?? "http://127.0.0.1:8765")!
            let client = GroupClient(baseURL: base)
            let owner = try await client.createRoom(roomName: "三人联机验证", name: "Alice · 网页好友", character: .lulu, deviceId: UUID().uuidString)
            let bob = try await client.join(inviteCode: owner.inviteCode!, name: "Bob · 网页好友", character: .lulu, deviceId: UUID().uuidString)
            let invite = try await client.createInvite(session: owner)
            model.server = base.absoluteString
            model.entry = 1; model.name = "Carol · Mac 桌宠"; model.character = .lumei; model.code = invite
            model.enter()
            try await until("Mac joins the room") { model.snapshot?.members.count == 3 }
            try require(model.error.isEmpty, model.error)
            let me = model.snapshot!.selfId
            evidence.append("PASS native GroupModel joins a real room with three independent members")
            let one = try await client.send(.init(to: me, kind: .text, text: "Carol，这是 Alice 送来的第一条问候 🍊"), session: owner)
            _ = try await client.send(.init(to: me, kind: .text, text: "我也是噜噜，但这条来自 Bob，不会串人。"), session: bob)
            try await until("Alice visitor arrives") { model.currentVisit?.id == one.id }
            try await Task.sleep(for: .seconds(2))
            try require(model.currentVisit?.from == owner.memberId, "Incorrect first visitor identity")
            try render(panel.contentView, to: destination.appendingPathComponent("mac-room.png"))
            try desktop.saveTestViews(to: destination)
            evidence.append("PASS native room panel, original pet sprites and sender-labelled arrival bubble rendered")
            model.acknowledge(one.id)
            try await until("Bob arrives after Alice") { model.currentVisit?.from == bob.memberId }
            try require(model.currentVisit?.character == .lulu, "Same-character sender changed artwork unexpectedly")
            evidence.append("PASS two same-character senders are presented in order without mixing identity")
            let bobMessage = model.currentVisit!
            model.acknowledge(bobMessage.id)
            try await until("Both reads reach server") { model.snapshot?.messages.filter { $0.to == me && $0.readAt != nil }.count == 2 }
            evidence.append("PASS explicit acknowledgement persists both receipts")
            model.selectedID = bob.memberId
            model.draft = "Bob，Mac 桌宠收到啦！"
            model.send(.text)
            try await until("Native send reaches server") { model.snapshot?.messages.contains { $0.from == me && $0.to == bob.memberId } == true }
            let bobState = try await client.state(session: bob)
            let ownerState = try await client.state(session: owner)
            try require(bobState.messages.contains { $0.from == me && $0.to == bob.memberId }, "Bob did not receive native message")
            try require(!ownerState.messages.contains { $0.from == me && $0.to == bob.memberId }, "Private native message leaked to Alice")
            evidence.append("PASS native send/outbox round trip and recipient privacy")
            try await client.removeMember(id: me, session: owner)
            try await until("Native revocation clears session") { model.snapshot == nil }
            try require(model.currentVisit == nil, "Visitor remained after revocation")
            evidence.append("PASS removal revokes the native session and clears desktop presentation")
            try (evidence.joined(separator: "\n") + "\n6 native integration checks passed.\n").write(to: destination.appendingPathComponent("native-test-result.txt"), atomically: true, encoding: .utf8)
            print(evidence.joined(separator: "\n"))
            NSApp.terminate(nil)
        } catch {
            let report = evidence.joined(separator: "\n") + "\nFAIL: " + error.localizedDescription + "\n"
            try? report.write(to: destination.appendingPathComponent("native-test-result.txt"), atomically: true, encoding: .utf8)
            print(report)
            model.shutdown()
            exit(1)
        }
    }
}
