import Foundation
import Testing
@testable import Spindlemate

@Test(arguments: [
    ("mill.local:8080", "https://mill.local:8080"),
    (" https://mill.example.com/ui?x=1 ", "https://mill.example.com"),
    ("http://192.168.1.5:8080/", "http://192.168.1.5:8080"),
])
func readsTypedAddresses(typed: String, origin: String) {
    #expect(Pairing.origin(from: typed)?.absoluteString == origin)
}

@Test(arguments: ["", "   ", "ftp://mill", "https://"])
func refusesWhatIsNotAnAddress(typed: String) {
    #expect(Pairing.origin(from: typed) == nil)
}

/// The JSON the server sends (contentState in packages/server/src/push/service.ts).
@Test func decodesTheServersLiveActivityState() throws {
    let s = try JSONDecoder().decode(JobAttributes.ContentState.self, from: Data(#"{"phase":"toolchange","percent":42,"endsAt":1800000000,"detail":"Put T3 in the spindle"}"#.utf8))
    #expect(s.phase == .toolchange && s.end == Date(timeIntervalSince1970: 1_800_000_000))
    let bare = try JSONDecoder().decode(JobAttributes.ContentState.self, from: Data(#"{"phase":"something new","percent":0}"#.utf8))
    #expect(bare.phase == .ended && bare.end == nil)
}

@Test func readsThePushEnvironmentFromTheSigningProfile() {
    func profile(_ env: String) -> Data {
        Data([0x30, 0x82, 0xFF]) + Data("<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>Entitlements</key><dict><key>aps-environment</key><string>\(env)</string></dict></dict></plist>".utf8) + Data([0xFF, 0x00])
    }
    #expect(AppModel.pushEnvironment(inProfile: profile("production")) == "production")
    #expect(AppModel.pushEnvironment(inProfile: profile("development")) == "sandbox")
}

@Test func readsThePushPayload() {
    let info = PushInfo(["sm": ["key": "plan-1", "kind": "needs", "planId": "p"]])
    #expect(info?.key == "plan-1" && info?.planId == "p")
    #expect(PushInfo(["aps": [String: Any]()]) == nil)
}
