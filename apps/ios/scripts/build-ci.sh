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
  for req_var in APPLE_TEAM_ID ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_P8_B64 IOS_DIST_P12_B64 IOS_DIST_P12_PASSWORD; do
    if [[ -z "${!req_var:-}" ]]; then
      echo "ERROR: Missing required secret env var: $req_var" >&2
      exit 1
    fi
  done

  TMP_SECRETS="$(mktemp -d "${RUNNER_TEMP:-/tmp}/wadesk-asc.XXXXXX")"
  chmod 700 "$TMP_SECRETS"

  ORIG_KEYCHAINS=()
  while IFS= read -r kc; do
    kc="${kc#"${kc%%[![:space:]]*}"}"
    kc="${kc%\"}"
    kc="${kc#\"}"
    [[ -n "$kc" ]] && ORIG_KEYCHAINS+=("$kc")
  done < <(security list-keychains -d user)

  ORIG_DEFAULT_KC="$(security default-keychain -d user | tr -d ' "')"
  CI_KEYCHAIN="$TMP_SECRETS/ci-signing.keychain-db"
  cleanup_secrets() {
    if [[ "${#ORIG_KEYCHAINS[@]}" -gt 0 ]]; then
      security list-keychains -d user -s "${ORIG_KEYCHAINS[@]}" 2>/dev/null || true
    fi
    if [[ -n "$ORIG_DEFAULT_KC" ]]; then
      security default-keychain -d user -s "$ORIG_DEFAULT_KC" 2>/dev/null || true
    fi
    security delete-keychain "$CI_KEYCHAIN" 2>/dev/null || true
    rm -rf "$TMP_SECRETS"
  }
  trap cleanup_secrets EXIT

  KEY_PATH="$TMP_SECRETS/AuthKey_${ASC_KEY_ID}.p8"
  printf '%s' "$ASC_KEY_P8_B64" | base64 -d > "$KEY_PATH"
  chmod 600 "$KEY_PATH"

  P12_PATH="$TMP_SECRETS/dist.p12"
  printf '%s' "$IOS_DIST_P12_B64" | base64 -d > "$P12_PATH"
  chmod 600 "$P12_PATH"

  echo "==> [2/4] Setting up ephemeral CI signing keychain & Apple WWDR G3 chain"
  CI_KC_PASS="$(openssl rand -hex 24)"
  security create-keychain -p "$CI_KC_PASS" "$CI_KEYCHAIN"
  security set-keychain-settings -lut 3600 "$CI_KEYCHAIN"
  security unlock-keychain -p "$CI_KC_PASS" "$CI_KEYCHAIN"
  security list-keychains -d user -s "$CI_KEYCHAIN" "${ORIG_KEYCHAINS[@]}"
  security default-keychain -d user -s "$CI_KEYCHAIN"
  curl -fsSL -o "$TMP_SECRETS/AppleWWDRCAG3.cer" "https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer"
  security import "$TMP_SECRETS/AppleWWDRCAG3.cer" -k "$CI_KEYCHAIN" -A >/dev/null
  security import "$P12_PATH" -k "$CI_KEYCHAIN" -P "$IOS_DIST_P12_PASSWORD" -T /usr/bin/codesign -T /usr/bin/security -A >/dev/null
  security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$CI_KC_PASS" "$CI_KEYCHAIN" >/dev/null
  security find-identity -v -p codesigning "$CI_KEYCHAIN"

  if [[ "$MODE" == "testflight" ]]; then
    EXPORT_METHOD="app-store-connect"
    EXPORT_DEST="upload"
    PROFILE_TYPE="IOS_APP_STORE"
  else
    EXPORT_METHOD="ad-hoc"
    EXPORT_DEST="export"
    PROFILE_TYPE="IOS_APP_ADHOC"
  fi

  NSE_BUNDLE_ID="${BUNDLE_ID}.NotificationService"
  WIDGET_BUNDLE_ID="${BUNDLE_ID}.Widgets"

  echo "==> [2.5/4] Downloading active ${PROFILE_TYPE} provisioning profiles for App + NotificationService + Widgets via ASC API"
  PROFILES_JSON="$(python3 - "$KEY_PATH" "$ASC_KEY_ID" "$ASC_ISSUER_ID" "$PROFILE_TYPE" "$BUNDLE_ID" "$NSE_BUNDLE_ID" "$WIDGET_BUNDLE_ID" <<'PY'
import base64, json, os, subprocess, sys, time, urllib.request

key_path, key_id, issuer_id, profile_type = sys.argv[1:5]
wanted_bundles = sys.argv[5:]

def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")

