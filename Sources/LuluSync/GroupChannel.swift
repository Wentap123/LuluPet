import Foundation
import LuluCore

/// Multiplayer transport/session lifecycle, separate from the two-seat PairChannel.
/// All callbacks run on MainActor. Polling deliberately uses complete state snapshots in this prototype.
@MainActor
public final class GroupChannel {
    public let client: GroupClient
    public let session: GroupSession
    public let deviceId: String
    public private(set) var snapshot: GroupSnapshot?
    public private(set) var status = "未连接"
    public private(set) var isRevoked = false
    public private(set) var failedMessages: [GroupOutboundMessage] = []
    public var pendingCount: Int { outbox.count }

    public var onState: ((GroupSnapshot) -> Void)?
    public var onStatus: ((String) -> Void)?
    public var onRevoked: (() -> Void)?
    public var onSendFailed: ((GroupOutboundMessage, String) -> Void)?
    public var onOutboxChanged: (() -> Void)?

    /// These are configurable for local integration tests, without changing production defaults.
    public var pollInterval: TimeInterval = 2
    public var presenceInterval: TimeInterval = 10
    public var retryMaximum: TimeInterval = 30

    private let outboxStore: GroupOutboxStore
    private var outbox: [GroupOutboundMessage] = []
    private var storageLoadError: Error?
    private var running = false
    private var generation = 0
    private var refreshing = false
    /// `active:true` is an input event pulse, not a sticky property of an open desktop.
    private var activityPulsePending = true
    private var visible = true
    private var pollTask: Task<Void, Never>?
    private var presenceTask: Task<Void, Never>?
    private var flushTask: Task<Void, Never>?
    private var immediatePresenceTask: Task<Void, Never>?

    public init(client: GroupClient, session: GroupSession, deviceId: String, outboxURL: URL? = nil) {
        self.client = client
        self.session = session
        self.deviceId = deviceId
        outboxStore = GroupOutboxStore(baseURL: client.baseURL, roomId: session.roomId,
                                      memberId: session.memberId, deviceId: deviceId, url: outboxURL)
        do {
            let stored = try outboxStore.load()
            outbox = stored.pending
            failedMessages = stored.failed
        } catch {
            storageLoadError = error
        }
    }

    public func start() {
        guard !running, !isRevoked else { return }
        running = true
        generation += 1
        let expectedGeneration = generation
        if storageLoadError != nil { setStatus("无法读取本地待发送记录，请检查存储路径。") }
        else { setStatus("正在连接群组…") }
        pollTask = Task { [weak self] in await self?.pollLoop(generation: expectedGeneration) }
        presenceTask = Task { [weak self] in await self?.presenceLoop(generation: expectedGeneration) }
        flush()
    }

    public func stop() {
        let wasRunning = running
        stopTasks()
        setStatus(isRevoked ? "群组访问已失效" : "已断开")
        guard wasRunning, !isRevoked else { return }
        let client = client, session = session, deviceId = deviceId
        Task { try? await client.presence(deviceId: deviceId, active: false, visible: false, session: session) }
    }

    private func stopTasks() {
        running = false
        generation += 1
        pollTask?.cancel(); pollTask = nil
        presenceTask?.cancel(); presenceTask = nil
        flushTask?.cancel(); flushTask = nil
        immediatePresenceTask?.cancel(); immediatePresenceTask = nil
    }

    public func setActivity(active: Bool, visible: Bool) {
        let visibilityChanged = self.visible != visible
        if active { activityPulsePending = true }
        self.visible = visible
        guard active || visibilityChanged, running, !isRevoked else { return }
        immediatePresenceTask?.cancel()
        let expectedGeneration = generation
        immediatePresenceTask = Task { [weak self] in
            guard let self, self.isCurrent(expectedGeneration) else { return }
            do {
                try await self.sendPresence()
            } catch {
                if self.isCurrent(expectedGeneration) { self.handleRevocation(error) }
            }
        }
    }

    /// First persist, then enqueue delivery. The same clientId survives failures and app restarts.
    @discardableResult
    public func send(to: String, kind: GroupMessageKind, text: String? = nil) -> String {
        let message = GroupOutboundMessage(to: to, kind: kind, text: text)
        guard !isRevoked else {
            onSendFailed?(message, "当前群组访问已失效，请重新加入。")
            return message.clientId
        }
        guard storageLoadError == nil else {
            let reason = "无法读取本地待发送记录，消息未发送。"
            setStatus(reason)
            onSendFailed?(message, reason)
            return message.clientId
        }
        do {
            try outboxStore.save(pending: outbox + [message], failed: failedMessages)
            outbox.append(message)
            onOutboxChanged?()
            flush()
        } catch {
            let reason = "无法保存待发送消息，请检查本地存储空间。"
            setStatus(reason)
            onSendFailed?(message, reason)
        }
        return message.clientId
    }

    public func markRead(messageIds: [String]) async throws {
        do {
            try await client.markRead(messageIds: messageIds, session: session)
            await refresh()
        } catch { handleRevocation(error); throw error }
    }

    public func claim(messageId: String, renew: Bool = false) async throws -> Bool {
        do { return try await client.claim(messageId: messageId, deviceId: deviceId, session: session, renew: renew) }
        catch { handleRevocation(error); throw error }
    }

