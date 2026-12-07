import AppKit
import SwiftUI
import Security
import LuluCore
import LuluSync

/// The multiplayer prototype has its own lifecycle and storage. The legacy pair channel is never
/// running in this mode, so a group event cannot be mistaken for a two-person collision.
@MainActor
final class GroupAppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var model: GroupModel!
    private var panel: NSWindow!
    private var desktop: GroupDesktop!
    private var status: NSStatusItem!
    private var timer: Timer?
    private var inputMonitor: Any?
    private let fullscreen = FullscreenWatcher()

    func applicationDidFinishLaunching(_ notification: Notification) {
        AppMenus.install()
        let args = CommandLine.arguments
        let profile = args.firstIndex(of: "--profile").flatMap { $0 + 1 < args.count ? args[$0 + 1] : nil } ?? "friends"
        let smokeTest = args.contains("--group-smoke-test")
        model = GroupModel(profile: profile, persistSession: !smokeTest)
        desktop = GroupDesktop(defaults: model.defaults)
        desktop.openPanel = { [weak self] in self?.showPanel() }
        desktop.onInteraction = { [weak self] in self?.model.noteActivity() }
        model.onIdentity = { [weak self] member in self?.desktop.showHome(member) }
        model.onVisit = { [weak self] message, sender in
            self?.desktop.present(message, sender: sender) { [weak self] in self?.model.acknowledge(message.id) }
        }
        model.onClearVisit = { [weak self] in self?.desktop.clearVisit() }
        model.onSent = { [weak self] name in self?.desktop.sent(to: name) }
        model.onLogout = { [weak self] in self?.desktop.reset() }

        panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 590),
                         styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        panel.title = "LuluPet · 小伙伴"
        panel.minSize = NSSize(width: 720, height: 560)
        panel.contentView = NSHostingView(rootView: GroupHomeView(model: model))
        panel.isReleasedWhenClosed = false
        panel.delegate = self
        panel.center()
        status = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        status.button?.title = "🍊"
        status.button?.toolTip = "LuluPet 小伙伴"
        let menu = NSMenu()
        let show = menu.addItem(withTitle: "小伙伴…", action: #selector(showPanel), keyEquivalent: "")
        show.target = self
        menu.addItem(.separator())
        menu.addItem(withTitle: "退出", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "")
        status.menu = menu
        showPanel()
        model.restore()
        inputMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown, .scrollWheel]) { [weak self] event in
            MainActor.assumeIsolated { self?.model.noteActivity() }
            return event
        }
        fullscreen.onChange = { [weak self] hidden in
            self?.model.setPresentationHidden(hidden)
            self?.desktop.setHidden(hidden)
        }
        fullscreen.start()
        timer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.model.updateActivity(active: false,
                                          visible: !self.model.paused)
            }
        }
        if let i = args.firstIndex(of: "--group-smoke-test"), i + 1 < args.count {
            let destination = URL(fileURLWithPath: args[i + 1])
            Task { await GroupSmokeTest.run(model: model, panel: panel, desktop: desktop, destination: destination) }
        }
    }

    @objc func showPanel() {
        DockPresence.shared.acquire("group")
        panel.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        model?.updateActivity(active: true, visible: true)
    }
    func windowWillClose(_ notification: Notification) { DockPresence.shared.release("group") }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showPanel(); return true
    }
    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate(); fullscreen.stop()
        if let inputMonitor { NSEvent.removeMonitor(inputMonitor) }
        model.shutdown(); desktop.hide()
    }
}

private enum GroupCredentialStore {
    struct Saved: Codable { var server: String; var session: GroupSession }
    private static let service = "com.lulupet.multiplayer.session"
    static func read(_ profile: String) -> Saved? {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                               kSecAttrService as String: service, kSecAttrAccount as String: profile,
                               kSecReturnData as String: true, kSecMatchLimit as String: kSecMatchLimitOne]
        var result: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &result) == errSecSuccess, let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(Saved.self, from: data)
    }
    static func write(_ value: Saved?, profile: String) throws {
        let q: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
                               kSecAttrService as String: service, kSecAttrAccount as String: profile]
        guard let value else { SecItemDelete(q as CFDictionary); return }
        let data = try JSONEncoder().encode(value)
        let update = SecItemUpdate(q as CFDictionary, [kSecValueData as String: data] as CFDictionary)
        if update == errSecSuccess { return }
        var add = q
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let code = update == errSecItemNotFound ? SecItemAdd(add as CFDictionary, nil) : update
        guard code == errSecSuccess else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(code)) }
    }
}

