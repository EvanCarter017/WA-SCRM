import importlib.util
import pathlib
import unittest

SCRIPT_PATH = pathlib.Path(__file__).with_name("asc-testflight-publish.py")
spec = importlib.util.spec_from_file_location("asc_testflight_publish", SCRIPT_PATH)
mod = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(mod)


class FakeAscClient:
    def __init__(
        self,
        *,
        external_states: list[str],
        initial_attached_group_ids: list[str] | None = None,
        groups: list[dict] | None = None,
        localizations: list[dict] | None = None,
        auto_notify: bool = False,
    ):
        self.external_states = list(external_states)
        self.state_idx = 0
        self.attached_group_ids = set(initial_attached_group_ids or [])
        self.groups = groups if groups is not None else [
            {"id": "grp_internal", "attributes": {"name": "Internal Team", "isInternalGroup": True}},
            {"id": "grp_scrm", "attributes": {"name": "SCRM", "isInternalGroup": False}},
        ]
        self.localizations = list(localizations or [])
        self.auto_notify = auto_notify
        self.calls: list[tuple[str, str, dict | None]] = []

    def _current_external_state(self) -> str:
        idx = min(self.state_idx, len(self.external_states) - 1)
        val = self.external_states[idx]
        self.state_idx += 1
        return val

    def get(self, path: str) -> dict:
        self.calls.append(("GET", path, None))
        if path.startswith("/v1/apps?filter[bundleId]="):
            return {"data": [{"id": "6850141632"}]}
        if path.startswith("/v1/builds?filter[app]="):
            return {"data": [{"id": "bld_30", "attributes": {"version": "30", "processingState": "VALID"}}]}
        if path.startswith("/v1/apps/6850141632/betaGroups"):
            return {"data": self.groups}
        if path.startswith("/v1/builds/bld_30/betaBuildLocalizations"):
            return {"data": self.localizations}
        if path.startswith("/v1/builds/bld_30/betaGroups"):
            raise AssertionError("ASC forbids GET /v1/builds/{id}/betaGroups (HTTP 403 GET_RELATED)")
        if path.startswith("/v1/betaGroups/grp_scrm/builds"):
            data = [{"id": "bld_30", "attributes": {"version": "30"}}] if "grp_scrm" in self.attached_group_ids else []
            return {"data": data}
        if path.startswith("/v1/builds/bld_30/buildBetaDetail"):
            return {
                "data": {
                    "id": "bbd_30",
                    "attributes": {
                        "externalBuildState": self._current_external_state(),
                        "internalBuildState": "IN_BETA_TESTING",
                        "autoNotifyEnabled": self.auto_notify,
                    },
                }
            }
        raise AssertionError(f"Unexpected GET {path}")

    def post(self, path: str, payload: dict) -> tuple[int, dict]:
        self.calls.append(("POST", path, payload))
        if path == "/v1/betaGroups/grp_scrm/relationships/builds":
            self.attached_group_ids.add("grp_scrm")
            return 204, {}
        if path == "/v1/betaBuildLocalizations":
            self.localizations.append({"id": "loc_zh", "attributes": payload["data"]["attributes"]})
            return 201, {}
        if path == "/v1/betaAppReviewSubmissions":
            return 201, {}
        raise AssertionError(f"Unexpected POST {path}")

    def patch(self, path: str, payload: dict) -> tuple[int, dict]:
        self.calls.append(("PATCH", path, payload))
        if path == "/v1/buildBetaDetails/bbd_30":
            self.auto_notify = bool(payload["data"]["attributes"]["autoNotifyEnabled"])
            return 200, {}
        if path.startswith("/v1/betaBuildLocalizations/"):
            return 200, {}
        raise AssertionError(f"Unexpected PATCH {path}")


