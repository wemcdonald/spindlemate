import AppIntents
import UserNotifications

/// The Live Activity's buttons. They run in the app's process, without opening it.
///
/// Pausing is always safe, so it works on a locked phone. Anything that makes the machine go
/// again asks for Face ID first.
struct PauseJobIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Pause the job"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    @Parameter(title: "Job") var key: String
    init() {}
    init(key: String) { self.key = key }

    func perform() async throws -> some IntentResult {
        await press("pause", key: key)
        return .result()
    }
}

struct ResumeJobIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Resume the job"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Job") var key: String
    init() {}
    init(key: String) { self.key = key }

    func perform() async throws -> some IntentResult {
        await press("resume", key: key)
        return .result()
    }
}

struct ContinueJobIntent: LiveActivityIntent {
    static let title: LocalizedStringResource = "Continue after the tool change"
    static let isDiscoverable = false
    static let authenticationPolicy: IntentAuthenticationPolicy = .requiresAuthentication

    @Parameter(title: "Job") var key: String
    init() {}
    init(key: String) { self.key = key }

    func perform() async throws -> some IntentResult {
        await press("continue", key: key)
        return .result()
    }
}

private func press(_ action: String, key: String) async {
    do { try await API.answer(key: key, action: action) } catch { await Failure.show(error, doing: action) }
}

/// A button that didn't work says so: a silent failure at a machine looks like success.
enum Failure {
    private static func id(_ action: String) -> String { "failure-\(action)" }
    static let all = ["continue", "cancel", "discard", "yes", "no", "start", "mark", "run", "pause", "resume"].map(id)

    static func show(_ error: any Error, doing action: String) async {
        let c = UNMutableNotificationContent()
        c.title = "\(action.capitalized) didn't go through"
        c.body = error.localizedDescription
        c.sound = .default
        c.interruptionLevel = .timeSensitive
        try? await UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id(action), content: c, trigger: nil))
    }
}
