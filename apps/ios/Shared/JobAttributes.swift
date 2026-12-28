import ActivityKit
import Foundation

/// The running job's Live Activity. The server starts, updates and ends it with pushes; the JSON
/// keys are the contract with packages/server/src/push/service.ts.
struct JobAttributes: ActivityAttributes {
    /// Names this job; the buttons send it back so an old activity can't act on a new job.
    var key: String
    var name: String

    struct ContentState: Codable, Hashable {
        var phase: Phase
        var percent: Double
        /// Unix seconds. (A Date would decode as seconds since 2001.)
        var endsAt: Double?
        var detail: String?

        var end: Date? { endsAt.map(Date.init(timeIntervalSince1970:)) }
    }

    enum Phase: String, Codable {
        case running, paused, toolchange, done, failed, aborted, ended

        /// A phase this build doesn't know is shown as over, without buttons.
        init(from decoder: Decoder) throws {
            self = Phase(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .ended
        }
    }
}