class TestAscTestFlightPublish(unittest.TestCase):
    def test_same_version_attaches_external_group_and_publishes_once_in_beta_testing(self):
        asc = FakeAscClient(
            external_states=["READY_FOR_BETA_TESTING", "BETA_APPROVED", "IN_BETA_TESTING"],
            auto_notify=False,
        )
        published = []
        clock = [1000.0]

        def fake_sleep(sec):
            clock[0] += sec

        res = mod.run_pipeline(
            asc,
            bundle_id="com.lunhuiyan.wadesk",
            marketing_ver="0.1.0",
            build_num="30",
            publish_url="https://scrm.lunhuiyan.com/api/mobile/version/publish",
            publish_secret="sec",
            release_notes="修复并优化体验",
            external_wait_sec=120,
            poll_interval_sec=10,
            publish_fn=lambda *a: (published.append(a) or (200, '{"ok":true}')),
            sleep_fn=fake_sleep,
            now_fn=lambda: clock[0],
        )

        self.assertEqual(res["status"], "published")
        self.assertTrue(res["published"])
        self.assertTrue(res["external_ready"])
        self.assertEqual(res["external_groups"], ["SCRM"])
        self.assertEqual(res["attached_groups"], ["SCRM"])
        self.assertFalse(res["review_submitted"])
        self.assertEqual(len(published), 1)
        self.assertEqual(published[0][3], 30)
        self.assertTrue(asc.auto_notify)
        post_paths = [p for m, p, _ in asc.calls if m == "POST"]
        self.assertIn("/v1/betaGroups/grp_scrm/relationships/builds", post_paths)
        self.assertIn("/v1/betaBuildLocalizations", post_paths)
        self.assertNotIn("/v1/betaAppReviewSubmissions", post_paths)

    def test_new_marketing_version_submits_beta_review_and_blocks_force_update_if_pending(self):
        asc = FakeAscClient(
            external_states=["READY_FOR_BETA_SUBMISSION", "READY_FOR_BETA_SUBMISSION", "WAITING_FOR_BETA_REVIEW", "IN_BETA_REVIEW"],
            auto_notify=True,
        )
        published = []
        clock = [2000.0]

        def fake_sleep(sec):
            clock[0] += sec

        res = mod.run_pipeline(
            asc,
            bundle_id="com.lunhuiyan.wadesk",
            marketing_ver="0.2.0",
            build_num="30",
            publish_url="https://scrm.lunhuiyan.com/api/mobile/version/publish",
            publish_secret="sec",
            release_notes="新版本 0.2.0",
            external_wait_sec=25,
            poll_interval_sec=10,
            publish_fn=lambda *a: (published.append(a) or (200, '{"ok":true}')),
            sleep_fn=fake_sleep,
            now_fn=lambda: clock[0],
        )

        self.assertEqual(res["status"], "awaiting_external_review")
        self.assertFalse(res["published"])
        self.assertFalse(res["external_ready"])
        self.assertTrue(res["review_submitted"])
        self.assertEqual(len(published), 0, "Must NEVER publish minSupportedBuild while external testers cannot download")
        review_posts = [p for m, p, _ in asc.calls if m == "POST" and p == "/v1/betaAppReviewSubmissions"]
        self.assertEqual(len(review_posts), 1, "Must submit beta review exactly once")

    def test_dry_run_makes_zero_mutations_and_never_publishes(self):
        asc = FakeAscClient(
            external_states=["IN_BETA_TESTING"],
            initial_attached_group_ids=["grp_scrm"],
            auto_notify=True,
        )
        published = []
        res = mod.run_pipeline(
            asc,
            bundle_id="com.lunhuiyan.wadesk",
            marketing_ver="0.1.0",
            build_num="",
            publish_url="https://scrm.lunhuiyan.com/api/mobile/version/publish",
            publish_secret="sec",
            release_notes="dry run test",
            dry_run=True,
            publish_fn=lambda *a: (published.append(a) or (200, '{"ok":true}')),
        )
        self.assertEqual(res["status"], "dry_run_ok")
        self.assertFalse(res["published"])
        self.assertTrue(res["external_ready"])
        self.assertEqual(len(published), 0)
        muts = [c for c in asc.calls if c[0] in ("POST", "PATCH")]
        self.assertEqual(muts, [])

    def test_rejected_external_build_raises_and_does_not_publish(self):
        asc = FakeAscClient(external_states=["READY_FOR_BETA_TESTING", "BETA_REJECTED"], auto_notify=True)
        published = []
        with self.assertRaises(RuntimeError):
            mod.run_pipeline(
                asc,
                bundle_id="com.lunhuiyan.wadesk",
                marketing_ver="0.1.0",
                build_num="30",
                publish_url="https://scrm.lunhuiyan.com/api/mobile/version/publish",
                publish_secret="sec",
                release_notes="",
                external_wait_sec=30,
                poll_interval_sec=5,
                publish_fn=lambda *a: (published.append(a) or (200, '{"ok":true}')),
                sleep_fn=lambda _: None,
            )
        self.assertEqual(len(published), 0)


if __name__ == "__main__":
    unittest.main()