@MainActor
final class GroupModel: ObservableObject {
    @Published var server = "http://127.0.0.1:8765"
    @Published var name = ""
    @Published var character = PetCharacter.lulu
    @Published var roomName = "我们的桌面小院"
    @Published var code = ""
    @Published var entry = 0
    @Published var snapshot: GroupSnapshot?
    @Published var selectedID = ""
    @Published var draft = ""
    @Published var busy = false
    @Published var status = "尚未连接"
    @Published var error = ""
    @Published var shareCode = ""
    @Published var shareKind = "邀请朋友"
    @Published var pendingCount = 0
    @Published var currentVisit: GroupMessage?
    @Published var paused = false {
        didSet {
            channel?.setActivity(active: false, visible: !paused && !presentationHidden)
            if paused { abandonVisit() }
            else { processNext() }
        }
    }
    let defaults: UserDefaults
    private let profile: String
    private let persistSession: Bool
    private let deviceID: String
    private var channel: GroupChannel?
    private var session: GroupSession?
    private var queue = GroupVisitQueue()
    private var claiming = false
    private var flushingReads = false
    private var acknowledged = Set<String>()
    private var epoch = 0
    private var leaseTask: Task<Void, Never>?
    private var presentationHidden = false
    private var lastActivity = Date.distantPast
    var onIdentity: ((GroupMember) -> Void)?
    var onVisit: ((GroupMessage, GroupMember?) -> Void)?
    var onClearVisit: (() -> Void)?
    var onSent: ((String) -> Void)?
    var onLogout: (() -> Void)?

