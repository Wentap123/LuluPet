import Foundation

/// The multiplayer protocol deliberately does not use `Role` or the legacy `/pairs` schema.
/// The bearer token belongs in the host app's Keychain; never persist this type in an outbox.
public struct GroupSession: Codable, Equatable, Sendable {
    public var roomId: String
    public var memberId: String
    public var token: String
    public var inviteCode: String?

    public init(roomId: String, memberId: String, token: String, inviteCode: String? = nil) {
        self.roomId = roomId
        self.memberId = memberId
        self.token = token
        self.inviteCode = inviteCode
    }
}

public struct GroupMember: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var character: PetCharacter
    public var owner: Bool
    public var online: Bool

    public init(id: String, name: String, character: PetCharacter, owner: Bool = false, online: Bool = false) {
        self.id = id
        self.name = name
        self.character = character
        self.owner = owner
        self.online = online
    }
}

public enum GroupMessageKind: String, Codable, CaseIterable, Sendable {
    case text, poke, visit
}

public struct GroupMessage: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var clientId: String
    public var from: String
    public var to: String
    public var kind: GroupMessageKind
    public var text: String?
    public var character: PetCharacter
    /// Display timestamp only. Delivery order is always `seq`, assigned by the server.
    public var createdAt: Int64
    public var seq: Int64
    public var readAt: Int64?

    public init(id: String, clientId: String, from: String, to: String, kind: GroupMessageKind,
                text: String? = nil, character: PetCharacter, createdAt: Int64, seq: Int64, readAt: Int64? = nil) {
        self.id = id
        self.clientId = clientId
        self.from = from
        self.to = to
        self.kind = kind
        self.text = text
        self.character = character
        self.createdAt = createdAt
        self.seq = seq
        self.readAt = readAt
    }

    public static func ordered(_ messages: [GroupMessage]) -> [GroupMessage] {
        messages.sorted { $0.seq == $1.seq ? $0.id < $1.id : $0.seq < $1.seq }
    }
}

public struct GroupSnapshot: Codable, Equatable, Sendable {
    public var roomId: String
    public var roomName: String
    public var selfId: String
    public var members: [GroupMember]
    public var messages: [GroupMessage]
    public var seq: Int64

    public init(roomId: String, roomName: String, selfId: String, members: [GroupMember],
                messages: [GroupMessage], seq: Int64) {
        self.roomId = roomId
        self.roomName = roomName
        self.selfId = selfId
        self.members = members
        self.messages = GroupMessage.ordered(messages)
        self.seq = seq
    }

    public var me: GroupMember? { members.first { $0.id == selfId } }
    public var unreadMessages: [GroupMessage] {
        GroupMessage.ordered(messages.filter { $0.to == selfId && $0.from != selfId && $0.readAt == nil })
    }
}

/// Persisted before transmission. The stable clientId makes retries idempotent.
public struct GroupOutboundMessage: Codable, Equatable, Sendable, Identifiable {
    public var clientId: String
    public var to: String
    public var kind: GroupMessageKind
    public var text: String?
    public var id: String { clientId }

    public init(clientId: String = UUID().uuidString.lowercased(), to: String, kind: GroupMessageKind, text: String? = nil) {
        self.clientId = clientId
        self.to = to
        self.kind = kind
        self.text = text
    }
}
