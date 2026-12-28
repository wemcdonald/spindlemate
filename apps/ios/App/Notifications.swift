import UIKit
import UserNotifications

/// What the server puts in a push beside Apple's own fields.
struct PushInfo: Equatable, Sendable {
    var key: String
    var kind: String
    var planId: String?

    init?(_ userInfo: [AnyHashable: Any]) {
        guard let sm = userInfo["sm"] as? [String: Any], let key = sm["key"] as? String, let kind = sm["kind"] as? String else { return nil }
        self.key = key
        self.kind = kind
        planId = sm["planId"] as? String
    }
}

@MainActor
enum Notifications {
    static var token: String?
    private static var center: UNUserNotificationCenter { .current() }

    static func status() async -> UNAuthorizationStatus { await center.notificationSettings().authorizationStatus }

    /// Asks once (iOS shows the question only the first time), then gets this phone's push token.
    static func ask() async {
        if await status() == .notDetermined { _ = try? await center.requestAuthorization(options: [.alert, .badge, .sound]) }
        UIApplication.shared.registerForRemoteNotifications()
    }

    /// The buttons, by the categories the server names (PushCategory in packages/protocol/src/push.ts).
    /// Whatever can move the machine needs the phone unlocked.
    static func addButtons() {
        func button(_ id: String, _ title: String, _ icon: String, _ options: UNNotificationActionOptions = []) -> UNNotificationAction {
            UNNotificationAction(identifier: id, title: title, options: options, icon: UNNotificationActionIcon(systemImageName: icon))
        }
        let go: UNNotificationActionOptions = [.authenticationRequired]
        let no = button("no", "No", "xmark")
        let sets: [String: [UNNotificationAction]] = [
            "TOOL": [button("continue", "Tool is in: continue", "play.fill", go)],
            "CONFIRM": [button("continue", "Continue", "play.fill", go), button("cancel", "Cancel the plan", "xmark", [.destructive])],
            "PLAN": [button("review", "Review", "doc.text", [.foreground]), button("discard", "Discard", "trash", [.destructive, .authenticationRequired])],
            "YESNO": [button("yes", "Yes", "checkmark", go), button("no", "No", "xmark", go)],
            "START": [button("start", "Start", "play.fill", go)],
            "MARK": [button("mark", "Yes, mark it", "checkmark", go), no],
            "RUNCODE": [button("run", "Run it", "terminal", go), no],
            "INFO": [],
        ]
        center.setNotificationCategories(Set(sets.map { UNNotificationCategory(identifier: $0.key, actions: $0.value, intentIdentifiers: []) }))
    }

    /// Clears notifications whose request was answered, here or anywhere else.
    static func clear(_ gone: (PushInfo) -> Bool) async {
        let ids = await center.deliveredNotifications().filter { PushInfo($0.request.content.userInfo).map(gone) ?? false }.map(\.request.identifier)
        center.removeDeliveredNotifications(withIdentifiers: ids)
    }

    /// Everything not still waiting has been answered or seen.
    static func reconcile() async {
        guard Pairing.secret != nil, let (json, _) = try? await API.call("GET", "/api/push/waiting") else { return }
        let keys = Set(json["keys"] as? [String] ?? [])
        await clear { !keys.contains($0.key) }
        try? await center.setBadgeCount(json["badge"] as? Int ?? 0)
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(_ app: UIApplication, didFinishLaunchingWithOptions _: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        Notifications.addButtons()
        // Also runs when a push wakes the app to start a job's Live Activity.
        JobActivities.shared.start()
        return true
    }

    func application(_: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken data: Data) {
        let token = data.map { String(format: "%02x", $0) }.joined()
        guard token != Notifications.token else { return }
        Notifications.token = token
        AppModel.shared.register()
    }

    func application(_: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        NSLog("Push registration failed: \(error.localizedDescription)")
    }

    /// The server's silent push: these were answered.
    func application(_: UIApplication, didReceiveRemoteNotification info: [AnyHashable: Any]) async -> UIBackgroundFetchResult {
        guard let sm = info["sm"] as? [String: Any], let resolved = sm["resolved"] as? [String] else { return .noData }
        let badge = sm["badge"] as? Int
        await Notifications.clear { resolved.contains($0.key) }
        if let badge { try? await UNUserNotificationCenter.current().setBadgeCount(badge) }
        return .newData
    }

    /// The server already holds a notification back while you use the app, so one that still comes is worth showing.
    nonisolated func userNotificationCenter(_: UNUserNotificationCenter, willPresent _: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound, .badge]
    }

    nonisolated func userNotificationCenter(_: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let info = PushInfo(response.notification.request.content.userInfo) else { return }
        let action = response.actionIdentifier
        switch action {
        case UNNotificationDismissActionIdentifier:
            return
        case UNNotificationDefaultActionIdentifier, "review":
            await MainActor.run { AppModel.shared.open(OpenRequest(key: info.key, kind: info.kind, planId: info.planId)) }
        default:
            do { try await API.answer(key: info.key, action: action) } catch { await Failure.show(error, doing: action) }
            await Notifications.reconcile()
        }
    }
}