def der_to_p1363(der: bytes) -> bytes:
    if der[0] != 0x30:
        raise ValueError("Invalid DER sequence")
    idx = 2 if der[1] < 0x80 else 2 + (der[1] & 0x7F)
    assert der[idx] == 0x02
    r_len = der[idx + 1]
    r = der[idx + 2 : idx + 2 + r_len]
    idx = idx + 2 + r_len
    assert der[idx] == 0x02
    s_len = der[idx + 1]
    s = der[idx + 2 : idx + 2 + s_len]
    r = r.lstrip(b"\x00").rjust(32, b"\x00")
    s = s.lstrip(b"\x00").rjust(32, b"\x00")
    return r + s

iat = int(time.time())
header = b64u(json.dumps({"alg": "ES256", "kid": key_id, "typ": "JWT"}, separators=(",", ":")).encode())
payload = b64u(json.dumps({"iss": issuer_id, "iat": iat, "exp": iat + 600, "aud": "appstoreconnect-v1"}, separators=(",", ":")).encode())
signing_input = f"{header}.{payload}".encode("ascii")
der_sig = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", key_path], input=signing_input)
jwt = f"{header}.{payload}.{b64u(der_to_p1363(der_sig))}"

url = f"https://api.appstoreconnect.apple.com/v1/profiles?filter[profileType]={profile_type}&filter[profileState]=ACTIVE&include=bundleId&limit=100"
req = urllib.request.Request(url, headers={"Authorization": f"Bearer {jwt}"})
with urllib.request.urlopen(req, timeout=30) as resp:
    data = json.loads(resp.read().decode("utf-8"))

bundle_map = {}
for inc in data.get("included", []):
    if inc.get("type") == "bundleIds":
        bundle_map[inc["id"]] = inc.get("attributes", {}).get("identifier", "")

out = {}
for bid in wanted_bundles:
    chosen = None
    for prof in data.get("data", []):
        rel_id = prof.get("relationships", {}).get("bundleId", {}).get("data", {}).get("id", "")
        if bundle_map.get(rel_id) == bid:
            chosen = prof
            break
    if not chosen:
        sys.stderr.write(f"ERROR: No ACTIVE {profile_type} provisioning profile found for {bid}\n")
        sys.exit(1)
    attrs = chosen["attributes"]
    uuid = attrs["uuid"]
    name = attrs["name"]
    raw = base64.b64decode(attrs["profileContent"])
    # Xcode 16+ stores provisioning profiles exclusively in ~/Library/Developer/Xcode/UserData/Provisioning Profiles.
    # Having a duplicate copy of the same UUID in legacy ~/Library/MobileDevice/Provisioning Profiles causes
    # DVTProvisioningProfileManager to delete one copy mid-build, breaking ProcessProductPackaging on extensions.
    legacy_dir = os.path.expanduser("~/Library/MobileDevice/Provisioning Profiles")
    legacy_file = os.path.join(legacy_dir, f"{uuid}.mobileprovision")
    if os.path.exists(legacy_file):
        os.remove(legacy_file)
    xcode_dir = os.path.expanduser("~/Library/Developer/Xcode/UserData/Provisioning Profiles")
    os.makedirs(xcode_dir, exist_ok=True)
    with open(os.path.join(xcode_dir, f"{uuid}.mobileprovision"), "wb") as f:
        f.write(raw)
    has_comm = b"com.apple.developer.usernotifications.communication" in raw
    out[bid] = {"uuid": uuid, "name": name, "hasCommunication": has_comm}

print(json.dumps(out))
PY
)"

  MAIN_PROFILE_UUID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d[sys.argv[2]]["uuid"])' "$PROFILES_JSON" "$BUNDLE_ID")"
  MAIN_PROFILE_NAME="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d[sys.argv[2]]["name"])' "$PROFILES_JSON" "$BUNDLE_ID")"
  MAIN_HAS_COMM="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print("1" if d[sys.argv[2]]["hasCommunication"] else "0")' "$PROFILES_JSON" "$BUNDLE_ID")"

  NSE_PROFILE_UUID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d[sys.argv[2]]["uuid"])' "$PROFILES_JSON" "$NSE_BUNDLE_ID")"
  NSE_PROFILE_NAME="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d[sys.argv[2]]["name"])' "$PROFILES_JSON" "$NSE_BUNDLE_ID")"

  WIDGET_PROFILE_UUID="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d[sys.argv[2]]["uuid"])' "$PROFILES_JSON" "$WIDGET_BUNDLE_ID")"
  WIDGET_PROFILE_NAME="$(python3 -c 'import json,sys; d=json.loads(sys.argv[1]); print(d[sys.argv[2]]["name"])' "$PROFILES_JSON" "$WIDGET_BUNDLE_ID")"

  echo "==> Installed profiles:"
  echo "    Main:   ${MAIN_PROFILE_NAME} (${MAIN_PROFILE_UUID}) commNotifications=${MAIN_HAS_COMM}"
  echo "    NSE:    ${NSE_PROFILE_NAME} (${NSE_PROFILE_UUID})"
  echo "    Widget: ${WIDGET_PROFILE_NAME} (${WIDGET_PROFILE_UUID})"

  # Synchronize Communication Notifications entitlement & NSE flag dynamically with the active App Store profile
  python3 - "$IOS_DIR/WADeskSCRM/Resources/WADeskSCRM-Release.entitlements" "$IOS_DIR/WADeskNotificationService/Info.plist" "$MAIN_HAS_COMM" <<'PY'