    public func createInvite() async throws -> String {
        do { return try await client.createInvite(session: session) }
        catch { handleRevocation(error); throw error }
    }

    public func createDeviceInvite() async throws -> String {
        do { return try await client.createDeviceInvite(session: session) }
        catch { handleRevocation(error); throw error }
    }

    public func removeMember(id: String) async throws {
        do {
            try await client.removeMember(id: id, session: session)
            await refresh()
        } catch { handleRevocation(error); throw error }
    }

    public func refresh() async { _ = await fetchState(generation: generation) }

    @discardableResult
    private func fetchState(generation expected: Int) async -> Bool {
        guard !refreshing, !isRevoked else { return false }
        refreshing = true
        defer { refreshing = false }
        do {
            let next = try await client.state(session: session)
            guard generation == expected, !isRevoked, !Task.isCancelled else { return false }
            // Never let an older server response move the inbox backwards.
            if snapshot == nil || next.seq >= snapshot!.seq {
                snapshot = next
                onState?(next)
            }
            setStatus("已连接")
            return true
        } catch {
            guard generation == expected, !Task.isCancelled else { return false }
            if !handleRevocation(error) { setStatus("连接中断，正在重试…") }
            return false
        }
    }

    private func pollLoop(generation expected: Int) async {
        var wait = max(0.05, pollInterval)
        while isCurrent(expected) {
            let success = await fetchState(generation: expected)
            if !isCurrent(expected) { return }
            wait = success ? max(0.05, pollInterval) : min(max(pollInterval, retryMaximum), wait * 2)
            await pause(wait)
        }
    }

    private func presenceLoop(generation expected: Int) async {
        var wait = max(0.05, presenceInterval)
        while isCurrent(expected) {
            do {
                try await sendPresence()
                wait = max(0.05, presenceInterval)
            } catch {
                guard isCurrent(expected) else { return }
                if handleRevocation(error) { return }
                wait = min(max(presenceInterval, retryMaximum), wait * 2)
            }
            await pause(wait)
        }
    }

    private func sendPresence() async throws {
        let pulse = activityPulsePending
        activityPulsePending = false
        // Consume even on failure: retrying a past input as active now would invent recent activity.
        try await client.presence(deviceId: deviceId, active: pulse, visible: visible, session: session)
    }

    private func flush() {
        guard running, !isRevoked, flushTask == nil, !outbox.isEmpty else { return }
        let expectedGeneration = generation
        flushTask = Task { [weak self] in
            guard let self else { return }
            var retryWait: TimeInterval = 2
            defer { if self.generation == expectedGeneration { self.flushTask = nil } }
            while self.isCurrent(expectedGeneration), !self.outbox.isEmpty {
                var retryNeeded = false
                // Snapshot each pass: a rejected message cannot indefinitely block the next recipient.
                for message in self.outbox {
                    guard self.isCurrent(expectedGeneration) else { return }
                    do {
                        _ = try await self.client.send(message, session: self.session)
                        guard self.isCurrent(expectedGeneration) else { return }
                        self.outbox.removeAll { $0.clientId == message.clientId }
                        self.persistOutbox()
                    } catch {
                        guard self.isCurrent(expectedGeneration) else { return }
                        if self.handleRevocation(error) { return }
                        if let http = error as? GroupHTTPError, !http.isRetryable {
                            self.outbox.removeAll { $0.clientId == message.clientId }
                            self.failedMessages.append(message)
                            self.persistOutbox()
                            self.setStatus("有消息未能发送：" + http.localizedDescription)
                            self.onSendFailed?(message, http.localizedDescription)
                        } else {
                            retryNeeded = true
                            self.setStatus("消息已保存在本机，正在重试…")
                            // Respect endpoint-wide rate limits; other errors may be specific to this message.
                            if (error as? GroupHTTPError)?.status == 429 { break }
                        }
                    }
                }
                if self.isCurrent(expectedGeneration) { await self.refresh() }
                if retryNeeded {
                    await self.pause(retryWait)
                    retryWait = min(max(2, self.retryMaximum), retryWait * 2)
                } else { retryWait = 2 }
            }
        }
    }

    private func persistOutbox() {
        do { try outboxStore.save(pending: outbox, failed: failedMessages) }
        catch { setStatus("待发送记录保存失败；已送达消息会通过编号去重。") }
        onOutboxChanged?()
    }

    @discardableResult
    private func handleRevocation(_ error: Error) -> Bool {
        guard let http = error as? GroupHTTPError, http.isRevoked else { return false }
        guard !isRevoked else { return true }
        isRevoked = true
        stopTasks()
        snapshot = nil
        setStatus("群组访问已失效，请重新加入。")
        onRevoked?()
        return true
    }

    private func isCurrent(_ expected: Int) -> Bool { running && generation == expected && !isRevoked && !Task.isCancelled }
    private func setStatus(_ value: String) {
        guard status != value else { return }
        status = value
        onStatus?(value)
    }
    private func pause(_ seconds: TimeInterval) async {
        try? await Task.sleep(nanoseconds: UInt64(max(0.01, seconds) * 1_000_000_000))
    }
}
