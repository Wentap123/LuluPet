import Foundation
import LuluCore
import LuluSync

@main
@MainActor
enum GroupTests {
    static var failures = 0
    static var passes = 0

    static func check(_ condition: @autoclosure () throws -> Bool, _ name: String) {
        do {
            if try condition() { passes += 1; return }
        } catch { print("FAIL \(name): \(error.localizedDescription)"); failures += 1; return }
        print("FAIL \(name)")
        failures += 1
    }

    static func message(_ id: String, from: String = "alice", to: String = "me", seq: Int64,
                        createdAt: Int64 = 1, readAt: Int64? = nil) -> GroupMessage {
        GroupMessage(id: id, clientId: "client-" + id, from: from, to: to, kind: .text, text: "你好",
                     character: .lulu, createdAt: createdAt, seq: seq, readAt: readAt)
    }

    static func snapshot(_ messages: [GroupMessage], roomId: String = "room", selfId: String = "me", seq: Int64 = 10) -> GroupSnapshot {
        GroupSnapshot(roomId: roomId, roomName: "三人小群", selfId: selfId,
                      members: [GroupMember(id: "me", name: "我", character: .lulu, owner: true),
                                GroupMember(id: "alice", name: "Alice", character: .lulu),
                                GroupMember(id: "bob", name: "Bob", character: .lulu)],
                      messages: messages, seq: seq)
    }

