import ActivityKit
import SwiftUI
import WidgetKit

@main
struct SpindlemateWidgets: WidgetBundle {
    var body: some Widget { JobActivityWidget() }
}

struct JobActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: JobAttributes.self) { context in
            JobCard(name: context.attributes.name, key: context.attributes.key, state: context.state, stale: context.isStale)
                .widgetURL(URL(string: "spindlemate://job"))
        } dynamicIsland: { context in
            let s = context.state
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(s.phase.label, systemImage: s.phase.icon).font(.headline).foregroundStyle(s.phase.tint)
                }
                DynamicIslandExpandedRegion(.trailing) { TimeLeft(state: s).font(.headline.monospacedDigit()) }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(verbatim: s.detail ?? context.attributes.name).font(.subheadline).lineLimit(2)
                        HStack(spacing: 12) {
                            Progress(state: s)
                            JobButton(key: context.attributes.key, phase: s.phase)
                        }
                    }
                }
            } compactLeading: {
                Image(systemName: s.phase.icon).foregroundStyle(s.phase.tint)
            } compactTrailing: {
                if s.phase == .running { TimeLeft(state: s).font(.caption.monospacedDigit()).frame(maxWidth: 52) } else { Text(s.phase.short).font(.caption).foregroundStyle(s.phase.tint) }
            } minimal: {
                if s.phase == .running {
                    ProgressView(value: min(max(s.percent, 0), 100), total: 100).progressViewStyle(.circular).tint(s.phase.tint)
                } else {
                    Image(systemName: s.phase.icon).foregroundStyle(s.phase.tint)
                }
            }
            .keylineTint(s.phase.tint)
            .widgetURL(URL(string: "spindlemate://job"))
        }
        .supplementalActivityFamilies([.small])
    }
}

struct JobCard: View {
    let name: String
    let key: String
    let state: JobAttributes.ContentState
    let stale: Bool
    @Environment(\.activityFamily) private var family

    var body: some View {
        VStack(alignment: .leading, spacing: family == .small ? 4 : 10) {
            HStack(alignment: .firstTextBaseline) {
                Label(state.phase.label, systemImage: state.phase.icon).font(.headline).foregroundStyle(state.phase.tint)
                Spacer()
                TimeLeft(state: state).font(.headline.monospacedDigit())
            }
            Text(verbatim: state.detail ?? name).font(.subheadline).lineLimit(2)
            HStack(spacing: 12) {
                Progress(state: state)
                if family != .small { JobButton(key: key, phase: state.phase) }
            }
            if stale, state.phase.active, family != .small {
                Text("No update for a while").font(.caption).foregroundStyle(.secondary)
            }
        }
        .padding(family == .small ? 8 : 16)
    }
}

struct Progress: View {
    let state: JobAttributes.ContentState

    var body: some View {
        HStack(spacing: 8) {
            ProgressView(value: min(max(state.percent, 0), 100), total: 100).tint(state.phase.tint)
            Text("\(Int(state.percent.rounded()))%").font(.caption.monospacedDigit()).foregroundStyle(.secondary)
        }
    }
}

/// A countdown while it runs, so it stays right between pushes.
struct TimeLeft: View {
    let state: JobAttributes.ContentState

    var body: some View {
        if state.phase == .running, let end = state.end, end > .now {
            Text(timerInterval: Date.now ... end, countsDown: true).multilineTextAlignment(.trailing)
        }
    }
}

struct JobButton: View {
    let key: String
    let phase: JobAttributes.Phase

    var body: some View {
        switch phase {
        case .running: Button(intent: PauseJobIntent(key: key)) { Label("Pause", systemImage: "pause.fill") }.tint(.primary)
        case .paused: Button(intent: ResumeJobIntent(key: key)) { Label("Resume", systemImage: "play.fill") }.tint(phase.tint)
        case .toolchange: Button(intent: ContinueJobIntent(key: key)) { Label("Continue", systemImage: "play.fill") }.tint(phase.tint)
        default: EmptyView()
        }
    }
}

extension JobAttributes.Phase {
    var active: Bool { self == .running || self == .paused || self == .toolchange }

    var label: LocalizedStringKey {
        switch self {
        case .running: "Running"
        case .paused: "Paused"
        case .toolchange: "Tool change"
        case .done: "Finished"
        case .failed: "Failed"
        case .aborted: "Stopped"
        case .ended: "Ended"
        }
    }

    var short: LocalizedStringKey {
        switch self {
        case .toolchange: "Tool"
        case .done: "Done"
        default: label
        }
    }

    var icon: String {
        switch self {
        case .running: "gearshape.fill"
        case .paused: "pause.fill"
        case .toolchange: "wrench.and.screwdriver.fill"
        case .done: "checkmark.circle.fill"
        case .failed: "exclamationmark.triangle.fill"
        case .aborted, .ended: "stop.fill"
        }
    }

    var tint: Color {
        switch self {
        case .running: Color(red: 0.22, green: 0.74, blue: 0.97)
        case .paused, .toolchange: Color(red: 1, green: 0.48, blue: 0.1)
        case .done: .green
        case .failed: .red
        case .aborted, .ended: .secondary
        }
    }
}
