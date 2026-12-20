#!/usr/bin/env bash
set -euo pipefail

MODE="${1:-verify}"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
BUILD_DIR="$IOS_DIR/build"
DERIVED_DIR="$BUILD_DIR/DerivedData"

export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

cd "$IOS_DIR"

echo "==> [1/4] Generating Xcode project via XcodeGen"
xcodegen --version
xcodegen generate --spec "$IOS_DIR/project.yml"

BUNDLE_ID="${IOS_BUNDLE_ID:-com.lunhuiyan.wadesk}"
TEAM_ID="${APPLE_TEAM_ID:-}"
MARKETING_VER="${IOS_MARKETING_VERSION:-0.1.0}"
BUILD_NUM="${IOS_BUILD_NUMBER:-${GITHUB_RUN_NUMBER:-1}}"

pick_iphone_sim_id() {
  python3 - <<'PY'
import json, subprocess, sys
try:
    out = subprocess.check_output(["xcrun", "simctl", "list", "devices", "available", "-j"], text=True)
    data = json.loads(out)
    candidates = []
    for runtime, devices in sorted(data.get("devices", {}).items(), reverse=True):
        if "iOS" not in runtime:
            continue
        for dev in devices:
            if dev.get("isAvailable") and "iPhone" in dev.get("name", ""):
                candidates.append(dev)
    # Prefer a non-booted iPhone (e.g. iPhone Air) so CI XCTest never collides with an interactive DeviceHub simulator.
    for dev in candidates:
        if dev.get("state") != "Booted":
            print(dev["udid"])
            sys.exit(0)
    if candidates:
        print(candidates[0]["udid"])
        sys.exit(0)
except Exception:
    pass
PY
}

if [[ "$MODE" == "verify" ]]; then
  echo "==> [2/4] Compiling WADeskSCRM for real iOS device SDK (iphoneos, unsigned CI check)"
  xcodebuild build \
    -project "$IOS_DIR/WADeskSCRM.xcodeproj" \
    -scheme WADeskSCRM \
    -configuration Debug \
    -sdk iphoneos \
    -destination "generic/platform=iOS" \
    -derivedDataPath "$DERIVED_DIR" \
    IOS_BUNDLE_ID="$BUNDLE_ID" \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" \
    DEVELOPMENT_TEAM=""

  echo "==> [3/4] Compiling WADeskSCRM + WADeskSCRMTests for iOS Simulator SDK (iphonesimulator)"
  xcodebuild build-for-testing \
    -project "$IOS_DIR/WADeskSCRM.xcodeproj" \
    -scheme WADeskSCRM \
    -configuration Debug \
    -sdk iphonesimulator \
    -destination "generic/platform=iOS Simulator" \
    -derivedDataPath "$DERIVED_DIR" \
    IOS_BUNDLE_ID="$BUNDLE_ID" \
    CODE_SIGNING_ALLOWED=NO \
    CODE_SIGNING_REQUIRED=NO \
    CODE_SIGN_IDENTITY="" \
    DEVELOPMENT_TEAM=""

  SIM_ID="$(pick_iphone_sim_id)"
  if [[ -n "$SIM_ID" ]]; then
    echo "==> [4/4] Running XCTest unit suite on iOS Simulator ($SIM_ID)"
    xcodebuild test-without-building \
      -project "$IOS_DIR/WADeskSCRM.xcodeproj" \
      -scheme WADeskSCRM \
      -destination "platform=iOS Simulator,id=$SIM_ID" \
      -derivedDataPath "$DERIVED_DIR"
  else
    echo "==> [4/4] No iOS Simulator runtime installed; skipping simulator test execution"
  fi

  echo "==> CI verify build PASSED!"
  exit 0
fi

if [[ "$MODE" == "testflight" || "$MODE" == "ad-hoc" ]]; then
  for req_var in APPLE_TEAM_ID ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_P8_B64; do
    if [[ -z "${!req_var:-}" ]]; then
      echo "ERROR: Missing required secret env var: $req_var" >&2
      exit 1
    fi
  done

  TMP_SECRETS="$(mktemp -d "${RUNNER_TEMP:-/tmp}/wadesk-asc.XXXXXX")"
  trap 'rm -rf "$TMP_SECRETS"' EXIT
  chmod 700 "$TMP_SECRETS"

  KEY_PATH="$TMP_SECRETS/AuthKey_${ASC_KEY_ID}.p8"
  printf '%s' "$ASC_KEY_P8_B64" | base64 --decode > "$KEY_PATH"
  chmod 600 "$KEY_PATH"

  ARCHIVE_PATH="$BUILD_DIR/WADeskSCRM.xcarchive"
  EXPORT_PATH="$BUILD_DIR/export"
  EXPORT_PLIST="$TMP_SECRETS/ExportOptions.plist"
  rm -rf "$ARCHIVE_PATH" "$EXPORT_PATH"
  mkdir -p "$BUILD_DIR"

  if [[ "$MODE" == "testflight" ]]; then
    EXPORT_METHOD="app-store-connect"
    EXPORT_DEST="upload"
  else
    EXPORT_METHOD="ad-hoc"
    EXPORT_DEST="export"
  fi

  cat > "$EXPORT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>destination</key>
  <string>${EXPORT_DEST}</string>
  <key>method</key>
  <string>${EXPORT_METHOD}</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>uploadSymbols</key>
  <true/>
</dict>
</plist>
EOF

  echo "==> [2/3] Archiving signed Release build (v${MARKETING_VER} build ${BUILD_NUM}, bundle=${BUNDLE_ID})"
  xcodebuild archive \
    -project "$IOS_DIR/WADeskSCRM.xcodeproj" \
    -scheme WADeskSCRM \
    -configuration Release \
    -sdk iphoneos \
    -destination "generic/platform=iOS" \
    -archivePath "$ARCHIVE_PATH" \
    -derivedDataPath "$DERIVED_DIR" \
    -allowProvisioningUpdates \
    -authenticationKeyPath "$KEY_PATH" \
    -authenticationKeyID "$ASC_KEY_ID" \
    -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
    IOS_BUNDLE_ID="$BUNDLE_ID" \
    APPLE_TEAM_ID="$TEAM_ID" \
    MARKETING_VERSION="$MARKETING_VER" \
    CURRENT_PROJECT_VERSION="$BUILD_NUM"

  echo "==> [3/3] Exporting / uploading via App Store Connect API (mode=${MODE})"
  xcodebuild -exportArchive \
    -archivePath "$ARCHIVE_PATH" \
    -exportPath "$EXPORT_PATH" \
    -exportOptionsPlist "$EXPORT_PLIST" \
    -allowProvisioningUpdates \
    -authenticationKeyPath "$KEY_PATH" \
    -authenticationKeyID "$ASC_KEY_ID" \
    -authenticationKeyIssuerID "$ASC_ISSUER_ID"

  echo "==> Release pipeline (${MODE}) PASSED!"
  exit 0
fi

echo "Usage: $0 [verify|testflight|ad-hoc]" >&2
exit 2
