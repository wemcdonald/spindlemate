import ActivityKit
import Foundation
import UIKit

/// Gives the server the tokens it needs to start and update the job's Live Activity.
@MainActor
final class JobActivities {
    static let shared = JobActivities()

    private var started = false
    private var watched: Set<String> = []
    /// The newest update token per job.
    private var tokens: [String: String] = [:]
    private var startToken: String?

    func start() {
        guard !started else { return }
        started = true
        if let t = Activity<JobAttributes>.pushToStartToken { startToken = hex(t) }
        Task {
            for await t in Activity<JobAttributes>.pushToStartTokenUpdates {
                startToken = hex(t)
                await send(["startToken": hex(t)])
            }
        }
        Task { for await a in Activity<JobAttributes>.activityUpdates { watch(a) } }
        for a in Activity<JobAttributes>.activities { watch(a) }
        #if DEBUG
        // `-demoJob toolchange` shows a Live Activity in that state, to look at without a server.
        if let phase = UserDefaults.standard.string(forKey: "demoJob").flatMap(JobAttributes.Phase.init(rawValue:)) {
            let state = JobAttributes.ContentState(phase: phase, percent: 42, endsAt: phase == .running ? Date.now.timeIntervalSince1970 + 2520 : nil,
                                                   detail: phase == .toolchange ? "Put T3 in the spindle" : nil)
            _ = try? Activity.request(attributes: JobAttributes(key: "demo", name: "bracket-op10.nc"), content: .init(state: state, staleDate: nil))
        }
        #endif
    }

    private func watch(_ a: Activity<JobAttributes>) {
        guard watched.insert(a.id).inserted else { return }
        let key = a.attributes.key
        Task {
            for await t in a.pushTokenUpdates {
                tokens[key] = hex(t)
                await send(["key": key, "updateToken": hex(t)])
            }
        }
    }

    /// After (re)registering: the server may not have these.
    func resend() async {
        if let startToken { await send(["startToken": startToken]) }
        for (key, t) in tokens { await send(["key": key, "updateToken": t]) }
    }

    private func send(_ body: [String: any Sendable]) async {
        guard Pairing.secret != nil else { return }
        // The app may have been woken only for this; ask for the seconds it takes.
        let task = UIApplication.shared.beginBackgroundTask()
        defer { UIApplication.shared.endBackgroundTask(task) }
        for wait in [0, 2, 5] {
            if wait > 0 { try? await Task.sleep(for: .seconds(wait)) }
            if (try? await API.call("PUT", "/api/push/live", body)) != nil { return }
        }
    }

    private func hex(_ d: Data) -> String { d.map { String(format: "%02x", $0) }.joined() }
}