import plistlib, sys
ent_path, nse_plist_path, has_comm_flag = sys.argv[1:4]
enabled = (has_comm_flag == "1")
with open(ent_path, "rb") as f:
    ent = plistlib.load(f)
if enabled:
    ent["com.apple.developer.usernotifications.communication"] = True
else:
    ent.pop("com.apple.developer.usernotifications.communication", None)
with open(ent_path, "wb") as f:
    plistlib.dump(ent, f)
with open(nse_plist_path, "rb") as f:
    nse = plistlib.load(f)
nse["WADeskCommunicationNotificationsEnabled"] = enabled
with open(nse_plist_path, "wb") as f:
    plistlib.dump(nse, f)
print(f"Synced Communication Notifications entitlement={enabled}")
PY

  ARCHIVE_PATH="$BUILD_DIR/WADeskSCRM.xcarchive"
  EXPORT_PATH="$BUILD_DIR/export"
  EXPORT_PLIST="$TMP_SECRETS/ExportOptions.plist"
  rm -rf "$ARCHIVE_PATH" "$EXPORT_PATH"
  mkdir -p "$BUILD_DIR"

  cat > "$EXPORT_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>destination</key>
  <string>${EXPORT_DEST}</string>
  <key>method</key>
  <string>${EXPORT_METHOD}</string>
  <key>signingCertificate</key>
  <string>Apple Distribution</string>
  <key>signingStyle</key>
  <string>manual</string>
  <key>provisioningProfiles</key>
  <dict>
    <key>${BUNDLE_ID}</key>
    <string>${MAIN_PROFILE_NAME}</string>
    <key>${NSE_BUNDLE_ID}</key>
    <string>${NSE_PROFILE_NAME}</string>
    <key>${WIDGET_BUNDLE_ID}</key>
    <string>${WIDGET_PROFILE_NAME}</string>
  </dict>
  <key>teamID</key>
  <string>${TEAM_ID}</string>
  <key>uploadSymbols</key>
  <true/>
</dict>
</plist>
EOF

  echo "==> [3/4] Archiving signed Release build (v${MARKETING_VER} build ${BUILD_NUM}, bundle=${BUNDLE_ID})"
  xcodebuild archive \
    -project "$IOS_DIR/WADeskSCRM.xcodeproj" \
    -scheme WADeskSCRM \
    -configuration Release \
    -sdk iphoneos \
    -destination "generic/platform=iOS" \
    -archivePath "$ARCHIVE_PATH" \
    -derivedDataPath "$DERIVED_DIR" \
    IOS_BUNDLE_ID="$BUNDLE_ID" \
    APPLE_TEAM_ID="$TEAM_ID" \
    MARKETING_VERSION="$MARKETING_VER" \
    CURRENT_PROJECT_VERSION="$BUILD_NUM" \
    CODE_SIGN_STYLE=Manual \
    CODE_SIGN_IDENTITY="Apple Distribution" \
    MAIN_PROFILE_SPECIFIER="$MAIN_PROFILE_UUID" \
    NSE_PROFILE_SPECIFIER="$NSE_PROFILE_UUID" \
    WIDGET_PROFILE_SPECIFIER="$WIDGET_PROFILE_UUID" \
    DEVELOPMENT_TEAM="$TEAM_ID" \
    OTHER_CODE_SIGN_FLAGS="--keychain $CI_KEYCHAIN"

  echo "==> [4/4] Exporting / uploading via App Store Connect API (mode=${MODE})"
  xcodebuild -exportArchive \
    -archivePath "$ARCHIVE_PATH" \
    -exportPath "$EXPORT_PATH" \
    -exportOptionsPlist "$EXPORT_PLIST" \
    -authenticationKeyPath "$KEY_PATH" \
    -authenticationKeyID "$ASC_KEY_ID" \
    -authenticationKeyIssuerID "$ASC_ISSUER_ID"

  if [[ "$MODE" == "testflight" && -n "${SCRM_MOBILE_PUBLISH_SECRET:-}" ]]; then
    PUBLISH_URL="${SCRM_MOBILE_PUBLISH_URL:-https://scrm.lunhuiyan.com/api/mobile/version/publish}"
    echo "==> [5/5] Waiting for App Store Connect to mark Build ${BUILD_NUM} VALID before publishing 11:00-13:00 update manifest"
    python3 - "$KEY_PATH" "$ASC_KEY_ID" "$ASC_ISSUER_ID" "$BUNDLE_ID" "$MARKETING_VER" "$BUILD_NUM" "$PUBLISH_URL" "$SCRM_MOBILE_PUBLISH_SECRET" "${IOS_RELEASE_NOTES:-}" <<'PY'