    init(profile: String, persistSession: Bool = true) {
        self.profile = profile
        self.persistSession = persistSession
        defaults = UserDefaults(suiteName: "com.lulupet.multiplayer.\(profile)")!
        deviceID = defaults.string(forKey: "deviceID") ?? UUID().uuidString
        defaults.set(deviceID, forKey: "deviceID")
        name = defaults.string(forKey: "name") ?? ""
        server = defaults.string(forKey: "server") ?? server
    }
    var selfMember: GroupMember? { snapshot?.members.first { $0.id == snapshot?.selfId } }
    var friends: [GroupMember] { snapshot?.members.filter { $0.id != snapshot?.selfId } ?? [] }
    var selected: GroupMember? { friends.first { $0.id == selectedID } }
    var messages: [GroupMessage] {
        snapshot?.messages.filter { ($0.from == selectedID && $0.to == snapshot?.selfId) || ($0.to == selectedID && $0.from == snapshot?.selfId) } ?? []
    }
    var unread: Int { snapshot?.messages.filter { $0.to == snapshot?.selfId && $0.readAt == nil && !acknowledged.contains($0.id) }.count ?? 0 }
    private var acknowledgementKey: String { "acknowledged.\(session?.memberId ?? "none")" }
    func restore() {
        guard persistSession else { return }
        guard let saved = GroupCredentialStore.read(profile) else { return }
        server = saved.server
        connect(saved.session)
    }
    func enter() {
        guard !busy else { return }
        guard let url = URL(string: server.trimmingCharacters(in: .whitespacesAndNewlines)),
              ["http", "https"].contains(url.scheme ?? ""), url.host != nil else { error = "请输入完整的服务地址"; return }
        if entry != 2 && name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { error = "先取一个昵称吧"; return }
        server = url.absoluteString
        busy = true; error = ""
        let client = GroupClient(baseURL: url)
        let endpoint = url.absoluteString, enteredName = name, enteredRoom = roomName
        let enteredCode = code.trimmingCharacters(in: .whitespacesAndNewlines)
        let enteredCharacter = character, enteredMode = entry
        let expectedEpoch = epoch
        Task {
            defer { busy = false }
            do {
                let value: GroupSession
                switch enteredMode {
                case 1: value = try await client.join(inviteCode: enteredCode, name: enteredName, character: enteredCharacter, deviceId: deviceID)
                case 2: value = try await client.attach(deviceCode: enteredCode, deviceId: deviceID)
                default: value = try await client.createRoom(roomName: enteredRoom, name: enteredName, character: enteredCharacter, deviceId: deviceID)
                }
                guard expectedEpoch == epoch else { return }
                server = endpoint
                connect(value)
                do { if persistSession { try GroupCredentialStore.write(.init(server: endpoint, session: value), profile: profile) } }
                catch { self.error = "已连接，但登录信息未能存入钥匙串；退出后需要重新连接。" }
            } catch { if expectedEpoch == epoch { self.error = error.localizedDescription } }
        }
    }
    private func connect(_ value: GroupSession) {
        guard let url = URL(string: server) else { return }
        shutdown(); epoch += 1
        let generation = epoch
        session = value; queue.reset(); currentVisit = nil
        claiming = false; flushingReads = false
        acknowledged = Set(defaults.stringArray(forKey: acknowledgementKey) ?? [])
        defaults.set(server, forKey: "server"); defaults.set(name, forKey: "name")
        let folder = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("LuluPet/Multiplayer/\(profile)/\(value.memberId)")
        let ch = GroupChannel(client: GroupClient(baseURL: url), session: value, deviceId: deviceID,
                              outboxURL: folder.appendingPathComponent("outbox.json"))
        channel = ch
        ch.onState = { [weak self, weak ch] state in
            guard let self, let ch, self.epoch == generation else { return }
            self.snapshot = state; self.pendingCount = ch.pendingCount
            if !self.friends.contains(where: { $0.id == self.selectedID }) { self.selectedID = self.friends.first?.id ?? "" }
            if let me = self.selfMember { self.onIdentity?(me) }
            self.queue.reconcile(snapshot: state)
            for id in self.acknowledged { self.queue.finish(id: id) }
            if let current = self.currentVisit, self.queue.current?.id != current.id {
                self.currentVisit = nil; self.onClearVisit?()
            }
            self.flushReads(); self.processNext()
        }
        ch.onStatus = { [weak self, weak ch] text in
            guard let ch, self?.epoch == generation else { return }
            self?.status = text; self?.pendingCount = ch.pendingCount
        }
        ch.onOutboxChanged = { [weak self, weak ch] in
            guard self?.epoch == generation else { return }
            self?.pendingCount = ch?.pendingCount ?? 0
        }
        ch.onSendFailed = { [weak self] message, reason in
            guard self?.epoch == generation else { return }
            self?.error = reason
            if message.kind == .text, message.to == self?.selectedID, self?.draft.isEmpty == true { self?.draft = message.text ?? "" }
        }
        ch.onRevoked = { [weak self] in
            guard self?.epoch == generation else { return }
            self?.logout(); self?.error = "当前登录已失效或你已被移出小院，请重新加入。"
        }
        ch.start()
        if let invite = value.inviteCode { shareCode = invite; shareKind = "邀请朋友" }
    }
    func updateActivity(active: Bool, visible: Bool) {
        channel?.setActivity(active: active && !paused && !presentationHidden, visible: visible && !paused && !presentationHidden)
        guard let current = currentVisit, let channel, !paused, !presentationHidden else { return }
        let generation = epoch
        let deadline = ContinuousClock.now.advanced(by: .seconds(40))
        Task {
            do {
                let held = try await channel.claim(messageId: current.id, renew: true)
                guard generation == epoch, currentVisit?.id == current.id else { return }
                if held { armLease(deadline, messageID: current.id) }
                else { abandonVisit() }
            } catch { /* The existing local lease timer still expires, even while disconnected. */ }
        }
    }
    func noteActivity() {
        guard Date().timeIntervalSince(lastActivity) >= 2 else { return }
        lastActivity = Date()
        channel?.setActivity(active: true, visible: !paused && !presentationHidden)
    }
    func setPresentationHidden(_ hidden: Bool) {
        presentationHidden = hidden
        channel?.setActivity(active: false, visible: !hidden && !paused)
        if hidden { abandonVisit() } else { processNext() }
    }
    private func abandonVisit() {
        leaseTask?.cancel(); leaseTask = nil
        onClearVisit?(); queue.deferCurrent(); currentVisit = nil
    }
    private func armLease(_ deadline: ContinuousClock.Instant, messageID: String) {
        leaseTask?.cancel()
        let generation = epoch
        leaseTask = Task { [weak self] in
            do { try await Task.sleep(until: deadline, clock: .continuous) } catch { return }
            guard let self, generation == self.epoch, self.currentVisit?.id == messageID else { return }
            self.abandonVisit()
        }
    }
    func send(_ kind: GroupMessageKind) {
        guard let channel, let selected else { return }
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        if kind == .text && text.isEmpty { return }
        if kind == .text && text.utf16.count > 500 { error = "每条消息最多 500 个字符，请分开发送。"; return }
        noteActivity()
        let before = channel.pendingCount
        _ = channel.send(to: selected.id, kind: kind, text: kind == .text ? text : nil)
        pendingCount = channel.pendingCount
        if pendingCount > before {
            if kind == .text { draft = "" }
            onSent?(selected.name)
        }
    }
    private func processNext() {
        guard !paused, !presentationHidden, !claiming, currentVisit == nil, let message = queue.next, let channel else { return }
        claiming = true
        let generation = epoch
        let deadline = ContinuousClock.now.advanced(by: .seconds(40))
        Task {
            defer { if generation == epoch { claiming = false } }
            do {
                let claimed = try await channel.claim(messageId: message.id)
                guard generation == epoch, !paused, !presentationHidden, claimed, ContinuousClock.now < deadline,
                      let current = queue.begin(id: message.id) else { return }
                currentVisit = current
                armLease(deadline, messageID: current.id)
                onVisit?(current, snapshot?.members.first { $0.id == current.from })
            } catch { /* Snapshot polling will retry; the message remains unread on the server. */ }
        }
    }
    func acknowledge(_ id: String) {
        acknowledged.insert(id)
        defaults.set(Array(acknowledged), forKey: acknowledgementKey)
        queue.finish(id: id)
        if currentVisit?.id == id { leaseTask?.cancel(); currentVisit = nil; onClearVisit?() }
        flushReads(); processNext()
        objectWillChange.send()
    }
    private func flushReads() {
        guard !flushingReads, let channel, !acknowledged.isEmpty else { return }
        let ids = Array(acknowledged.prefix(200))
        let generation = epoch
        flushingReads = true
        Task {
            defer { if generation == epoch { flushingReads = false } }
            do {
                try await channel.markRead(messageIds: ids)
                guard generation == epoch else { return }
                acknowledged.subtract(ids)
                defaults.set(Array(acknowledged), forKey: acknowledgementKey)
            } catch { /* Locally acknowledged IDs remain durable until the server accepts them. */ }
        }
    }
    func invite(device: Bool = false) {
        guard let channel else { return }
        error = ""
        let generation = epoch
        Task {
            do {
                let value = try await (device ? channel.createDeviceInvite() : channel.createInvite())
                guard generation == epoch else { return }
                shareCode = value; shareKind = device ? "连接我的另一台设备" : "邀请朋友"
            } catch { if generation == epoch { self.error = error.localizedDescription } }
        }
    }
    func remove(_ member: GroupMember) {
        guard let channel else { return }
        let generation = epoch
        Task { do { try await channel.removeMember(id: member.id) } catch { if generation == epoch { self.error = error.localizedDescription } } }
    }
    func logout() {
        shutdown(); epoch += 1; channel = nil; session = nil; snapshot = nil
        queue.reset(); currentVisit = nil; shareCode = ""; error = ""; status = "尚未连接"
        claiming = false; flushingReads = false; acknowledged = []
        if persistSession { try? GroupCredentialStore.write(nil, profile: profile) }
        onClearVisit?(); onLogout?()
    }
    func shutdown() { leaseTask?.cancel(); channel?.stop() }
}

