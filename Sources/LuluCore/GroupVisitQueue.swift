import Foundation

/// One local visitor at a time. Identity is the sender's uid, even when all pets look alike.
/// Network claims are acquired by the caller before `begin`; this queue only schedules presentation.
public struct GroupVisitQueue: Sendable {
    public private(set) var current: GroupMessage?
    private var waiting: [GroupMessage] = []
    private var completed: Set<String> = []
    private var scope: String?

    public init() {}
    public var next: GroupMessage? { current == nil ? waiting.first : nil }
    public var waitingCount: Int { waiting.count }

    /// A state response is a complete inbox snapshot. Another device's read removes local animations too.
    public mutating func reconcile(snapshot: GroupSnapshot) {
        let nextScope = snapshot.roomId + "/" + snapshot.selfId
        if let scope, scope != nextScope { reset() }
        scope = nextScope
        var eligible: [String: GroupMessage] = [:]
        for message in snapshot.unreadMessages where !completed.contains(message.id) {
            eligible[message.id] = message
        }
        if let active = current {
            current = eligible.removeValue(forKey: active.id)
        }
        waiting = GroupMessage.ordered(Array(eligible.values))
    }

    @discardableResult
    public mutating func begin(id: String) -> GroupMessage? {
        guard current == nil, let first = waiting.first, first.id == id else { return nil }
        current = waiting.removeFirst()
        return current
    }

    public mutating func finish(id: String) {
        completed.insert(id)
        waiting.removeAll { $0.id == id }
        if current?.id == id { current = nil }
    }

    /// Temporary presentation/claim failure: allow this message to be attempted again.
    public mutating func deferCurrent() {
        guard let message = current else { return }
        current = nil
        if !waiting.contains(where: { $0.id == message.id }) { waiting.append(message) }
        waiting = GroupMessage.ordered(waiting)
    }

    public mutating func reset() {
        current = nil
        waiting.removeAll()
        completed.removeAll()
        scope = nil
    }
}
