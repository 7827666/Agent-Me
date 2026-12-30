import Foundation
import SwiftUI
import WidgetKit

// AgentMe is not sandboxed. This extension is, with read-only access to just
// the dedicated snapshot folder. Never read the manager's account database.
struct MuseProvider: TimelineProvider {
    private func current(at date: Date) -> MuseEntry {
        let missing = MuseEntry(date: date, summary: nil, updated: nil)
        guard let id = Bundle.main.bundleIdentifier, id.hasSuffix(".MuseWidget"),
              let home = getpwuid(getuid())?.pointee.pw_dir else { return missing }
        let host = id.dropLast(".MuseWidget".count)
        let url = URL(fileURLWithPath: String(cString: home), isDirectory: true)
            .appendingPathComponent("Library/Caches/\(host).muse-widget/snapshot.json")
        guard let attributes = try? url.resourceValues(forKeys: [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey, .isSymbolicLinkKey]),
              attributes.isRegularFile == true, attributes.isSymbolicLink != true,
              let size = attributes.fileSize, size <= 256 * 1024,
              let data = try? Data(contentsOf: url),
              let summary = try? JSONDecoder().decode(MuseSummary.self, from: data),
              summary.sessions.count <= 4,
              summary.validUntil.map({ $0 / 1000 > date.timeIntervalSince1970 }) ?? true else { return missing }
        return MuseEntry(date: date, summary: summary, updated: attributes.contentModificationDate)
    }

    func placeholder(in context: Context) -> MuseEntry {
        MuseEntry(date: .now, summary: .sample, updated: nil)
    }

    func getSnapshot(in context: Context, completion: @escaping (MuseEntry) -> Void) {
        completion(context.isPreview ? placeholder(in: context) : current(at: .now))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<MuseEntry>) -> Void) {
        let entry = current(at: .now)
        let interval: TimeInterval = entry.summary == nil ? 300 : 3600
        completion(Timeline(entries: entry.timeline(), policy: .after(entry.date.addingTimeInterval(interval))))
    }
}

@main
struct MuseWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "AgentMeMuse", provider: MuseProvider()) { entry in
            MuseBody(entry: entry)
                .containerBackground(.background, for: .widget)
        }
        .configurationDisplayName("Muse · AgentMe")
        .description(MuseSummary.prefersEnglish
            ? "Read the latest Muse reply, check quota and open quick replies."
            : "查看 Muse 的最新回复、剩余额度和重置时间，点按打开快捷回复。")
        .supportedFamilies([.systemMedium])
        .contentMarginsDisabled()
    }
}