private struct GroupHomeView: View {
    @ObservedObject var model: GroupModel
    @State private var removing: GroupMember?
    private let accent = Color(red: 0.75, green: 0.36, blue: 0.16)
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 5) {
                    Text(model.snapshot?.roomName ?? "给桌面，添几个小伙伴").font(.system(size: 24, weight: .bold, design: .rounded))
                    Text(model.snapshot == nil ? "每人一只桌宠，带着消息来串门。" : "\(model.snapshot?.members.count ?? 0) 位伙伴 · \(model.unread) 条未读")
                        .font(.callout).foregroundStyle(.secondary)
                }
                Spacer()
                Text("🍊").font(.system(size: 38))
            }.padding(24)
            Divider()
            if model.snapshot == nil { setup } else { room }
            if !model.error.isEmpty {
                Text(model.error).font(.callout).foregroundStyle(.red).textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading).padding(12).background(Color.red.opacity(0.06))
            }
            HStack {
                Circle().fill(model.status == "已连接" ? Color.green : Color.gray).frame(width: 6, height: 6)
                Text(model.status)
                if model.pendingCount > 0 { Text("· \(model.pendingCount) 条待发送") }
                Spacer()
                Text("小伙伴 · 预览版")
            }.font(.caption).foregroundStyle(.secondary).padding(12)
        }
        .background(Color(nsColor: .windowBackgroundColor))
        .tint(accent)
        .alert("移出这位伙伴？", isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } })) {
            Button("取消", role: .cancel) { removing = nil }
            Button("移出", role: .destructive) { if let member = removing { model.remove(member) }; removing = nil }
        } message: { Text("移出后，对方的所有设备将失去小院访问权限。") }
    }
    private var setup: some View {
        VStack(alignment: .leading, spacing: 18) {
            Picker("进入方式", selection: $model.entry) {
                Text("创建小院").tag(0); Text("加入朋友").tag(1); Text("连接我的设备").tag(2)
            }.pickerStyle(.segmented)
            LabeledContent("服务地址") { TextField("http://127.0.0.1:8765", text: $model.server).textFieldStyle(.roundedBorder) }
            Text("本机试用使用默认地址；与朋友联机时，填写同一个服务地址。")
                .font(.caption).foregroundStyle(.secondary)
            if model.entry != 2 {
                LabeledContent("你的昵称") { TextField("大家怎么称呼你", text: $model.name).textFieldStyle(.roundedBorder) }
                Picker("你的桌宠", selection: $model.character) {
                    Text("噜噜").tag(PetCharacter.lulu); Text("噜妹").tag(PetCharacter.lumei)
                }.pickerStyle(.segmented)
            }
            if model.entry == 0 {
                LabeledContent("小院名字") { TextField("小院名字", text: $model.roomName).textFieldStyle(.roundedBorder) }
            } else {
                LabeledContent(model.entry == 1 ? "邀请口令" : "设备口令") {
                    TextField("粘贴一次性口令", text: $model.code).textFieldStyle(.roundedBorder)
                }
            }
            Button { model.enter() } label: {
                HStack { if model.busy { ProgressView().controlSize(.small) }; Text(model.entry == 0 ? "创建我的小院" : "连接小院").frame(maxWidth: .infinity) }
                    .padding(.vertical, 6)
            }.buttonStyle(.borderedProminent).disabled(model.busy)
            Spacer(minLength: 0)
        }.padding(28).frame(maxWidth: 540).frame(maxWidth: .infinity).disabled(model.busy)
    }
    private var room: some View {
        HSplitView {
            VStack(alignment: .leading, spacing: 12) {
                if let me = model.selfMember {
                    Text("\(me.character == .lulu ? "🟠" : "🌸") \(me.name) · 我").font(.headline)
                }
                Toggle("暂停来访", isOn: $model.paused).toggleStyle(.switch).controlSize(.small)
                Divider()
                Text("小伙伴").font(.caption).foregroundStyle(.secondary)
                ScrollView {
                    VStack(spacing: 6) {
                        ForEach(model.friends, id: \.id) { member in
                            Button { model.selectedID = member.id } label: {
                                HStack {
                                    Text(member.character == .lulu ? "🟠" : "🌸")
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(member.name).fontWeight(.medium)
                                        Text(member.online ? "在线" : "离线 · 消息会保留").font(.caption2).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if member.online { Circle().fill(.green).frame(width: 6, height: 6) }
                                }.padding(10).background(model.selectedID == member.id ? accent.opacity(0.12) : Color.clear)
                                    .clipShape(RoundedRectangle(cornerRadius: 10))
                            }.buttonStyle(.plain)
                                .contextMenu { if model.selfMember?.owner == true { Button("移出小院…", role: .destructive) { removing = member } } }
                        }
                    }
                }
                if model.selfMember?.owner == true { Button("＋ 邀请朋友") { model.invite() } }
                Button("连接我的另一台设备") { model.invite(device: true) }.font(.caption)
                Button("退出此设备登录") { model.logout() }.font(.caption).foregroundStyle(.secondary)
            }.padding(16).frame(minWidth: 210, idealWidth: 230, maxWidth: 260)
            VStack(alignment: .leading, spacing: 12) {
                if !model.shareCode.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack { Text(model.shareKind).font(.headline); Spacer(); Button("收起") { model.shareCode = "" }.font(.caption) }
                        Text(model.shareCode).font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                        HStack {
                            Text("10 分钟内有效，只能使用一次").font(.caption).foregroundStyle(.secondary)
                            Spacer()
                            Button("复制") { NSPasteboard.general.clearContents(); NSPasteboard.general.setString(model.shareCode, forType: .string) }
                        }
                    }.padding(12).background(accent.opacity(0.08)).clipShape(RoundedRectangle(cornerRadius: 12))
                }
                if let friend = model.selected {
                    HStack { Text("给 \(friend.name) 传话").font(.title3.bold()); Spacer(); Text("只有你们两人可见").font(.caption).foregroundStyle(.secondary) }
                    ScrollViewReader { proxy in
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 10) {
                                ForEach(model.messages, id: \.id) { message in
                                    let mine = message.from == model.snapshot?.selfId
                                    VStack(alignment: .leading, spacing: 5) {
                                        HStack { Text(mine ? "我" : friend.name).font(.caption.bold()); Spacer(); Text(message.readAt == nil ? (mine ? "已发送" : "未读") : "已读").font(.caption2).foregroundStyle(.secondary) }
                                        Text(GroupDesktop.text(message)).textSelection(.enabled)
                                        if !mine && message.readAt == nil { Button("收到 ✓") { model.acknowledge(message.id) }.font(.caption) }
                                    }.padding(12).frame(maxWidth: .infinity, alignment: .leading)
                                        .background(mine ? accent.opacity(0.1) : Color(nsColor: .controlBackgroundColor))
                                        .clipShape(RoundedRectangle(cornerRadius: 10)).id(message.id)
                                }
                            }.padding(.vertical, 6)
                        }.onChange(of: model.messages.count) { _, _ in if let last = model.messages.last { proxy.scrollTo(last.id, anchor: .bottom) } }
                    }
                    HStack {
                        Button("❤️ 送爱心") { model.send(.poke) }
                        Button("🐾 去串门") { model.send(.visit) }
                        Spacer()
                    }
                    HStack {
                        TextField("想说点什么…", text: $model.draft).textFieldStyle(.roundedBorder).onSubmit { model.send(.text) }
                        Button("发送") { model.send(.text) }.buttonStyle(.borderedProminent).disabled(model.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                } else {
                    Spacer()
                    VStack(spacing: 10) {
                        Text("🏡").font(.system(size: 46))
                        Text("小院准备好了").font(.title2.bold())
                        Text("把邀请口令发给朋友，等第一位小伙伴来敲门。")
                            .foregroundStyle(.secondary).multilineTextAlignment(.center)
                    }.frame(maxWidth: .infinity)
                    Spacer()
                }
            }.padding(20).frame(minWidth: 400)
        }
    }
}
