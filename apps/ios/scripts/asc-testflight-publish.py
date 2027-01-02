#!/usr/bin/env python3
"""App Store Connect TestFlight external distribution + safe SCRM version manifest publisher.

Workflow (mode=testflight or sync-external):
1. Poll ASC until the target build reaches processingState == VALID.
2. Discover external beta groups (isInternalGroup == false; all by default, or filtered by name).
3. Upsert TestFlight "What to Test" (betaBuildLocalizations) and enable autoNotifyEnabled.
4. Attach the build to all target external beta groups (idempotent).
5. If externalBuildState == READY_FOR_BETA_SUBMISSION, auto-submit betaAppReviewSubmissions.
6. Poll buildBetaDetail.externalBuildState until IN_BETA_TESTING before publishing
   minSupportedBuild to SCRM /api/mobile/version/publish. If external review is still pending
   past the wait budget, skip forced-update manifest publication so external testers are never
   locked out on an unavailable build.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

ASC_BASE = "https://api.appstoreconnect.apple.com"
TERMINAL_BUILD_STATES = {"FAILED", "INVALID"}
TERMINAL_EXTERNAL_BAD_STATES = {
    "BETA_REJECTED",
    "EXPIRED",
    "PROCESSING_EXCEPTION",
    "MISSING_EXPORT_COMPLIANCE",
}
EXTERNAL_LIVE_STATES = {"IN_BETA_TESTING"}


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def der_to_p1363(der: bytes) -> bytes:
    if len(der) < 8 or der[0] != 0x30:
        raise ValueError("Invalid DER ECDSA signature")
    idx = 2 if der[1] < 0x80 else 2 + (der[1] & 0x7F)
    if der[idx] != 0x02:
        raise ValueError("Expected ASN.1 INTEGER for r")
    r_len = der[idx + 1]
    r = der[idx + 2 : idx + 2 + r_len]
    idx = idx + 2 + r_len
    if der[idx] != 0x02:
        raise ValueError("Expected ASN.1 INTEGER for s")
    s_len = der[idx + 1]
    s = der[idx + 2 : idx + 2 + s_len]
    return r.lstrip(b"\x00").rjust(32, b"\x00") + s.lstrip(b"\x00").rjust(32, b"\x00")


class AscApiError(RuntimeError):
    def __init__(self, method: str, url: str, status: int, body: str):
        self.method = method
        self.url = url
        self.status = status
        self.body = body
        super().__init__(f"ASC {method} {url} failed with HTTP {status}: {body[:400]}")


class AscClient:
    def __init__(self, key_path: str, key_id: str, issuer_id: str, timeout: int = 30):
        self.key_path = key_path
        self.key_id = key_id
        self.issuer_id = issuer_id
        self.timeout = timeout

    def make_jwt(self) -> str:
        iat = int(time.time())
        header = b64u(
            json.dumps({"alg": "ES256", "kid": self.key_id, "typ": "JWT"}, separators=(",", ":")).encode("utf-8")
        )
        payload = b64u(
            json.dumps(
                {"iss": self.issuer_id, "iat": iat, "exp": iat + 600, "aud": "appstoreconnect-v1"},
                separators=(",", ":"),
            ).encode("utf-8")
        )
        signing_input = f"{header}.{payload}".encode("ascii")
        der_sig = subprocess.check_output(["openssl", "dgst", "-sha256", "-sign", self.key_path], input=signing_input)
        return f"{header}.{payload}.{b64u(der_to_p1363(der_sig))}"

    def request(self, method: str, path_or_url: str, payload: dict[str, Any] | None = None) -> tuple[int, dict[str, Any]]:
        url = path_or_url if path_or_url.startswith("http") else f"{ASC_BASE}{path_or_url}"
        headers = {
            "Authorization": f"Bearer {self.make_jwt()}",
            "Accept": "application/json",
        }
        data = None
        if payload is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                raw = resp.read().decode("utf-8", "replace").strip()
                parsed = json.loads(raw) if raw else {}
                return resp.status, parsed
        except urllib.error.HTTPError as err:
            raw = err.read().decode("utf-8", "replace").strip()
            raise AscApiError(method, url, err.code, raw) from err

    def get(self, path_or_url: str) -> dict[str, Any]:
        _, parsed = self.request("GET", path_or_url)
        return parsed

    def post(self, path_or_url: str, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        return self.request("POST", path_or_url, payload)

    def patch(self, path_or_url: str, payload: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        return self.request("PATCH", path_or_url, payload)


def parse_group_filter(raw: str) -> list[str]:
    return [part.strip() for part in str(raw or "").split(",") if part.strip()]


def select_external_groups(all_groups: list[dict[str, Any]], filter_names: list[str]) -> list[dict[str, Any]]:
    external = [g for g in all_groups if not bool(g.get("attributes", {}).get("isInternalGroup", False))]
    if not filter_names:
        return external
    wanted_lower = {name.lower() for name in filter_names}
    matched = [g for g in external if str(g.get("attributes", {}).get("name", "")).strip().lower() in wanted_lower]
    found_lower = {str(g.get("attributes", {}).get("name", "")).strip().lower() for g in matched}
    missing = [name for name in filter_names if name.lower() not in found_lower]
    if missing:
        available = [str(g.get("attributes", {}).get("name", "")) for g in external]
        raise RuntimeError(
            f"Requested external beta group(s) not found: {missing}. Available external groups: {available}"
        )
    return matched


def publish_manifest(
    publish_url: str,
    publish_secret: str,
    marketing_ver: str,
    build_num: int,
    install_url: str,
    release_notes: str,
) -> tuple[int, str]:
    body = json.dumps(
        {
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
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        publish_url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {publish_secret}",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.status, resp.read().decode("utf-8", "replace")


def wait_for_valid_build(
    asc: AscClient,
    app_id: str,
    build_num: str,
    timeout_sec: int,
    poll_interval_sec: int,
    sleep_fn=time.sleep,
    now_fn=time.time,
) -> dict[str, Any] | None:
    if not build_num:
        res = asc.get(
            f"/v1/builds?filter[app]={urllib.parse.quote(app_id)}&filter[processingState]=VALID&sort=-uploadedDate&limit=1"
        )
        items = res.get("data", [])
        return items[0] if items else None

    deadline = now_fn() + max(0, timeout_sec)
    last_state = "NOT_YET_LISTED"
    while True:
        try:
            res = asc.get(
                f"/v1/builds?filter[app]={urllib.parse.quote(app_id)}&filter[version]={urllib.parse.quote(str(build_num))}&sort=-uploadedDate&limit=5"
            )
            items = res.get("data", [])
            if items:
                build = items[0]
                state = str(build.get("attributes", {}).get("processingState", ""))
                last_state = state
                print(f"ASC build {build_num} processingState={state}", flush=True)
                if state == "VALID":
                    return build
                if state in TERMINAL_BUILD_STATES:
                    raise RuntimeError(f"ASC build {build_num} entered terminal processingState={state}")
        except AscApiError as exc:
            print(f"ASC build poll transient HTTP {exc.status}: {exc.body[:200]}", flush=True)
        except RuntimeError:
            raise
        except Exception as exc:
            print(f"ASC build poll transient error: {exc}", flush=True)

        if now_fn() >= deadline:
            print(
                f"WARN: ASC build {build_num} did not reach VALID within {timeout_sec}s (last={last_state}); skipping publish to avoid locking out users",
                flush=True,
            )
            return None
        sleep_fn(poll_interval_sec)


def upsert_whats_new(asc: AscClient, build_id: str, whats_new: str, dry_run: bool) -> None:
    locs = asc.get(f"/v1/builds/{urllib.parse.quote(build_id)}/betaBuildLocalizations?limit=50").get("data", [])
    existing_locales: set[str] = set()
    for loc in locs:
        loc_id = str(loc.get("id", ""))
        attrs = loc.get("attributes", {})
        locale = str(attrs.get("locale", ""))
        current_text = str(attrs.get("whatsNew") or "").strip()
        if locale:
            existing_locales.add(locale)
        if loc_id and current_text != whats_new:
            if dry_run:
                print(f"[dry-run] Would PATCH betaBuildLocalizations/{loc_id} ({locale})", flush=True)
            else:
                try:
                    asc.patch(
                        f"/v1/betaBuildLocalizations/{urllib.parse.quote(loc_id)}",
                        {
                            "data": {
                                "type": "betaBuildLocalizations",
                                "id": loc_id,
                                "attributes": {"whatsNew": whats_new},
                            }
                        },
                    )
                    print(f"Updated TestFlight What's New localization ({locale})", flush=True)
                except AscApiError as exc:
                    print(f"WARN: Failed updating localization {locale} (HTTP {exc.status}): {exc.body[:200]}", flush=True)

    if "zh-Hans" not in existing_locales:
        if dry_run:
            print("[dry-run] Would POST betaBuildLocalizations (zh-Hans)", flush=True)
        else:
            try:
                asc.post(
                    "/v1/betaBuildLocalizations",
                    {
                        "data": {
                            "type": "betaBuildLocalizations",
                            "attributes": {"locale": "zh-Hans", "whatsNew": whats_new},
                            "relationships": {"build": {"data": {"type": "builds", "id": build_id}}},
                        }
                    },
                )
                print("Created TestFlight What's New localization (zh-Hans)", flush=True)
            except AscApiError as exc:
                if exc.status != 409:
                    print(f"WARN: Failed creating zh-Hans localization (HTTP {exc.status}): {exc.body[:200]}", flush=True)


def fetch_build_beta_detail(asc: AscClient, build_id: str) -> tuple[str, str, str, bool]:
    res = asc.get(f"/v1/builds/{urllib.parse.quote(build_id)}/buildBetaDetail")
    data = res.get("data") or {}
    detail_id = str(data.get("id", ""))
    attrs = data.get("attributes") or {}
    external_state = str(attrs.get("externalBuildState", ""))
    internal_state = str(attrs.get("internalBuildState", ""))
    auto_notify = bool(attrs.get("autoNotifyEnabled", False))
    return detail_id, external_state, internal_state, auto_notify


def ensure_external_distribution(
    asc: AscClient,
    app_id: str,
    build_id: str,
    build_num: int,
    marketing_ver: str,
    release_notes: str,
    external_group_filter: list[str],
    external_wait_sec: int,
    poll_interval_sec: int,
    dry_run: bool,
    sleep_fn=time.sleep,
    now_fn=time.time,
) -> dict[str, Any]:
    all_groups = asc.get(f"/v1/apps/{urllib.parse.quote(app_id)}/betaGroups?limit=100").get("data", [])
    target_groups = select_external_groups(all_groups, external_group_filter)
    group_names = [str(g.get("attributes", {}).get("name", g.get("id", ""))) for g in target_groups]
    print(f"Target external beta groups ({len(target_groups)}): {group_names}", flush=True)

    if not target_groups:
        return {
            "has_external_groups": False,
            "external_groups": [],
            "external_ready": True,
            "external_state": "NO_EXTERNAL_GROUPS",
            "attached_groups": [],
            "review_submitted": False,
        }

    whats_new = (release_notes or "").strip() or f"WA Desk v{marketing_ver} (Build {build_num}) 更新内容。"
    upsert_whats_new(asc, build_id, whats_new, dry_run=dry_run)

    detail_id, external_state, internal_state, auto_notify = fetch_build_beta_detail(asc, build_id)
    print(
        f"Initial buildBetaDetail id={detail_id} internal={internal_state} external={external_state} autoNotify={auto_notify}",
        flush=True,
    )

    if detail_id and not auto_notify:
        if dry_run:
            print(f"[dry-run] Would PATCH buildBetaDetails/{detail_id} autoNotifyEnabled=true", flush=True)
        else:
            try:
                asc.patch(
                    f"/v1/buildBetaDetails/{urllib.parse.quote(detail_id)}",
                    {
                        "data": {
                            "type": "buildBetaDetails",
                            "id": detail_id,
                            "attributes": {"autoNotifyEnabled": True},
                        }
                    },
                )
                print("Enabled buildBetaDetails.autoNotifyEnabled=true", flush=True)
            except AscApiError as exc:
                if exc.status != 409:
                    print(f"WARN: Failed setting autoNotifyEnabled (HTTP {exc.status}): {exc.body[:200]}", flush=True)

    attached_now: list[str] = []

    for grp in target_groups:
        gid = str(grp.get("id", ""))
        gname = str(grp.get("attributes", {}).get("name", gid))
        # ASC forbids GET /v1/builds/{id}/betaGroups (HTTP 403 GET_RELATED not allowed);
        # check membership from the betaGroup side via GET /v1/betaGroups/{gid}/builds instead.
        grp_builds = asc.get(
            f"/v1/betaGroups/{urllib.parse.quote(gid)}/builds?fields[builds]=version&limit=200"
        ).get("data", [])
        already_attached = any(str(b.get("id", "")) == build_id for b in grp_builds)
        if already_attached:
            print(f"Build {build_num} already attached to external group '{gname}' ({gid})", flush=True)
            continue
        if dry_run:
            print(f"[dry-run] Would attach Build {build_num} to external group '{gname}' ({gid})", flush=True)
            attached_now.append(gname)
            continue
        try:
            asc.post(
                f"/v1/betaGroups/{urllib.parse.quote(gid)}/relationships/builds",
                {"data": [{"type": "builds", "id": build_id}]},
            )
            print(f"Attached Build {build_num} to external group '{gname}' ({gid})", flush=True)
            attached_now.append(gname)
        except AscApiError as exc:
            if exc.status == 409:
                print(f"Build {build_num} already linked to external group '{gname}' (HTTP 409)", flush=True)
            else:
                raise

    if dry_run:
        return {
            "has_external_groups": True,
            "external_groups": group_names,
            "external_ready": external_state in EXTERNAL_LIVE_STATES,
            "external_state": external_state,
            "attached_groups": attached_now,
            "review_submitted": False,
        }

    # Allow ASC a brief moment after group attachment to transition externalBuildState
    if attached_now and poll_interval_sec > 0:
        sleep_fn(min(3, poll_interval_sec))

    review_submitted = False
    deadline = now_fn() + max(0, external_wait_sec)
    last_state = external_state

    while True:
        try:
            _, cur_state, _, _ = fetch_build_beta_detail(asc, build_id)
            last_state = cur_state
            print(f"ASC build {build_num} externalBuildState={cur_state}", flush=True)

            if cur_state in EXTERNAL_LIVE_STATES:
                return {
                    "has_external_groups": True,
                    "external_groups": group_names,
                    "external_ready": True,
                    "external_state": cur_state,
                    "attached_groups": attached_now,
                    "review_submitted": review_submitted,
                }

            if cur_state in TERMINAL_EXTERNAL_BAD_STATES:
                raise RuntimeError(f"ASC build {build_num} entered blocked externalBuildState={cur_state}")

            if cur_state == "READY_FOR_BETA_SUBMISSION" and not review_submitted:
                try:
                    asc.post(
                        "/v1/betaAppReviewSubmissions",
                        {
                            "data": {
                                "type": "betaAppReviewSubmissions",
                                "relationships": {"build": {"data": {"type": "builds", "id": build_id}}},
                            }
                        },
                    )
                    review_submitted = True
                    print(f"Submitted Build {build_num} for Apple Beta App Review", flush=True)
                except AscApiError as exc:
                    if exc.status == 409:
                        review_submitted = True
                        print(f"Build {build_num} beta review submission already exists (HTTP 409)", flush=True)
                    else:
                        raise
        except RuntimeError:
            raise
        except AscApiError as exc:
            print(f"ASC external state poll transient HTTP {exc.status}: {exc.body[:200]}", flush=True)
        except Exception as exc:
            print(f"ASC external state poll transient error: {exc}", flush=True)

        if now_fn() >= deadline:
            return {
                "has_external_groups": True,
                "external_groups": group_names,
                "external_ready": False,
                "external_state": last_state,
                "attached_groups": attached_now,
                "review_submitted": review_submitted,
            }
        sleep_fn(poll_interval_sec)


def run_pipeline(
    asc: AscClient,
    *,
    bundle_id: str,
    marketing_ver: str,
    build_num: str,
    publish_url: str,
    publish_secret: str,
    release_notes: str,
    external_groups_raw: str = "",
    valid_timeout_sec: int = 900,
    external_wait_sec: int = 600,
    poll_interval_sec: int = 15,
    dry_run: bool = False,
    publish_fn=publish_manifest,
    sleep_fn=time.sleep,
    now_fn=time.time,
) -> dict[str, Any]:
    apps = asc.get(f"/v1/apps?filter[bundleId]={urllib.parse.quote(bundle_id)}&limit=5").get("data", [])
    if not apps:
        print(f"WARN: App {bundle_id} not found in ASC; skipping external sync & manifest publish", flush=True)
        return {"status": "app_not_found", "published": False}

    app_id = str(apps[0]["id"])
    install_url = f"itms-beta://beta.itunes.apple.com/v1/app/{app_id}"
    print(f"ASC appId={app_id} resolving build={build_num or 'latest-valid'}...", flush=True)

    build = wait_for_valid_build(
        asc,
        app_id,
        build_num,
        timeout_sec=valid_timeout_sec,
        poll_interval_sec=poll_interval_sec,
        sleep_fn=sleep_fn,
        now_fn=now_fn,
    )
    if not build:
        return {"status": "build_not_valid_in_time", "published": False}

    build_id = str(build["id"])
    resolved_build_num = int(str(build.get("attributes", {}).get("version") or build_num))
    print(f"Resolved VALID build id={build_id} buildNumber={resolved_build_num}", flush=True)

    ext = ensure_external_distribution(
        asc,
        app_id=app_id,
        build_id=build_id,
        build_num=resolved_build_num,
        marketing_ver=marketing_ver,
        release_notes=release_notes,
        external_group_filter=parse_group_filter(external_groups_raw),
        external_wait_sec=external_wait_sec,
        poll_interval_sec=poll_interval_sec,
        dry_run=dry_run,
        sleep_fn=sleep_fn,
        now_fn=now_fn,
    )

    if dry_run:
        print(
            f"[dry-run] Summary: build={resolved_build_num} externalGroups={ext['external_groups']} "
            f"externalState={ext['external_state']} externalReady={ext['external_ready']} (manifest publish skipped in dry-run)",
            flush=True,
        )
        return {"status": "dry_run_ok", "build_number": resolved_build_num, "published": False, **ext}

    if not ext["external_ready"]:
        print(
            f"WARN: Build {resolved_build_num} attached to external group(s) {ext['external_groups']}, "
            f"but externalBuildState={ext['external_state']} did not reach IN_BETA_TESTING within {external_wait_sec}s. "
            f"Skipping /api/mobile/version/publish so external testers are NOT locked out by force-update! "
            f"Once Apple approves the build, run iOS Release with mode=sync-external and target_build_number={resolved_build_num}.",
            flush=True,
        )
        return {"status": "awaiting_external_review", "build_number": resolved_build_num, "published": False, **ext}

    if not publish_secret or not publish_url:
        print("INFO: SCRM_MOBILE_PUBLISH_SECRET/URL not provided; external distribution complete without SCRM manifest publish.", flush=True)
        return {"status": "external_ready_no_manifest", "build_number": resolved_build_num, "published": False, **ext}

    status, resp_body = publish_fn(
        publish_url,
        publish_secret,
        marketing_ver,
        resolved_build_num,
        install_url,
        release_notes,
    )
    print(f"Version manifest published ({status}): {resp_body}", flush=True)
    return {"status": "published", "build_number": resolved_build_num, "published": True, **ext}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Distribute TestFlight build to external groups and safely publish SCRM version manifest.")
    parser.add_argument("--key-path", required=True)
    parser.add_argument("--key-id", required=True)
    parser.add_argument("--issuer-id", required=True)
    parser.add_argument("--bundle-id", required=True)
    parser.add_argument("--marketing-version", default="0.1.0")
    parser.add_argument("--build-number", default="")
    parser.add_argument("--publish-url", default=os.environ.get("SCRM_MOBILE_PUBLISH_URL", ""))
    parser.add_argument("--publish-secret", default=os.environ.get("SCRM_MOBILE_PUBLISH_SECRET", ""))
    parser.add_argument("--release-notes", default="")
    parser.add_argument("--external-groups", default=os.environ.get("IOS_EXTERNAL_BETA_GROUPS", ""))
    parser.add_argument("--valid-timeout-sec", type=int, default=900)
    parser.add_argument("--external-wait-sec", type=int, default=600)
    parser.add_argument("--poll-interval-sec", type=int, default=15)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    asc = AscClient(args.key_path, args.key_id, args.issuer_id)
    try:
        result = run_pipeline(
            asc,
            bundle_id=args.bundle_id,
            marketing_ver=args.marketing_version,
            build_num=args.build_number.strip(),
            publish_url=args.publish_url.strip(),
            publish_secret=args.publish_secret.strip(),
            release_notes=args.release_notes,
            external_groups_raw=args.external_groups,
            valid_timeout_sec=args.valid_timeout_sec,
            external_wait_sec=args.external_wait_sec,
            poll_interval_sec=args.poll_interval_sec,
            dry_run=args.dry_run,
        )
        print("ASC_TESTFLIGHT_RESULT=" + json.dumps(result, ensure_ascii=False), flush=True)
        return 0
    except urllib.error.HTTPError as err:
        print(f"ERROR: Failed publishing version manifest: HTTP {err.code} {err.read().decode('utf-8', 'ignore')}", file=sys.stderr)
        return 1
    except Exception as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
