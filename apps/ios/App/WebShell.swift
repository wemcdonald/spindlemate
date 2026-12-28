import SwiftUI
import WebKit

/// The web app, filling the screen.
struct WebShell: UIViewRepresentable {
    let server: URL
    let screen: Screen

    func makeCoordinator() -> Coordinator { Coordinator(server: server) }

    func makeUIView(context: Context) -> WKWebView {
        let c = context.coordinator
        let config = WKWebViewConfiguration()
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        // The page is the app here: no zooming, and no selection callouts on buttons.
        let script = """
        window.spindlemateApp = { version: "\(version)" };
        document.addEventListener("DOMContentLoaded", () => {
          document.documentElement.classList.add("in-app");
          const v = document.querySelector("meta[name=viewport]");
          if (v) v.content += ", maximum-scale=1, user-scalable=no";
        });
        """
        config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        config.userContentController.add(c, name: "spindlemate")
        config.allowsInlineMediaPlayback = true
        config.dataDetectorTypes = []
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = c
        web.uiDelegate = c
        web.isOpaque = false
        web.backgroundColor = .clear
        // The page scrolls inside itself, and pads itself for the safe areas.
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.scrollView.isScrollEnabled = false
        web.scrollView.bounces = false
        web.allowsLinkPreview = false
        #if DEBUG
        web.isInspectable = true
        #endif
        AppModel.shared.web = web
        web.load(URLRequest(url: server))
        return web
    }

    func updateUIView(_ web: WKWebView, context: Context) { context.coordinator.show(screen, in: web) }

    static func dismantleUIView(_ web: WKWebView, coordinator _: Coordinator) {
        web.configuration.userContentController.removeScriptMessageHandler(forName: "spindlemate")
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        private let server: URL
        private var screen: Screen?

        init(server: URL) { self.server = server }

        /// Tells the page where the fold is and what's covered, so it can keep clear of both.
        func show(_ new: Screen, in web: WKWebView) {
            guard new != screen else { return }
            screen = new
            send(web)
        }

        private func send(_ web: WKWebView) {
            func rect(_ r: CGRect) -> [String: CGFloat] { ["x": r.minX, "y": r.minY, "width": r.width, "height": r.height] }
            let fold: Any = screen?.fold.map(rect) ?? NSNull()
            let covered = (screen?.covered ?? []).map(rect)
            Task {
                _ = try? await web.callAsyncJavaScript(
                    "window.spindlemateScreen = { fold: fold ?? undefined, covered }; window.dispatchEvent(new Event('spindlemate:screen'))",
                    arguments: ["fold": fold, "covered": covered], contentWorld: .page
                )
            }
        }

        private func isOurs(_ url: URL) -> Bool { url.scheme == server.scheme && url.host() == server.host() && url.port == server.port }

        func webView(_: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if isOurs(url) || url.scheme == "about" || url.scheme == "blob" { return .allow }
            if action.targetFrame?.isMainFrame != false, ["https", "http", "mailto"].contains(url.scheme ?? "") { await UIApplication.shared.open(url) }
            return .cancel
        }

        /// Links that open a new window: Safari.
        func webView(_: WKWebView, createWebViewWith _: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures _: WKWindowFeatures) -> WKWebView? {
            if let url = action.request.url, ["https", "http", "mailto"].contains(url.scheme ?? "") { UIApplication.shared.open(url) }
            return nil
        }

        func webView(_ web: WKWebView, didFinish _: WKNavigation!) {
            send(web)
            AppModel.shared.loaded()
        }

        func webView(_: WKWebView, didFailProvisionalNavigation _: WKNavigation!, withError error: any Error) {
            let e = error as NSError
            guard e.code != NSURLErrorCancelled, e.code != 102 /* a cancelled policy */ else { return }
            AppModel.shared.failed(error.localizedDescription)
        }

        /// iOS drops the page's process when it needs the memory; without this the screen stays blank.
        func webViewWebContentProcessDidTerminate(_: WKWebView) { AppModel.shared.retry() }

        func userContentController(_: WKUserContentController, didReceive m: WKScriptMessage) {
            let o = m.frameInfo.securityOrigin
            guard m.frameInfo.isMainFrame, o.protocol == server.scheme, o.host == server.host(), o.port == (server.port ?? 0), let body = m.body as? [String: Any] else { return }
            AppModel.shared.heard(body)
        }
    }
}
