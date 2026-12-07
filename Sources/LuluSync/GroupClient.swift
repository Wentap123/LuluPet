import Foundation
import LuluCore

public struct GroupHTTPError: Error, LocalizedError, Sendable {
    public let status: Int
    public let code: String?
    public let message: String?
    public var isRevoked: Bool { status == 401 }
    public var isRetryable: Bool { status == 408 || status == 429 || status >= 500 }
    public var errorDescription: String? {
        if isRevoked { return "当前群组访问已失效，请重新加入。" }
        return message ?? "群组服务请求失败（HTTP \(status)）。"
    }
}

public enum GroupClientError: Error, LocalizedError {
    case invalidResponse, mismatchedSession
    public var errorDescription: String? {
        switch self {
        case .invalidResponse: return "群组服务返回了无法识别的数据。"
        case .mismatchedSession: return "群组服务返回了不匹配的成员身份。"
        }
    }
}

/// Typed REST client. Use HTTPS outside a local prototype; tokens are only placed in the Authorization header.
public final class GroupClient: Sendable {
    public static let defaultBaseURL = URL(string: "http://127.0.0.1:8765/api/group")!
    public let baseURL: URL
    private let urlSession: URLSession

    public init(baseURL: URL = GroupClient.defaultBaseURL, urlSession: URLSession = .shared) {
        self.baseURL = Self.normalizedBaseURL(baseURL)
        self.urlSession = urlSession
    }

    /// Accept either a service root (including a reverse proxy prefix) or the explicit API root.
    public static func normalizedBaseURL(_ url: URL) -> URL {
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return url }
        var path = parts.path
        while path.hasSuffix("/") { path.removeLast() }
        if !path.hasSuffix("/api/group") { path += "/api/group" }
        parts.path = path
        parts.query = nil
        parts.fragment = nil
        return parts.url ?? url
    }

    public func createRoom(roomName: String, name: String, character: PetCharacter, deviceId: String) async throws -> GroupSession {
        try await decoded("rooms", method: "POST", body: try encode(CreateRoom(roomName: roomName, name: name, character: character, deviceId: deviceId)))
    }

    public func join(inviteCode: String, name: String, character: PetCharacter, deviceId: String) async throws -> GroupSession {
        try await decoded("join", method: "POST", body: try encode(Join(inviteCode: inviteCode, name: name, character: character, deviceId: deviceId)))
    }

    public func attach(deviceCode: String, deviceId: String) async throws -> GroupSession {
        try await decoded("attach", method: "POST", body: try encode(Attach(deviceCode: deviceCode, deviceId: deviceId)))
    }

    public func state(session: GroupSession) async throws -> GroupSnapshot {
        var snapshot: GroupSnapshot = try await decoded("state", session: session)
        guard snapshot.roomId == session.roomId, snapshot.selfId == session.memberId else {
            throw GroupClientError.mismatchedSession
        }
        snapshot.messages = GroupMessage.ordered(snapshot.messages)
        return snapshot
    }

    public func send(_ message: GroupOutboundMessage, session: GroupSession) async throws -> GroupMessage {
        let response: MessageResponse = try await decoded("messages", method: "POST", session: session, body: try encode(message))
        // The service canonicalizes UUIDs; older persisted outboxes may contain uppercase UUID strings.
        guard response.message.clientId.lowercased() == message.clientId.lowercased(), response.message.from == session.memberId,
              response.message.to == message.to else { throw GroupClientError.invalidResponse }
        return response.message
    }

    public func markRead(messageIds: [String], session: GroupSession) async throws {
        guard !messageIds.isEmpty else { return }
        _ = try await request("read", method: "POST", session: session, body: try encode(Read(messageIds: messageIds)))
    }

    public func presence(deviceId: String, active: Bool, visible: Bool, session: GroupSession) async throws {
        _ = try await request("presence", method: "POST", session: session, body: try encode(PresenceBody(deviceId: deviceId, active: active, visible: visible)))
    }

    public func claim(messageId: String, deviceId: String, session: GroupSession, renew: Bool = false) async throws -> Bool {
        let response: ClaimResponse = try await decoded("claim", method: "POST", session: session, body: try encode(Claim(messageId: messageId, deviceId: deviceId, renew: renew)))
        return response.claimed
    }

    public func createInvite(session: GroupSession) async throws -> String {
        let response: InviteResponse = try await decoded("invites", method: "POST", session: session, body: Data("{}".utf8))
        return response.inviteCode
    }

    public func createDeviceInvite(session: GroupSession) async throws -> String {
        let response: DeviceInviteResponse = try await decoded("device-invites", method: "POST", session: session, body: Data("{}".utf8))
        return response.deviceCode
    }

    public func removeMember(id: String, session: GroupSession) async throws {
        // appendPathComponent preserves a uid as one component, rather than interpreting it as a URL.
        _ = try await request("members", components: [id, "remove"], method: "POST", session: session, body: Data("{}".utf8))
    }

    private func encode<T: Encodable>(_ value: T) throws -> Data { try JSONEncoder().encode(value) }

    private func decoded<T: Decodable>(_ path: String, method: String = "GET", session: GroupSession? = nil, body: Data? = nil) async throws -> T {
        let data = try await request(path, method: method, session: session, body: body)
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw GroupClientError.invalidResponse }
    }

    private func request(_ path: String, components: [String] = [], method: String = "GET",
                         session: GroupSession? = nil, body: Data? = nil) async throws -> Data {
        var url = baseURL.appendingPathComponent(path)
        for component in components { url.appendPathComponent(component) }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.timeoutInterval = 12
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let session { request.setValue("Bearer " + session.token, forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (data, response) = try await urlSession.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw GroupClientError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            // Read only the structured error fields, never dump a request, response body or token.
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            let error = json?["error"] as? [String: Any]
            let code = error?["code"] as? String ?? json?["code"] as? String
            var message = error?["message"] as? String ?? json?["message"] as? String
            if let token = session?.token, !token.isEmpty { message = message?.replacingOccurrences(of: token, with: "[已隐藏]") }
            throw GroupHTTPError(status: http.statusCode, code: code, message: message.map { String($0.prefix(240)) })
        }
        return data
    }

    private struct CreateRoom: Encodable { let roomName: String; let name: String; let character: PetCharacter; let deviceId: String }
    private struct Join: Encodable { let inviteCode: String; let name: String; let character: PetCharacter; let deviceId: String }
    private struct Attach: Encodable { let deviceCode: String; let deviceId: String }
    private struct Read: Encodable { let messageIds: [String] }
    private struct PresenceBody: Encodable { let deviceId: String; let active: Bool; let visible: Bool }
    private struct Claim: Encodable { let messageId: String; let deviceId: String; let renew: Bool }
    private struct MessageResponse: Decodable { let message: GroupMessage }
    private struct ClaimResponse: Decodable { let claimed: Bool }
    private struct InviteResponse: Decodable { let inviteCode: String }
    private struct DeviceInviteResponse: Decodable { let deviceCode: String }
}
