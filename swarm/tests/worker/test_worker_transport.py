"""Declared launch transport per reviewed agent; no native call and no Agent is started."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from coordinator_io import file_ref
from coordinator_worker_plan import build_plan
from coordinator_worker_profiles import (AGENT_TRANSPORT, AGENTS, PROFILES, TRANSPORTS,
                                        resolve, transport)
import offline_env
import trae_exec_capture


class TransportTableTests(unittest.TestCase):
    def test_every_reviewed_agent_declares_a_known_transport(self):
        # A reviewed agent cannot be added to the whitelist without deciding its transport;
        # otherwise this table would silently abstain for it.
        self.assertEqual(set(AGENT_TRANSPORT), set(AGENTS))
        self.assertLessEqual(set(AGENT_TRANSPORT.values()),
                             {"both"} | {wanted + "-only" for wanted in TRANSPORTS})

    def test_tui_only_agents_refuse_exec(self):
        for agent in ("pi", "codex-ark", "codebuddy"):
            with self.subTest(agent=agent):
                self.assertEqual(transport(agent), "tui-only")
                with self.assertRaisesRegex(
                        ValueError,
                        "agent_transport_unsupported:" + agent + ":exec:tui-only"):
                    transport(agent, "exec")

    def test_trae_keeps_both_reviewed_shapes(self):
        # Exec is not a fallback here: it is the separately reviewed capture contract.
        self.assertEqual(transport("trae"), "both")
        self.assertEqual(transport("trae", "exec"), "both")

    def test_unreviewed_agent_abstains_instead_of_matching_any_transport(self):
        self.assertIsNone(transport("claude"))
        self.assertIsNone(transport("claude", "exec"))

    def test_unknown_transport_shape_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "unknown_launch_transport:batch"):
            transport("trae", "batch")


class TransportInPlansTests(unittest.TestCase):
    def setUp(self):
        # These assertions control the active policy explicitly, so a private Operator override
        # in the caller's environment must not change which file the plan pins.
        self.addCleanup(offline_env.cleared().stop)
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.multi_profiles = Path(self.temp.name).resolve() / "multi-profiles.json"
        self.multi_profiles.write_text(json.dumps({
            "schema_version": 1,
            "scope": "swarm_worker_only",
            "profiles": {
                "gpt-5.6-sol": {
                    "agent": "trae", "effort": "high",
                    "backend_variant": "max", "blocked_reason": None},
                "example-pi-model": {
                    "agent": "pi", "effort": None,
                    "backend_variant": None, "blocked_reason": None},
                "codex-ark/example-ark-model": {
                    "agent": "codex-ark", "effort": None,
                    "backend_variant": None, "blocked_reason": None},
                "deepseek-v4.1-flash": {
                    "agent": "codebuddy", "effort": None,
                    "backend_variant": None, "blocked_reason": None},
            },
        }))

    def request(self, model="deepseek/deepseek-flash", profiles_path=None):
        target = PROFILES if profiles_path is None else profiles_path
        return {"schema_version": 2, "cli": "/verified/orca-server-cli",
                "run": "run_test", "task": "task_test", "model": model,
                "profiles_sha256": file_ref(target)["sha256"],
                "placement": {"kind": "existing", "worktree": "id:repo::/workspace"}}

    def test_bundled_profile_records_pi_tui_only_transport(self):
        _, profile = resolve("deepseek/deepseek-flash", file_ref(PROFILES)["sha256"])
        self.assertEqual(profile["launch_transport"], "tui-only")
        plan = build_plan(self.request())
        self.assertEqual(plan["launch_transport"], "tui")
        self.assertEqual(plan["resolved_profile"]["launch_transport"], "tui-only")
        self.assertFalse(plan["effectsApplied"])

    def test_resolved_profile_records_the_declared_transport(self):
        with patch("coordinator_worker_profiles.PROFILES", self.multi_profiles):
            for model, expected in (("gpt-5.6-sol", "both"), ("example-pi-model", "tui-only"),
                                    ("codex-ark/example-ark-model", "tui-only"),
                                    ("deepseek-v4.1-flash", "tui-only")):
                with self.subTest(model=model):
                    _, profile = resolve(model, file_ref(self.multi_profiles)["sha256"])
                    self.assertEqual(profile["launch_transport"], expected)

    def test_worker_plan_declares_tui_and_the_agent_shape(self):
        with patch("coordinator_worker_profiles.PROFILES", self.multi_profiles):
            for model, expected in (("gpt-5.6-sol", "both"),
                                    ("codex-ark/example-ark-model", "tui-only"),
                                    ("deepseek-v4.1-flash", "tui-only")):
                with self.subTest(model=model):
                    plan = build_plan(self.request(model, self.multi_profiles))
                    # worker-start launches a runtime-managed TUI agent; there is no exec shape here.
                    self.assertEqual(plan["launch_transport"], "tui")
                    self.assertEqual(plan["resolved_profile"]["launch_transport"], expected)
                    self.assertFalse(plan["effectsApplied"])

    def test_agent_without_a_tui_shape_fails_before_a_plan_exists(self):
        # The fail-closed path: if a future reviewed agent only ships an exec launch, this plan
        # path must refuse it rather than emit a TUI launch that the vendor cannot honor.
        with patch("coordinator_worker_profiles.PROFILES", self.multi_profiles), \
                patch.dict(AGENT_TRANSPORT, {"trae": "exec-only"}):
            with self.assertRaisesRegex(
                    ValueError, "agent_transport_unsupported:trae:tui:exec-only"):
                build_plan(self.request("gpt-5.6-sol", self.multi_profiles))

    def test_capture_refuses_a_plan_that_did_not_declare_exec(self):
        # A TUI plan carries argv for the native launch, not for the capture adapter.
        with tempfile.TemporaryDirectory() as temp:
            plan_path = Path(temp, "plan.json")
            plan_path.write_text(json.dumps({"adapter": "trae-exec-stream-v1",
                                             "launch_transport": "tui"}))
            with self.assertRaisesRegex(ValueError, "only an exec plan"):
                trae_exec_capture.run(plan_path, Path(temp, "capture"))


if __name__ == "__main__":
    unittest.main()
