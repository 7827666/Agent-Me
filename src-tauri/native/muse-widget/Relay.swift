import AppKit
import WidgetKit

// The widget belongs to this windowless accessory. A Link activates its
// containing application, which must never be the manager's regular window.
// The running manager and this child communicate through inherited pipes;
// neither the extension nor the relay has a command for recording or sending.
@main
final class MuseRelay: NSObject, NSApplicationDelegate {
    private static let kind = "AgentMeMuse"
    private let connected = CommandLine.arguments.dropFirst().first == "--bridge"

    static func main() {
        let app = NSApplication.shared
        let delegate = MuseRelay()
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard connected else {
            // Launch Services started us directly for a tap after AgentMe quit.
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { NSApp.terminate(nil) }
            return
        }
        DispatchQueue.global(qos: .utility).async {
            while let command = readLine() {
                switch command {
                case "check":
                    WidgetCenter.shared.getCurrentConfigurations { result in
                        switch result {
                        case .success(let list):
                            Self.report(list.contains { $0.kind == Self.kind } ? "installed" : "absent")
                        case .failure: Self.report("unknown")
                        }
                    }
                case "reload": WidgetCenter.shared.reloadTimelines(ofKind: Self.kind)
                default: break
                }
            }
            // Closing the manager closes stdin, even on an abnormal exit.
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    private static func report(_ line: String) {
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
    }

    static func accepts(_ url: URL) -> Bool {
        let text = url.absoluteString
        if text == "agentme-widget://home" || text == "agentme-widget://home/" { return true }
        guard let action = url.host, ["select", "next", "open", "expand"].contains(action) else { return false }
        let token = String(url.path.dropFirst())
        return token.utf8.count == 64 && token.allSatisfy(\.isHexDigit)
            && text == "agentme-widget://\(action)/\(token)"
    }

    func application(_ application: NSApplication, open urls: [URL]) {
        guard urls.count == 1, let url = urls.first, Self.accepts(url) else { return }
        if connected {
            Self.report(url.absoluteString)
            return
        }
        // Use precisely the containing AgentMe, even if several builds exist.
        let host = Bundle.main.bundleURL.deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        guard let id = Bundle(url: host)?.bundleIdentifier,
              Bundle.main.bundleIdentifier == id + ".MuseWidgetHost" else { return }
        let options = NSWorkspace.OpenConfiguration()
        // A portrait link can be stale. The manager will bring its window
        // forward only after verifying the login and the displayed page.
        options.activates = url.host == "home"
        options.addsToRecentItems = false
        options.allowsRunningApplicationSubstitution = false
        if !options.activates { options.arguments = ["--muse-widget-background"] }
        NSWorkspace.shared.open([url], withApplicationAt: host, configuration: options) { _, _ in
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }
}
