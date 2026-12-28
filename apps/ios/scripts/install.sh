#!/usr/bin/env bash
# Builds the app and installs it on a paired iPhone. Needs Config/Local.xcconfig with signing on.
#
#   scripts/install.sh <device>     # name or UDID from `xcrun devicectl list devices`
set -euo pipefail
cd "$(dirname "$0")/.."
DEVICE="${1:?usage: scripts/install.sh <device name or UDID>}"
xcodegen generate --spec project.yml --quiet
xcodebuild -project Spindlemate.xcodeproj -scheme Spindlemate -configuration Release -destination 'generic/platform=iOS' \
  -derivedDataPath build/dd -allowProvisioningUpdates build -quiet
xcrun devicectl device install app --device "$DEVICE" build/dd/Build/Products/Release-iphoneos/Spindlemate.app
