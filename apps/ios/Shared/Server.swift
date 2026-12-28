import Foundation
import Security

/// The server this phone talks to, and the token it signs its calls with.
enum Pairing {
    private static var defaults: UserDefaults { .standard }

    static var server: URL? {
        get { defaults.string(forKey: "server").flatMap(URL.init(string:)) }
        set { defaults.set(newValue?.absoluteString, forKey: "server") }
    }

    /// What the connect screen suggests.
    static var suggested: String { Bundle.main.object(forInfoDictionaryKey: "SpindlemateServer") as? String ?? "" }

    static var deviceID: String? {
        get { defaults.string(forKey: "deviceID") }
        set { defaults.set(newValue, forKey: "deviceID") }
    }

    /// In the Keychain, readable while locked: Live Activity buttons and tokens need it then.
    static var secret: String? {
        get {
            var q = query
            q[kSecReturnData as String] = true
            var out: CFTypeRef?
            guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let d = out as? Data else { return nil }
            return String(data: d, encoding: .utf8)
        }
        set {
            SecItemDelete(query as CFDictionary)
            guard let newValue else { return }
            var q = query
            q[kSecValueData as String] = Data(newValue.utf8)
            q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
            SecItemAdd(q as CFDictionary, nil)
        }
    }

    private static var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "spindlemate", kSecAttrAccount as String: "device"]
    }

    static func forget() {
        deviceID = nil
        secret = nil
    }

    /// What someone types ("sam.local:8080") as an origin. Nil when it can't be one.
    static func origin(from text: String) -> URL? {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !t.isEmpty, var c = URLComponents(string: t.contains("://") ? t : "https://\(t)"),
              c.scheme == "https" || c.scheme == "http", let host = c.host, !host.isEmpty else { return nil }
        c.path = ""
        c.query = nil
        c.fragment = nil
        c.user = nil
        c.password = nil
        return c.url
    }
}

struct ServerError: LocalizedError {
    let status: Int
    let message: String
    var errorDescription: String? { message }
}

/// The server's push routes (packages/server/src/push/plugin.ts).
enum API {
    private static let session: URLSession = {
        let c = URLSessionConfiguration.ephemeral
        c.timeoutIntervalForRequest = 12
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        return URLSession(configuration: c)
    }()

    @discardableResult
    static func call(_ method: String, _ path: String, _ body: [String: any Sendable]? = nil, cookie: String? = nil,
                     server: URL? = Pairing.server) async throws -> (json: [String: Any], headers: [String: String]) {
        guard let url = server.flatMap({ URL(string: path, relativeTo: $0) }) else { throw ServerError(status: 0, message: "No server set") }
        var r = URLRequest(url: url)
        r.httpMethod = method
        if let secret = Pairing.secret { r.setValue("Bearer \(secret)", forHTTPHeaderField: "Authorization") }
        if let cookie { r.setValue(cookie, forHTTPHeaderField: "Cookie") }
        if let body {
            r.setValue("application/json", forHTTPHeaderField: "Content-Type")
            r.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await session.data(for: r)
        let http = response as? HTTPURLResponse
        let status = http?.statusCode ?? 0
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard (200 ..< 300).contains(status) else {
            throw ServerError(status: status, message: json["error"] as? String ?? "The server answered \(status)")
        }
        return (json, http?.allHeaderFields as? [String: String] ?? [:])
    }

    /// Presses a notification's or the Live Activity's button. The server refuses if what it
    /// answered isn't waiting any more.
    static func answer(key: String, action: String) async throws {
        try await call("POST", "/api/push/answer", ["key": key, "action": action])
    }
}
