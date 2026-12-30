import Foundation

// Compile together with Presentation.swift. No user cache, app launch or
// active WidgetKit installation is required to test the generated timeline.
@main
struct WidgetTimelineTests {
    static let start = Date(timeIntervalSince1970: 1_800_000_000)

    static func snapshot(remaining: Double, expires: Double? = nil) -> MuseEntry {
        let user = MuseSummary.Persona(
            route: String(repeating: "a", count: 64), name: "Test", avatar: nil,
            value: "40%", extra: false, percent: 40, reset: "—",
            resetAt: start.addingTimeInterval(remaining).timeIntervalSince1970 * 1000,
            observedAt: nil, region: "JP"
        )
        let summary = MuseSummary(language: "en", sessions: [user], preview: "Example",
                                  validUntil: expires.map { start.addingTimeInterval($0).timeIntervalSince1970 * 1000 })
        return MuseEntry(date: start, summary: summary, updated: nil)
    }

    static func main() {
        let days = snapshot(remaining: 48 * 3600 + 60).timeline()
        let primary = days[0].summary!.primary!
        precondition(days.count == 13 && days[1].date == start.addingTimeInterval(61))
        precondition(primary.countdown(at: start) == "2D")
        precondition(primary.countdown(at: days[1].date) == "1D23H")
        precondition(primary.flag == "🇯🇵")
        precondition(primary.link("open").absoluteString == "agentme-widget://open/" + primary.route)
        precondition(MuseSummary.sample.primary!.link("open") == MuseSummary.home)

        let short = snapshot(remaining: 53).timeline()
        precondition(short.count == 2)
        precondition(short[0].summary!.primary!.countdown(at: start) == "<1H")
        precondition(short[1].summary!.primary!.countdown(at: short[1].date) == "—")

        let expiring = snapshot(remaining: 7250, expires: 60).timeline()
        precondition(expiring.count == 3 && expiring.last!.date == start.addingTimeInterval(60))
        precondition(expiring.last!.summary == nil)
        let expired = snapshot(remaining: 7200, expires: -1).timeline()
        precondition(expired.count == 1 && expired[0].summary == nil)
        print("Muse widget timeline, expiry, gallery and link checks passed")
    }
}