    static func waitUntil(timeout: TimeInterval = 4, _ condition: @MainActor () -> Bool) async -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if condition() { return true }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        return condition()
    }

    static func main() async {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("lulu-group-tests-" + UUID().uuidString)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: directory) }
            try modelsAndQueue()
            try outbox(directory)
            try await transportAndChannel(directory)
            if let base = ProcessInfo.processInfo.environment["LULU_GROUP_TEST_URL"], let url = URL(string: base) {
                try await liveService(url)
            }
        } catch { check(false, "unexpected error: \(error.localizedDescription)") }
        print("LuluGroupTests: \(passes) passed, \(failures) failed")
        exit(failures == 0 ? 0 : 1)
    }

    static func modelsAndQueue() throws {
        let wire = #"{"roomId":"room","roomName":"三人小群","selfId":"me","members":[{"id":"me","name":"我","character":"lulu","owner":true,"online":true}],"messages":[{"id":"later","clientId":"c2","from":"bob","to":"me","kind":"visit","character":"lulu","createdAt":1,"seq":2},{"id":"first","clientId":"c1","from":"alice","to":"me","kind":"text","text":"你好","character":"lulu","createdAt":99999,"seq":1,"readAt":null}],"seq":2}"#
        let decoded = try JSONDecoder().decode(GroupSnapshot.self, from: Data(wire.utf8))
        check(decoded.me?.id == "me" && decoded.me?.owner == true, "decode independent member uid")
        check(decoded.unreadMessages.map(\.id) == ["first", "later"], "server sequence overrides sender timestamp")
        check(try JSONDecoder().decode(GroupSnapshot.self, from: JSONEncoder().encode(decoded)) == decoded, "snapshot JSON round trip")

        let a = message("a", seq: 1, createdAt: 100)
        let b = message("b", from: "bob", seq: 2, createdAt: 10)
        let ignoredSelf = message("self", from: "me", seq: 0)
        let ignoredOther = message("other", to: "someone-else", seq: 0)
        let ignoredRead = message("read", seq: 0, readAt: 10)
        var queue = GroupVisitQueue()
        queue.reconcile(snapshot: snapshot([b, a, a, ignoredSelf, ignoredOther, ignoredRead]))
        check(queue.waitingCount == 2 && queue.next?.id == "a", "recipient filter, deduplication and ordering")
        check(queue.begin(id: "b") == nil, "cannot skip earlier visitor")
        check(queue.begin(id: "a")?.from == "alice", "begin first sender")
        check(queue.next == nil && queue.begin(id: "b") == nil, "only one visitor at a time")
        queue.reconcile(snapshot: snapshot([b, a]))
        check(queue.current?.id == "a" && queue.waitingCount == 1, "snapshot cannot duplicate active visitor")
        queue.finish(id: "a")
        queue.reconcile(snapshot: snapshot([a, b]))
        check(queue.next?.id == "b" && queue.waitingCount == 1, "finished visitor not replayed before read sync")
        check(queue.begin(id: "b")?.from == "bob", "identical skins retain different sender identity")
        queue.deferCurrent()
        check(queue.current == nil && queue.next?.id == "b", "temporary presentation failure can retry")
        _ = queue.begin(id: "b")
        queue.reconcile(snapshot: snapshot([message("b", from: "bob", seq: 2, readAt: 20)]))
        check(queue.current == nil && queue.waitingCount == 0, "another device read removes active visitor")
        queue.reconcile(snapshot: snapshot([a], roomId: "different-room"))
        check(queue.next?.id == "a", "new room clears in-process deduplication")
        queue.reset()
        check(queue.next == nil && queue.current == nil, "revocation reset clears visitors")
    }

    static func outbox(_ directory: URL) throws {
        let url = directory.appendingPathComponent("outbox.json")
        let store = GroupOutboxStore(baseURL: GroupClient.defaultBaseURL, roomId: "room", memberId: "me", deviceId: "mac", url: url)
        let outgoing = GroupOutboundMessage(clientId: "stable-id", to: "alice", kind: .text, text: "恢复之后发")
        try store.save(pending: [outgoing], failed: [])
        check(try store.load().pending == [outgoing], "outbox retains clientId across restart")
        let body = try String(contentsOf: url, encoding: .utf8)
        check(!body.contains("token"), "outbox schema contains no credentials")
        let other = GroupOutboxStore(baseURL: GroupClient.defaultBaseURL, roomId: "room", memberId: "bob", deviceId: "mac", url: url)
        do { _ = try other.load(); check(false, "cross-member outbox rejected") }
        catch GroupOutboxError.wrongSession { check(true, "cross-member outbox rejected") }
        let remote = GroupOutboxStore(baseURL: URL(string: "http://127.0.0.1:8766/api/group")!, roomId: "room", memberId: "me", deviceId: "mac")
        check(remote.scope != store.scope, "server endpoint participates in storage scope")
    }

    static func transportAndChannel(_ directory: URL) async throws {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockURLProtocol.self]
        let urlSession = URLSession(configuration: config)
        defer { urlSession.invalidateAndCancel() }
        let client = GroupClient(baseURL: GroupClient.defaultBaseURL, urlSession: urlSession)
        check(GroupClient(baseURL: URL(string: "http://127.0.0.1:8765")!).baseURL == GroupClient.defaultBaseURL, "service root resolves to group API")
        check(GroupClient(baseURL: URL(string: "http://127.0.0.1:8765/api/group/")!).baseURL == GroupClient.defaultBaseURL, "explicit API root not duplicated")
        check(GroupClient(baseURL: URL(string: "https://example.test/lulu/")!).baseURL.path == "/lulu/api/group", "reverse proxy prefix preserved")
        let credentials = GroupSession(roomId: "room", memberId: "me", token: "unit-test-token")
        let server = MockGroupServer(session: credentials)
        MockURLProtocol.handler = { server.handle($0) }

        let created = try await client.createRoom(roomName: "三人小群", name: "我", character: .lulu, deviceId: "mac")
        check(created == credentials, "create room decodes session response")
        let state = try await client.state(session: credentials)
        check(state.selfId == "me" && state.messages.map(\.id) == ["first", "later"], "typed client sorts server snapshot")
        check(server.authorizationWasCorrect, "bearer header reaches authenticated endpoint")

        let storage = directory.appendingPathComponent("channel.json")
        let parked = GroupChannel(client: client, session: credentials, deviceId: "mac", outboxURL: storage)
        let rejectedID = parked.send(to: "bad-target", kind: .text, text: "会被拒绝")
        let retryID = parked.send(to: "retry-target", kind: .text, text: "暂时失败后重试")
        let acceptedID = parked.send(to: "alice", kind: .text, text: "应该继续发送")
        check(parked.pendingCount == 3 && server.sentClientIds.isEmpty, "send persists without networking until channel starts")
        let restored = GroupChannel(client: client, session: credentials, deviceId: "mac", outboxURL: storage)
        check(restored.pendingCount == 3, "new channel restores persisted pending messages")
        restored.pollInterval = 0.1
        restored.presenceInterval = 0.1
        var failures: [String] = []
        restored.onSendFailed = { failures.append($0.clientId + ":" + $1) }
        restored.start()
        let flushed = await waitUntil { restored.pendingCount == 0 }
        check(flushed, "flush finishes after permanent rejection")
        check(restored.failedMessages.map(\.clientId) == [rejectedID] && failures.count == 1, "rejected message parked with visible failure")
        check(server.sentClientIds.contains(acceptedID), "failed message does not block later recipient")
        check(server.sentClientIds.filter { $0 == retryID }.count == 2, "transient retry retains the same idempotency key")
        if let acceptedIndex = server.sentClientIds.firstIndex(of: acceptedID), let retriedIndex = server.sentClientIds.lastIndex(of: retryID) {
            check(acceptedIndex < retriedIndex, "transient failure does not block another recipient")
        } else { check(false, "transient failure does not block another recipient") }
        check(server.presenceActivities.filter { $0 }.count == 1 && server.presenceActivities.contains(false), "idle heartbeat does not manufacture recent input")
        let beforeNewInput = server.presenceActivities.count
        restored.setActivity(active: true, visible: true)
        let sawNewInput = await waitUntil { server.presenceActivities.filter { $0 }.count == 2 }
        check(sawNewInput, "repeated true activity with unchanged visibility emits a new pulse")
        let consumedPulse = await waitUntil { server.presenceActivities.count > beforeNewInput + 1 && server.presenceActivities.last == false }
        check(consumedPulse && server.presenceActivities.filter { $0 }.count == 2, "activity pulse is consumed before ordinary heartbeat")
        restored.stop()
        let finalStore = GroupOutboxStore(baseURL: client.baseURL, roomId: "room", memberId: "me", deviceId: "mac", url: storage)
        check(try finalStore.load().pending.isEmpty && finalStore.load().failed.count == 1, "successful flush and failures survive restart")

        let revoked = GroupChannel(client: client, session: credentials, deviceId: "second", outboxURL: directory.appendingPathComponent("revoked.json"))
        var revocations = 0
        revoked.onRevoked = { revocations += 1 }
        server.revoke()
        revoked.start()
        let didRevoke = await waitUntil { revoked.isRevoked }
        check(didRevoke, "401 revokes channel")
        check(revocations == 1 && revoked.snapshot == nil, "revocation callback fires once and clears state")
        revoked.stop()
    }

    /// Opt-in against an isolated running server: LULU_GROUP_TEST_URL=http://127.0.0.1:8766/api/group.
    static func liveService(_ baseURL: URL) async throws {
        let client = GroupClient(baseURL: baseURL)
        let alice = try await client.createRoom(roomName: "Swift 三人验证", name: "Alice", character: .lulu, deviceId: "swift-alice")
        let invitation: String
        if let initial = alice.inviteCode { invitation = initial }
        else { invitation = try await client.createInvite(session: alice) }
        let bob = try await client.join(inviteCode: invitation, name: "Bob", character: .lulu, deviceId: "swift-bob")
        let nextInvitation = try await client.createInvite(session: alice)
        let carol = try await client.join(inviteCode: nextInvitation, name: "Carol", character: .lulu, deviceId: "swift-carol")
        let all = try await client.state(session: alice)
        check(all.members.count == 3 && Set(all.members.map(\.id)).count == 3, "live three users with identical characters")
        let first = GroupOutboundMessage(to: bob.memberId, kind: .text, text: "Alice 给 Bob")
        async let aliceDelivery = client.send(first, session: alice)
        async let carolDelivery = client.send(GroupOutboundMessage(to: bob.memberId, kind: .visit), session: carol)
        let (delivered, fromCarol) = try await (aliceDelivery, carolDelivery)
        let duplicate = try await client.send(first, session: alice)
        check(delivered.id == duplicate.id && delivered.seq == duplicate.seq, "live duplicate POST is idempotent")
        let carolInbox = try await client.state(session: carol)
        check(!carolInbox.messages.contains(where: { $0.id == delivered.id }), "live private message excluded from third member snapshot")
        let bobInbox = try await client.state(session: bob)
        var queue = GroupVisitQueue()
        queue.reconcile(snapshot: bobInbox)
        check(queue.next?.id == GroupMessage.ordered([delivered, fromCarol]).first?.id && queue.waitingCount == 2 && delivered.seq != fromCarol.seq, "live concurrent senders use server order")
        try await client.presence(deviceId: "swift-bob", active: true, visible: true, session: bob)
        let claimed = try await client.claim(messageId: delivered.id, deviceId: "swift-bob", session: bob)
        check(claimed, "live active recipient acquires visit lease")
        let ordinaryDuplicate = try await client.claim(messageId: delivered.id, deviceId: "swift-bob", session: bob)
        let renewed = try await client.claim(messageId: delivered.id, deviceId: "swift-bob", session: bob, renew: true)
        check(!ordinaryDuplicate && renewed, "live renewal is explicit and retains the current device lease")
        try await client.markRead(messageIds: [delivered.id], session: bob)
        let readState = try await client.state(session: bob)
        check(readState.messages.first(where: { $0.id == delivered.id })?.readAt != nil, "live read receipt round trip")
        let renewRead = try await client.claim(messageId: delivered.id, deviceId: "swift-bob", session: bob, renew: true)
        check(!renewRead, "live read message cannot renew a visitor lease")
        let deviceCode = try await client.createDeviceInvite(session: bob)
        let attached = try await client.attach(deviceCode: deviceCode, deviceId: "swift-bob-web")
        check(attached.memberId == bob.memberId && attached.roomId == bob.roomId, "live attach retains member identity")
        try await client.removeMember(id: carol.memberId, session: alice)
        do { _ = try await client.state(session: carol); check(false, "live removed member denied") }
        catch let error as GroupHTTPError { check(error.isRevoked, "live removed member denied") }
        try await client.presence(deviceId: "swift-alice", active: false, visible: false, session: alice)
        try await client.presence(deviceId: "swift-bob", active: false, visible: false, session: bob)
    }
}

