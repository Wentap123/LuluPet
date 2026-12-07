import Foundation
import CryptoKit

/// One file per endpoint, room, member and device. It contains message payloads, never bearer tokens.
public struct GroupOutboxStore: Sendable {
    public struct Snapshot: Codable, Equatable, Sendable {
        public var scope: String
        public var pending: [GroupOutboundMessage]
        public var failed: [GroupOutboundMessage]

        public init(scope: String, pending: [GroupOutboundMessage] = [], failed: [GroupOutboundMessage] = []) {
            self.scope = scope
            self.pending = pending
            self.failed = failed
        }
    }

    public let url: URL
    public let scope: String

    public init(baseURL: URL, roomId: String, memberId: String, deviceId: String, url: URL? = nil) {
        // Length-prefix the components so values containing separators cannot alias another scope.
        let endpoint = baseURL.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let identity = [endpoint, roomId, memberId, deviceId].map { "\($0.utf8.count):\($0)" }.joined()
        scope = SHA256.hash(data: Data(identity.utf8)).map { String(format: "%02x", $0) }.joined()
        self.url = url ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("LuluPet/Multiplayer/Outbox", isDirectory: true)
            .appendingPathComponent(scope + ".json")
    }

    public func load() throws -> Snapshot {
        guard FileManager.default.fileExists(atPath: url.path) else { return Snapshot(scope: scope) }
        let stored = try JSONDecoder().decode(Snapshot.self, from: Data(contentsOf: url))
        guard stored.scope == scope else { throw GroupOutboxError.wrongSession }
        return stored
    }

    public func save(pending: [GroupOutboundMessage], failed: [GroupOutboundMessage]) throws {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        let data = try JSONEncoder().encode(Snapshot(scope: scope, pending: pending, failed: failed))
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }
}

public enum GroupOutboxError: Error, LocalizedError {
    case wrongSession
    public var errorDescription: String? { "待发送记录属于其他群组或设备，请使用独立存储路径。" }
}