import base64, json, subprocess, sys, time, urllib.error, urllib.request

key_path, key_id, issuer_id, bundle_id, marketing_ver, build_num, publish_url, publish_secret, release_notes = sys.argv[1:10]

def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode("ascii")

def der_to_p1363(der: bytes) -> bytes:
    if der[0] != 0x30:
        raise ValueError("Invalid DER sequence")
    idx = 2 if der[1] < 0x80 else 2 + (der[1] & 0x7F)
    assert der[idx] == 0x02
    r_len = der[idx + 1]
    r = der[idx + 2 : idx + 2 + r_len]
    idx = idx + 2 + r_len
    assert der[idx] == 0x02
    s_len = der[idx + 1]
    s = der[idx + 2 : idx + 2 + s_len]
    return r.lstrip(b"\x00").rjust(32, b"\x00") + s.lstrip(b"\x00").rjust(32, b"\x00")

def make_jwt() -> str:
    iat = int(time.time())
    header = b64u(json.dumps({"alg": "ES256", "kid": key_id, "typ": "JWT"}, separators=(",", ":")).encode())
    payload = b64u(json.dumps({"iss": issuer_id, "iat": iat, "exp": iat + 600, "aud": "appstoreconnect-v1"}, separators=(",", ":")).encode())
    signing_input = f"{header}.{payload}".encode("ascii")
    der_sig = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", key_path], input=signing_input)
    return f"{header}.{payload}.{b64u(der_to_p1363(der_sig))}"

def asc_get(url: str) -> dict:
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {make_jwt()}"})
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))

apps = asc_get(f"https://api.appstoreconnect.apple.com/v1/apps?filter[bundleId]={bundle_id}&limit=5").get("data", [])
if not apps:
    print(f"WARN: App {bundle_id} not found in ASC; skipping version manifest publish")
    sys.exit(0)
app_id = apps[0]["id"]
install_url = f"itms-beta://beta.itunes.apple.com/v1/app/{app_id}"
print(f"ASC appId={app_id} polling build={build_num} until VALID...")

deadline = time.time() + 15 * 60
build_valid = False
last_state = "NOT_YET_LISTED"
while time.time() < deadline:
    try:
        res = asc_get(f"https://api.appstoreconnect.apple.com/v1/builds?filter[app]={app_id}&filter[version]={build_num}&limit=5")
        items = res.get("data", [])
        if items:
            state = items[0].get("attributes", {}).get("processingState", "")
            last_state = state
            print(f"ASC build {build_num} state={state}", flush=True)
            if state == "VALID":
                build_valid = True
                break
            if state in ("FAILED", "INVALID"):
                print(f"ERROR: ASC build {build_num} entered terminal state={state}; aborting manifest publish", file=sys.stderr)
                sys.exit(1)
    except Exception as exc:
        print(f"ASC poll transient error: {exc}", flush=True)
    time.sleep(15)

if not build_valid:
    print(f"WARN: ASC build {build_num} did not reach VALID within 15m (last={last_state}); skipping auto-publish to avoid locking out users")
    sys.exit(0)

body = json.dumps({
    "platform": "ios",
    "latestVersion": marketing_ver,
    "minSupportedVersion": marketing_ver,
    "buildNumber": int(build_num),
    "minSupportedBuild": int(build_num),
    "forceAllDay": True,
    "forceWindowStart": "",
    "forceWindowEnd": "",
    "forceWindowTzOffsetMinutes": 480,
    "notifyDevices": True,
    "installUrl": install_url,
    "releaseNotes": release_notes or f"WA Desk v{marketing_ver} (Build {build_num}) 已发布至 TestFlight。",
}).encode("utf-8")

pub_req = urllib.request.Request(
    publish_url,
    data=body,
    method="POST",
    headers={
        "Content-Type": "application/json",
        "Authorization": f"Bearer {publish_secret}",
    },
)
try:
    with urllib.request.urlopen(pub_req, timeout=20) as resp:
        print(f"Version manifest published ({resp.status}): {resp.read().decode('utf-8')}")
except urllib.error.HTTPError as err:
    print(f"ERROR: Failed to publish version manifest: HTTP {err.code} {err.read().decode('utf-8', 'ignore')}", file=sys.stderr)
    sys.exit(1)
PY
  fi

  echo "==> Release pipeline (${MODE}) PASSED!"
  exit 0
fi

echo "Usage: $0 [verify|testflight|ad-hoc]" >&2
exit 2
