"""Pin the two example plans to the schema, the evaluator config hash and the document.

The failure this guards: an example that stopped validating (its pins drifting from the committed
evaluator config), or the document promising that a validating plan is launchable. Both files are
synthetic; nothing here launches anything.
"""

import json
from pathlib import Path
import unittest

from peer_swarm import config
from peer_swarm import plan
from peer_swarm.errors import Refusal

SWARM = Path(__file__).resolve().parents[2]
EXAMPLES = SWARM / "examples"
TEAM = EXAMPLES / "peer-trial-plan-team.example.json"
INDEPENDENT = EXAMPLES / "peer-trial-plan-independent.example.json"
EVALUATOR_CONFIG = EXAMPLES / "peer-evaluator-config.example.json"
CONTRACT = EXAMPLES / "peer-trial-contract-v2.json"
DOC = SWARM / "docs" / "peer-swarm" / "plan-skeleton.md"


def read_document(path):
    return json.loads(path.read_text(encoding="utf-8"))


class PlanSkeletonExampleTest(unittest.TestCase):
    def setUp(self):
        self.team = plan.validate(read_document(TEAM))
        self.independent = plan.validate(read_document(INDEPENDENT))

    def test_both_arms_validate_and_resolve_to_their_declared_shape(self):
        self.assertEqual(
            plan.resolved(self.team),
            {"peers": 2, "runs": 1, "worktrees": 2, "workerLimit": 2,
             "controllerLimit": 2, "controllerCapacity": 1})
        self.assertEqual(
            plan.resolved(self.independent),
            {"peers": 4, "runs": 4, "worktrees": 4, "workerLimit": 4,
             "controllerLimit": 2, "controllerCapacity": 2})

    def test_the_arms_are_two_documents_with_opposite_board_flags(self):
        self.assertIs(self.team["board"]["enabled"], True)
        self.assertIs(self.independent["board"]["enabled"], False)

    def test_a_team_is_one_group_with_one_grant(self):
        groups = plan.group_members(self.team)
        self.assertEqual([group["group"] for group in groups], ["team-a"])
        self.assertEqual([member["memberId"] for member in groups[0]["members"]],
                         ["team-a-1", "team-a-2"])
        self.assertEqual(groups[0]["grantRef"]["path"], "/srv/synthetic/grants/team-a.json")

    def test_every_independent_member_is_its_own_run_and_grant(self):
        groups = plan.group_members(self.independent)
        self.assertEqual(len(groups), len(self.independent["members"]))
        for group in groups:
            self.assertEqual(len(group["members"]), 1)
        grants = {group["grantRef"]["path"] for group in groups}
        self.assertEqual(len(grants), len(groups), "independent members must not share a grant")

    def test_the_evaluator_pin_is_recomputed_not_trusted(self):
        expected = config.config_hash(read_document(EVALUATOR_CONFIG))
        for pinned in (self.team, self.independent):
            self.assertEqual(pinned["evaluator"]["configSha256"], expected)

    def test_the_independent_arm_cannot_be_made_by_flipping_the_flag(self):
        flipped = dict(self.team, board={"enabled": False})
        with self.assertRaises(Refusal) as caught:
            plan.validate(flipped)
        self.assertEqual(caught.exception.details.get("reason"),
                         "board_off_member_must_be_its_own_group")

    def test_a_team_wider_than_the_worker_limit_is_refused(self):
        narrow = dict(self.team, limits=dict(self.team["limits"], maxWorkers=1))
        with self.assertRaises(Refusal) as caught:
            plan.validate(narrow)
        self.assertEqual(caught.exception.details.get("reason"), "team_must_fit_concurrently")

    def test_a_prompt_edit_without_its_hash_is_refused(self):
        edited = dict(self.team, task={"prompt": "different prompt",
                                       "promptSha256": self.team["task"]["promptSha256"]})
        with self.assertRaises(Refusal) as caught:
            plan.validate(edited)
        self.assertEqual(caught.exception.details.get("reason"), "prompt_hash_mismatch")

    def test_the_plan_hashes_differ_between_arms(self):
        self.assertNotEqual(plan.plan_hash(self.team), plan.plan_hash(self.independent))

    def test_the_shared_contract_fixture_pins_accept_and_reject_boundaries(self):
        cases = read_document(CONTRACT)["cases"]
        self.assertGreaterEqual(len(cases), 8)
        for case in cases:
            with self.subTest(case=case["name"]):
                if case["expect"] == "accept":
                    validated = plan.validate(case["plan"])
                    self.assertEqual(validated["schemaVersion"], case["plan"]["schemaVersion"])
                    # The validated document is the submitted bytes: optional fields are never
                    # defaulted into the hash input.
                    self.assertEqual(plan.plan_hash(validated), plan.plan_hash(case["plan"]))
                    continue
                with self.assertRaises(Refusal) as caught:
                    plan.validate(case["plan"])
                self.assertEqual(caught.exception.code, case.get("code", "peer_plan_invalid"))

    def test_the_document_states_why_it_is_two_documents_and_what_it_does_not_prove(self):
        text = DOC.read_text(encoding="utf-8")
        self.assertIn("plan-global", text)
        self.assertIn("team_must_fit_concurrently", text)
        self.assertIn("board_off_member_must_be_its_own_group", text)
        self.assertIn("is an analysis grouping, not a Run", text)
        self.assertIn("What offline validation does not prove", text)
        self.assertIn("**precondition check on the document**", text)
        self.assertRegex(text, r'never "this plan would\s+run"')
        self.assertIn("evaluator_isolation_tier_unsupported", text)
        self.assertIn("experiment-e1-prereg.md", text)

    def test_the_examples_carry_no_host_paths_or_real_identifiers(self):
        for path in (TEAM, INDEPENDENT, DOC):
            text = path.read_text(encoding="utf-8")
            for marker in ("/mnt/", "/home/", "/Users/", "BEGIN PRIVATE KEY"):
                self.assertNotIn(marker, text, "%s leaked %r" % (path.name, marker))


if __name__ == "__main__":
    unittest.main()