private final class MockURLProtocol: URLProtocol, @unchecked Sendable {
    static var handler: ((URLRequest) -> (Int, Data))?
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let handler = Self.handler else { return }
        let (status, body) = handler(request)
        let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private final class MockGroupServer: @unchecked Sendable {
    private let lock = NSLock()
    private let session: GroupSession
    private var revoked = false
    private var ids: [String] = []
    private var authOK = false
    private var activities: [Bool] = []
    var sentClientIds: [String] { lock.lock(); defer { lock.unlock() }; return ids }
    var authorizationWasCorrect: Bool { lock.lock(); defer { lock.unlock() }; return authOK }
    var presenceActivities: [Bool] { lock.lock(); defer { lock.unlock() }; return activities }
    init(session: GroupSession) { self.session = session }
    func revoke() { lock.lock(); revoked = true; lock.unlock() }

    func handle(_ request: URLRequest) -> (Int, Data) {
        lock.lock(); defer { lock.unlock() }
        let path = request.url!.lastPathComponent
        if path == "rooms" { return json(201, session) }
        authOK = request.value(forHTTPHeaderField: "Authorization") == "Bearer " + session.token
        if revoked { return (401, Data(#"{"error":{"code":"revoked","message":"removed"}}"#.utf8)) }
        if path == "presence", let data = body(of: request), let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
            activities.append(json["active"] as? Bool ?? false)
        }
        if path == "messages", let data = body(of: request), let outgoing = try? JSONDecoder().decode(GroupOutboundMessage.self, from: data) {
            ids.append(outgoing.clientId)
            if outgoing.to == "bad-target" { return (400, Data(#"{"error":{"code":"invalid_target","message":"目标成员不存在"}}"#.utf8)) }
            if outgoing.to == "retry-target", ids.filter({ $0 == outgoing.clientId }).count == 1 {
                return (503, Data(#"{"error":{"code":"temporary","message":"稍后重试"}}"#.utf8))
            }
            let message = GroupMessage(id: outgoing.clientId, clientId: outgoing.clientId, from: "me", to: outgoing.to,
                                       kind: outgoing.kind, text: outgoing.text, character: .lulu, createdAt: 1, seq: 3)
            struct Response: Encodable { let message: GroupMessage }
            return json(201, Response(message: message))
        }
        if path == "state" {
            let first = GroupMessage(id: "first", clientId: "c1", from: "alice", to: "me", kind: .text, character: .lulu, createdAt: 100, seq: 1)
            let later = GroupMessage(id: "later", clientId: "c2", from: "bob", to: "me", kind: .visit, character: .lulu, createdAt: 1, seq: 2)
            var state = GroupSnapshot(roomId: session.roomId, roomName: "测试", selfId: session.memberId, members: [], messages: [], seq: 3)
            state.messages = [later, first]
            return json(200, state)
        }
        return (200, Data("{}".utf8))
    }

    private func json<T: Encodable>(_ status: Int, _ body: T) -> (Int, Data) { (status, try! JSONEncoder().encode(body)) }

    private func body(of request: URLRequest) -> Data? {
        if let data = request.httpBody { return data }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 1024)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { break }
            data.append(contentsOf: buffer.prefix(count))
        }
        return data
    }
}
