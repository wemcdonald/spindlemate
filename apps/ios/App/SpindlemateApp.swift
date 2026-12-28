import SwiftUI

@main
struct SpindlemateApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(AppModel.shared)
                .onOpenURL { _ in AppModel.shared.open(OpenRequest(key: nil, kind: "job", planId: nil)) }
        }
        .onChange(of: phase) { _, new in
            if new == .active { AppModel.shared.cameForward() }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        ZStack {
            Color("Background").ignoresSafeArea()
            if let server = model.server {
                GeometryReader { g in
                    WebShell(server: server, screen: Screen(g))
                        // The page pads itself (CSS env()), and handles the keyboard.
                        .ignoresSafeArea()
                }
                .id(server)
                if let problem = model.problem {
                    OfflineView(server: server, problem: problem)
                } else if !model.pageReady {
                    ProgressView().controlSize(.large)
                }
            } else {
                ConnectView()
            }
        }
        .preferredColorScheme(model.dark.map { $0 ? .dark : .light })
    }
}

/// The screen's shape, in the page's pixels. A new value on opening, folding or turning the phone.
struct Screen: Equatable {
    var size: CGSize
    /// Where the screen bends, while the phone is partly folded.
    var fold: CGRect?
    /// What covers the screen: the camera, and the clock beside it.
    var covered: [CGRect] = []

    init(_ g: GeometryProxy) {
        size = g.size
        guard #available(iOS 27.1, *) else { return }
        // The page fills the whole window; the proxy's own space starts inside the safe area.
        let inset = g.safeAreaInsets
        func frame(_ r: ReservedRegion) -> CGRect { r.frame.offsetBy(dx: inset.leading, dy: inset.top) }
        fold = g.reservedRegions(kind: .division).first(where: \.isActive).map(frame)
        covered = g.reservedRegions(kind: .occlusion).map(frame)
    }
}

struct OfflineView: View {
    @Environment(AppModel.self) private var model
    let server: URL
    let problem: String

    var body: some View {
        ContentUnavailableView {
            Label("Can't reach Spindlemate", systemImage: "wifi.exclamationmark")
        } description: {
            Text("\(server.host() ?? server.absoluteString)\n\(problem)")
        } actions: {
            Button("Try again") { model.retry() }.buttonStyle(.borderedProminent)
            Button("Change server") { model.changeServer() }
        }
        .background(Color("Background"))
        .task {
            // Come back by itself once the server answers (Tailscale waking up, a server restart).
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(3))
                if (try? await API.call("GET", "/api/health", server: server)) != nil {
                    model.retry()
                    return
                }
            }
        }
    }
}

struct ConnectView: View {
    @Environment(AppModel.self) private var model
    @State private var address = Pairing.suggested
    @State private var problem: String?
    @State private var busy = false
    @FocusState private var focused: Bool

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text("Spindlemate").font(.largeTitle.bold())
                Text("Enter the address you use in the browser. Your phone must reach it: the same network, or Tailscale.")
                    .foregroundStyle(.secondary)
                TextField("https://mill.example.com", text: $address)
                    .textContentType(.URL).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    .submitLabel(.go).onSubmit(connect).focused($focused)
                    .padding(14)
                    .background(.quaternary, in: .rect(cornerRadius: 12))
                if let problem { Text(problem).foregroundStyle(.red).font(.callout) }
                Button(action: connect) {
                    HStack {
                        if busy { ProgressView() }
                        Text("Connect").bold()
                    }
                    .frame(maxWidth: .infinity, minHeight: 32)
                }
                .buttonStyle(.borderedProminent).disabled(busy)
            }
            .frame(maxWidth: 440)
            .padding(24)
            .frame(maxWidth: .infinity)
        }
        .defaultScrollAnchor(.center, for: .alignment)
        .scrollDismissesKeyboard(.interactively)
    }

    private func connect() {
        guard !busy else { return }
        guard let url = Pairing.origin(from: address) else {
            problem = "That isn't an address."
            return
        }
        focused = false
        busy = true
        problem = nil
        Task {
            defer { busy = false }
            do {
                let (json, _) = try await API.call("GET", "/api/session", server: url)
                guard json["authRequired"] != nil else {
                    problem = "Something answered there, but it isn't Spindlemate."
                    return
                }
                model.connect(to: url)
            } catch {
                problem = error.localizedDescription
            }
        }
    }
}
