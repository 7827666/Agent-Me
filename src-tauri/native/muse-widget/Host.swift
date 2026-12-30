import Foundation
import WidgetKit

// Called by Rust on its blocking pool. Never wait on AppKit's event thread.
@_cdecl("agentme_widget_installed")
public func installed() -> Int32 {
    guard !Thread.isMainThread else { return -1 }
    let ready = DispatchSemaphore(value: 0)
    var result: Int32 = -1
    WidgetCenter.shared.getCurrentConfigurations { configurations in
        if case .success(let widgets) = configurations {
            result = widgets.contains { $0.kind == "AgentMeMuse" } ? 1 : 0
        }
        ready.signal()
    }
    return ready.wait(timeout: .now() + 3) == .success ? result : -1
}

@_cdecl("agentme_reload_widget")
public func reload() {
    WidgetCenter.shared.reloadTimelines(ofKind: "AgentMeMuse")
}
