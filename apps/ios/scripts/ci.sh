#!/usr/bin/env bash
# Generates the Xcode project, then builds and tests the app in the simulator. Unsigned.
#
#   scripts/ci.sh
#   SPINDLEMATE_SIM="iPhone 18 Pro" scripts/ci.sh
set -euo pipefail
cd "$(dirname "$0")/.."
SIM="${SPINDLEMATE_SIM:-iPhone Duo}"
xcodegen generate --spec project.yml --quiet
xcodebuild -project Spindlemate.xcodeproj -scheme Spindlemate -destination "platform=iOS Simulator,name=$SIM" \
  -derivedDataPath build/dd test SPINDLEMATE_SIGNING=NO -quiet
echo "==> ok"
