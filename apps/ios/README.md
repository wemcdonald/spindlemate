# Spindlemate for iPhone

The web app in a native shell, plus what a web page can't do: notifications with buttons, and the running job on the Lock Screen.

## Build

You need Xcode 27.1 or later, [XcodeGen](https://github.com/yonaskolb/XcodeGen), and a paid Apple Developer account for notifications.

1. Copy `Config/Local.xcconfig.example` to `Config/Local.xcconfig` and fill in your team, bundle prefix and server.
2. `scripts/install.sh <device>` builds the app and installs it on a paired iPhone. `scripts/ci.sh` builds and tests it in the simulator, unsigned.

## Notifications

The server sends them straight to Apple, so it needs a push key: in the Apple Developer portal make an APNs key (`.p8`), then set `APNS_KEY_FILE`, `APNS_KEY_ID` and `APNS_TEAM_ID` in the server's settings file. The key must belong to the team that signs the app.

- The app registers when you sign in. Choose what each phone hears about in Settings → Notifications.
- Buttons that can move the machine need the phone unlocked. Pause doesn't.
- A button answers only the request its notification was about. If that was already dealt with, the app says so and nothing happens.
- While someone is using Spindlemate in a browser, the server waits 20 seconds before it buzzes a phone. Alarms never wait.

## Code

- `App/`: the shell. `WebShell.swift` talks to the page through `packages/web/src/nativeApp.ts`.
- `Widgets/`: the job's Live Activity. Run a debug build with `-demoJob running` (or `paused`, `toolchange`, …) to see it without a server.
- `Shared/`: the server's push routes (`packages/server/src/push/plugin.ts`), and the Live Activity's data.

On an iPhone Duo the page puts its tabs and STOP in the strip under the clock, and keeps panes on either side of the fold.
