import SwiftUI
import WidgetKit

@main
struct FaceclawWidgets: WidgetBundle {
    var body: some Widget { LaunchWidget() }
}

/** A watch face button that opens the remote. It shows nothing that changes, so it never refreshes. */
struct LaunchWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: "launch", provider: LaunchProvider()) { _ in
            LaunchView()
                .widgetURL(URL(string: "faceclaw-watch://remote"))
                .containerBackground(.clear, for: .widget)
        }
        .configurationDisplayName("Glasses remote")
        .description("Opens the remote.")
        .supportedFamilies([.accessoryCircular, .accessoryCorner, .accessoryRectangular, .accessoryInline])
    }
}

private struct LaunchEntry: TimelineEntry {
    let date: Date
}

private struct LaunchProvider: TimelineProvider {
    func placeholder(in context: Context) -> LaunchEntry { LaunchEntry(date: .now) }

    func getSnapshot(in context: Context, completion: @escaping (LaunchEntry) -> Void) {
        completion(LaunchEntry(date: .now))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<LaunchEntry>) -> Void) {
        completion(Timeline(entries: [LaunchEntry(date: .now)], policy: .never))
    }
}

private struct LaunchView: View {
    @Environment(\.widgetFamily) private var family

    var body: some View {
        switch family {
        case .accessoryInline:
            Label("Glasses", systemImage: "eyeglasses")
        case .accessoryRectangular:
            Label("Glasses remote", systemImage: "eyeglasses")
                .font(.headline)
                .widgetAccentable()
        default:
            ZStack {
                AccessoryWidgetBackground()
                Image(systemName: "eyeglasses")
                    .font(.title2)
                    .widgetAccentable()
            }
            .accessibilityLabel("Glasses remote")
        }
    }
}
