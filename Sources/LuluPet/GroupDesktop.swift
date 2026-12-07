import AppKit
import SwiftUI
import LuluCore

/// Reuses the original transparent sprite windows. There is one visitor slot, keyed by message
/// identity, rather than by the character artwork. Two different users can both draw Lulu.
@MainActor
final class GroupDesktop {
    private let sprites = SpriteCatalog(root: resourcesRoot().appendingPathComponent("Sprites"))
    private let home: PetWindow
    private var visitor: PetWindow?
    private var bubble: NSPanel?
    private var memberID: String?
    private var character: PetCharacter?
    private var visitID: String?
    private var generation = 0
    private var hidden = false
    var openPanel: (() -> Void)?
    var onInteraction: (() -> Void)?

    init(defaults: UserDefaults) {
        home = PetWindow(defaults: defaults)
        home.onCompose = { [weak self] in self?.openPanel?() }
        home.onClick = { [weak self] in self?.home.showHearts(); self?.home.playOnce(.react) }
        home.onMoved = { [weak self] in self?.layout() }
        home.onInteraction = { [weak self] in self?.onInteraction?() }
        home.onScaleChosen = { [weak self] scale in
            defaults.set(scale, forKey: "groupPetScale")
            self?.visitor?.setPetScale(CGFloat(scale)); self?.layout()
        }
        let scale = defaults.double(forKey: "groupPetScale")
        if scale > 0 { home.setPetScale(CGFloat(scale)) }
    }
    func showHome(_ member: GroupMember) {
        if memberID != member.id || character != member.character {
            memberID = member.id; character = member.character
            let role = Role(rawValue: member.character.rawValue) ?? .lulu
            if let outfit = sprites.preferredOutfit(for: role) { home.setCharacter(sprites, character: role, outfit: outfit) }
            home.setMoodSign(member.name)
        }
        if !hidden && !home.isVisible { home.orderFrontRegardless() }
    }
    func present(_ message: GroupMessage, sender: GroupMember?, acknowledge: @escaping () -> Void) {
        clearVisit()
        generation += 1
        let epoch = generation
        visitID = message.id
        let pet = PetWindow(defaults: nil, isVisitor: true)
        visitor = pet
        let role = Role(rawValue: message.character.rawValue) ?? .lulu
        if let outfit = sprites.preferredOutfit(for: role) { pet.setCharacter(sprites, character: role, outfit: outfit) }
        pet.setPetScale(home.petScale)
        pet.setMoodSign(sender?.name ?? "小伙伴")
        pet.onMoved = { [weak self] in self?.layoutBubble() }
        pet.onClick = { [weak pet] in pet?.showHearts() }
        pet.onCompose = openPanel
        pet.onInteraction = { [weak self] in self?.onInteraction?() }
        let screen = NSScreen.screens.first { $0.frame.contains(home.frame.origin) } ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let target = max(visible.minX + 8, min(home.frame.minX - pet.frame.width - 14, visible.maxX - pet.frame.width - 8))
        let start = max(visible.minX - pet.frame.width, target - 340)
        pet.setFrameOrigin(NSPoint(x: start, y: home.frame.minY))
        pet.orderFrontRegardless()
        pet.run(toX: target, speed: 260) { [weak self, weak pet] in
            guard let self, self.generation == epoch, self.visitID == message.id else { return }
            pet?.playOnce(.happy)
            if message.kind == .poke { pet?.showHearts(); self.home.showHearts() }
            self.showBubble(message, name: sender?.name ?? "小伙伴", acknowledge: acknowledge)
        }
    }
    private func showBubble(_ message: GroupMessage, name: String, acknowledge: @escaping () -> Void) {
        let panel = NSPanel(contentRect: NSRect(x: 0, y: 0, width: 300, height: 150),
                            styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false; panel.backgroundColor = .clear; panel.hasShadow = true
        panel.isReleasedWhenClosed = false; panel.hidesOnDeactivate = false
        panel.level = .floating; panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        let view = NSHostingView(rootView: GroupArrivalView(name: name, text: Self.text(message), acknowledge: acknowledge))
        panel.contentView = view
        let size = view.fittingSize
        panel.setContentSize(NSSize(width: 300, height: max(120, min(size.height, 290))))
        bubble = panel; layoutBubble(); panel.orderFrontRegardless()
    }
    func clearVisit() {
        generation += 1; visitID = nil
        bubble?.orderOut(nil); bubble = nil
        visitor?.stopRunning(); visitor?.orderOut(nil); visitor = nil
    }
    private func layout() {
        guard let visitor, !visitor.isRunning else { return }
        let vf = (NSScreen.screens.first { $0.frame.contains(home.frame.origin) } ?? NSScreen.main)?.visibleFrame ?? .zero
        visitor.setFrameOrigin(NSPoint(x: max(vf.minX + 8, home.frame.minX - visitor.frame.width - 14), y: home.frame.minY))
        layoutBubble()
    }
    private func layoutBubble() {
        guard let bubble, let visitor else { return }
        let anchor = visitor.spriteScreenRect
        let vf = (NSScreen.screens.first { $0.frame.intersects(anchor) } ?? NSScreen.main)?.visibleFrame ?? .zero
        let x = max(vf.minX + 8, min(anchor.midX - bubble.frame.width / 2, vf.maxX - bubble.frame.width - 8))
        let y = min(anchor.maxY + 10, vf.maxY - bubble.frame.height - 8)
        bubble.setFrameOrigin(NSPoint(x: x, y: max(vf.minY + 8, y)))
    }
    func sent(to name: String) { home.playOnce(.wave); home.showToast("给\(name)送信啦") }
    func setHidden(_ value: Bool) {
        hidden = value
        if value { hide() }
        else if memberID != nil { home.orderFrontRegardless() }
    }
    func hide() { clearVisit(); home.orderOut(nil) }
    func reset() { hide(); memberID = nil; character = nil }
    /// App-owned view rendering for the opt-in integration test; never captures other applications.
    func saveTestViews(to directory: URL) throws {
        try GroupSmokeTest.render(home.contentView, to: directory.appendingPathComponent("mac-home-pet.png"))
        try GroupSmokeTest.render(visitor?.contentView, to: directory.appendingPathComponent("mac-visitor-pet.png"))
        try GroupSmokeTest.render(bubble?.contentView, to: directory.appendingPathComponent("mac-visitor-message.png"))
    }
    static func text(_ message: GroupMessage) -> String {
        switch message.kind {
        case .text: return message.text ?? ""
        case .poke: return "送你一颗爱心 ❤️"
        case .visit: return "来你的桌面坐一会儿 🐾"
        }
    }
}

private struct GroupArrivalView: View {
    let name: String
    let text: String
    let acknowledge: () -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("\(name) 来串门").font(.system(size: 13, weight: .bold, design: .rounded)).foregroundStyle(Color(red: 0.65, green: 0.3, blue: 0.12))
            ScrollView { Text(text).font(.system(size: 14)).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled) }.frame(maxHeight: 140)
            HStack { Spacer(); Button("收到 ❤️", action: acknowledge).buttonStyle(.borderedProminent).tint(.orange) }
        }.padding(16).frame(width: 300).fixedSize(horizontal: true, vertical: true)
            .background(Color(red: 1, green: 0.97, blue: 0.91)).clipShape(RoundedRectangle(cornerRadius: 18))
            .environment(\.colorScheme, .light)
    }
}
