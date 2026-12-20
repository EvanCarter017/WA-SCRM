#!/usr/bin/env bash
set -euo pipefail

# Build WADeskSCRM for the local iOS Simulator, boot the best available iPhone,
# install the app, open Simulator.app on the Mac desktop, and launch in --demo-mode.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DERIVED_DIR="$IOS_DIR/build/DerivedData"
BUNDLE_ID="${IOS_BUNDLE_ID:-com.lunhuiyan.wadesk}"
LAUNCH_MODE="${1:---demo-mode}"

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$IOS_DIR"

SIM_ID="$(python3 - <<'PY'
import json, subprocess, sys
out = subprocess.check_output(["xcrun", "simctl", "list", "devices", "available", "-j"], text=True)
data = json.loads(out)
for runtime, devices in sorted(data.get("devices", {}).items(), reverse=True):
    if "iOS" not in runtime:
        continue
    for dev in devices:
        if dev.get("isAvailable") and "iPhone" in dev.get("name", ""):
            print(dev["udid"])
            sys.exit(0)
sys.exit(1)
PY
)"

echo "==> Using iOS Simulator UDID: $SIM_ID"
xcodegen generate --spec "$IOS_DIR/project.yml"

xcodebuild build \
  -project "$IOS_DIR/WADeskSCRM.xcodeproj" \
  -scheme WADeskSCRM \
  -configuration Debug \
  -sdk iphonesimulator \
  -destination "platform=iOS Simulator,id=$SIM_ID" \
  -derivedDataPath "$DERIVED_DIR" \
  IOS_BUNDLE_ID="$BUNDLE_ID" \
  CODE_SIGNING_ALLOWED=NO \
  CODE_SIGNING_REQUIRED=NO \
  CODE_SIGN_IDENTITY="" \
  DEVELOPMENT_TEAM=""

APP_PATH="$DERIVED_DIR/Build/Products/Debug-iphonesimulator/WADeskSCRM.app"
if [[ ! -d "$APP_PATH" ]]; then
  echo "ERROR: Built app not found at $APP_PATH" >&2
  exit 1
fi

xcrun simctl boot "$SIM_ID" 2>/dev/null || true
xcrun simctl bootstatus "$SIM_ID" -b
if [[ -d "/Applications/Xcode.app/Contents/Applications/DeviceHub.app" ]]; then
  open /Applications/Xcode.app/Contents/Applications/DeviceHub.app 2>/dev/null || true
else
  open -a Simulator --args -CurrentDeviceUDID "$SIM_ID" 2>/dev/null || true
fi

xcrun simctl terminate "$SIM_ID" "$BUNDLE_ID" 2>/dev/null || true
xcrun simctl install "$SIM_ID" "$APP_PATH"
if [[ "$LAUNCH_MODE" == "--login" ]]; then
  xcrun simctl launch "$SIM_ID" "$BUNDLE_ID"
else
  xcrun simctl launch "$SIM_ID" "$BUNDLE_ID" --demo-mode
fi

echo "==> WADeskSCRM is now running on Simulator ($SIM_ID)!"
