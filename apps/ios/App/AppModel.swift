import Observation
import UIKit
import UserNotifications
import WebKit

/// What a tap on a notification or the Live Activity asks the page to show.
struct OpenRequest: Equatable, Sendable {
    var key: String?
    var kind: String?
    var planId: String?
}

@MainActor @Observable
final class AppModel {
    static let shared = AppModel()

    private(set) var server = Pairing.server
    /// The page has drawn itself.
    private(set) var pageReady = false
    /// Why the page didn't load.
    private(set) var problem: String?
    /// The page's theme, so the status bar matches it.
    private(set) var dark: Bool?

    @ObservationIgnored weak var web: WKWebView?
    @ObservationIgnored private var pending: OpenRequest?
    @ObservationIgnored private var signedIn = false
    @ObservationIgnored private var triedDevice = false
    @ObservationIgnored private var registering: Task<Void, Never>?
    @ObservationIgnored private var again = false

    // MARK: server

    func connect(to url: URL) {
        if url != Pairing.server { Pairing.forget() }
        Pairing.server = url
        reset()
        server = url
    }

    func changeServer() {
        Pairing.server = nil
        Task { await unregister() }
        reset()
        server = nil
    }

    private func reset() {
        pageReady = false
        problem = nil
        signedIn = false
        triedDevice = false
    }

    func retry() {
        guard let server else { return }
        problem = nil
        pageReady = false
        web?.load(URLRequest(url: server))
    }

    func failed(_ message: String) { problem = message }

    /// A page that never says it's ready (a server older than this app) still shows.
    func loaded() {
        Task {
            try? await Task.sleep(for: .seconds(3))
            pageReady = true
        }
    }

    /// Brought to the front: catch up with what happened while the app was away.
    func cameForward() {
        guard server != nil else { return }
        if signedIn { register() }
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: Failure.all)
        Task { await Notifications.reconcile() }
    }

    // MARK: the page's messages

    func heard(_ m: [String: Any]) {
        switch m["type"] as? String {
        case "ready": // the app is on screen, signed in
            pageReady = true
            signedIn = true
            triedDevice = false
            deliver()
            Task {
                await Notifications.ask()
                await tellPage()
                register()
            }
        case "login": // the page wants a password; this phone's own token spares it
            pageReady = true
            signedIn = false
            signInWithDevice()
        case "signedOut":
            signedIn = false
            triedDevice = true
            Task { await unregister() }
        case "theme":
            dark = m["dark"] as? Bool
        case "haptic":
            UISelectionFeedbackGenerator().selectionChanged()
        case "allowNotifications":
            Task {
                if await Notifications.status() == .notDetermined { await Notifications.ask() } else if let u = URL(string: UIApplication.openNotificationSettingsURLString) { await UIApplication.shared.open(u) }
                await tellPage()
                register()
            }
        case "changeServer":
            changeServer()
        default:
            break
        }
    }

    /// What Settings → Notifications shows about this phone.
    func tellPage() async {
        let s = await Notifications.status()
        let allowed = switch s {
        case .notDetermined: "ask"
        case .denied: "denied"
        default: "allowed"
        }
        _ = try? await web?.callAsyncJavaScript(
            "window.spindlemateApp = { ...window.spindlemateApp, ...info }; window.dispatchEvent(new Event('spindlemate:app'))",
            arguments: ["info": ["deviceId": Pairing.deviceID ?? "", "notifications": allowed, "server": server?.absoluteString ?? ""]], contentWorld: .page
        )
    }

    func open(_ r: OpenRequest) {
        pending = r
        if signedIn { deliver() }
    }

    private func deliver() {
        guard let r = pending, let web else { return }
        pending = nil
        let detail = ["key": r.key, "kind": r.kind, "planId": r.planId].compactMapValues { $0 }
        Task { _ = try? await web.callAsyncJavaScript("window.dispatchEvent(new CustomEvent('spindlemate:open', { detail }))", arguments: ["detail": detail], contentWorld: .page) }
    }

    // MARK: signing in, and this phone's registration

    private func signInWithDevice() {
        guard let server, !triedDevice, Pairing.secret != nil else { return }
        triedDevice = true
        Task {
            do {
                let (_, headers) = try await API.call("POST", "/api/session/device")
                guard let web else { return }
                for c in HTTPCookie.cookies(withResponseHeaderFields: headers, for: server) { await web.configuration.websiteDataStore.httpCookieStore.setCookie(c) }
                web.load(URLRequest(url: server))
            } catch let e as ServerError where e.status == 401 {
                Pairing.forget() // removed on the server, or the password changed
            } catch {}
        }
    }

    /// Tells the server about this phone: once after signing in, then whenever a token changes.
    func register() {
        if registering != nil {
            again = true
            return
        }
        registering = Task {
            repeat {
                again = false
                await registerNow()
            } while again
            registering = nil
        }
    }

    private func registerNow() async {
        guard let server, let bundle = Bundle.main.bundleIdentifier else { return }
        let allowed = await Notifications.status()
        var body: [String: any Sendable] = ["name": UIDevice.current.name, "model": Self.hardware, "env": Self.pushEnvironment, "topic": bundle]
        if allowed != .denied, allowed != .notDetermined, let t = Notifications.token { body["token"] = t }
        let cookie = await cookies(for: server)
        do {
            let (json, _) = try await API.call("POST", "/api/push/devices", body, cookie: cookie)
            if let id = json["id"] as? String { Pairing.deviceID = id }
            if let secret = json["secret"] as? String { Pairing.secret = secret }
            await JobActivities.shared.resend()
            await tellPage()
        } catch let e as ServerError where e.status == 401 {
            Pairing.forget()
        } catch {} // offline: the next time the app comes forward tries again
    }

    private func unregister() async {
        if let id = Pairing.deviceID { _ = try? await API.call("DELETE", "/api/push/devices/\(id)") }
        Pairing.forget()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
        try? await UNUserNotificationCenter.current().setBadgeCount(0)
    }

    private func cookies(for server: URL) async -> String? {
        guard let web, let host = server.host() else { return nil }
        let all = await web.configuration.websiteDataStore.httpCookieStore.allCookies().filter { $0.domain == host || $0.domain == ".\(host)" }
        return all.isEmpty ? nil : HTTPCookie.requestHeaderFields(with: all)["Cookie"]
    }

    /// Which of Apple's push servers this build's tokens are for: the signing profile says, not
    /// Debug or Release. An App Store or TestFlight build has no embedded profile.
    private static let pushEnvironment: String = {
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"), let data = try? Data(contentsOf: url) else {
            #if targetEnvironment(simulator)
            return "sandbox"
            #else
            return "production"
            #endif
        }
        return pushEnvironment(inProfile: data)
    }()

    nonisolated static func pushEnvironment(inProfile data: Data) -> String {
        guard let a = data.range(of: Data("<?xml".utf8)), let b = data.range(of: Data("</plist>".utf8), in: a.lowerBound ..< data.endIndex),
              let plist = try? PropertyListSerialization.propertyList(from: data[a.lowerBound ..< b.upperBound], format: nil) as? [String: Any],
              let env = (plist["Entitlements"] as? [String: Any])?["aps-environment"] as? String else { return "sandbox" }
        return env == "production" ? "production" : "sandbox"
    }

    private static let hardware: String = {
        var u = utsname()
        uname(&u)
        return withUnsafeBytes(of: &u.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }()
}
