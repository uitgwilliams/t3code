import AppKit

@MainActor
final class HaloWatchPrompt: NSObject, NSWindowDelegate {
    private let alert = NSAlert()
    private var completion: ((Bool) -> Void)?

    init(completion: @escaping (Bool) -> Void) {
        self.completion = completion
        super.init()
        alert.messageText = NSLocalizedString("Sign in to Halo?", comment: "Halo Watch sign-in confirmation")
        alert.informativeText = NSLocalizedString(
            "Continue in your browser to allow read-only access to Halo tickets.",
            comment: "Halo Watch sign-in confirmation detail"
        )
        let approve = alert.addButton(withTitle: NSLocalizedString("Continue", comment: "Approve sign-in"))
        approve.target = self
        approve.action = #selector(accept)
        let cancel = alert.addButton(withTitle: NSLocalizedString("Cancel", comment: "Cancel sign-in"))
        cancel.target = self
        cancel.action = #selector(decline)
        alert.layout()
        approve.keyEquivalent = ""
        cancel.keyEquivalent = "\u{1b}"
        let window = alert.window
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.defaultButtonCell = nil
        window.center()
        if #available(macOS 14, *) {
            NSApp.activate()
        } else {
            NSApp.activate(ignoringOtherApps: true)
        }
        window.makeKeyAndOrderFront(nil)
    }

    func dismiss() {
        completion = nil
        alert.window.orderOut(nil)
    }

    @objc private func accept() { finish(true) }
    @objc private func decline() { finish(false) }
    func windowWillClose(_ notification: Notification) { finish(false) }

    private func finish(_ accepted: Bool) {
        let callback = completion
        dismiss()
        callback?(accepted)
    }
}
