"""Pin the E1 pre-registration (issue #144) to what it must keep claiming.

The failure this guards: a pre-registration template quietly turning into a results note — the
`NOT_RUN` status disappearing, the claim tiers collapsing into one, the "an unfilled placeholder is
a refusal" rule being softened, or the arm shapes drifting away from the plan rules the Runner
actually enforces. It also keeps the public file free of host paths, credentials and real ids.
"""

from pathlib import Path
import unittest

from peer_swarm import plan
from peer_swarm.errors import Refusal

SWARM = Path(__file__).resolve().parents[2]
DOC = SWARM / "docs" / "peer-swarm" / "experiment-e1-prereg.md"
RUNNER = SWARM / "docs" / "peer-swarm" / "runner.md"
ENTRY_PATHS = SWARM / "docs" / "entry-paths.md"


def read(path):
    return path.read_text(encoding="utf-8")


class PreregistrationDocTest(unittest.TestCase):
    def test_the_document_exists_and_refuses_to_claim_evidence(self):
        text = read(DOC)
        self.assertIn("issue #144", text)
        self.assertIn("pre-registration **template**", text)
        self.assertIn("NOT_RUN", text)
        self.assertIn("authorizes nothing", text)
        self.assertIn("927cdfa3", text)

    def test_claim_tiers_are_separated_and_tier1_is_exploratory(self):
        text = read(DOC)
        self.assertIn("tier1-cooperative", text)
        self.assertIn("Exploratory", text)
        self.assertIn("Isolation-controlled", text)
        self.assertIn("not a general effectiveness proof", text)

    def test_the_statistical_unit_is_the_block_not_the_member(self):
        text = read(DOC)
        self.assertIn("**The unit is the block, not the member.**", text)
        self.assertIn("never counted as replicates", text)

    def test_the_arm_shapes_name_the_rules_the_plan_enforces(self):
        text = read(DOC)
        self.assertIn("team_must_fit_concurrently", text)
        self.assertIn("board_off_member_must_be_its_own_group", text)
        # The rules named above are the ones `plan.validate` really applies to a Board ON/OFF plan.
        base = {"schemaVersion": 1, "trialId": "t",
                "task": {"prompt": "p", "promptSha256": plan.prompt_hash("p")},
                "runtime": {"cli": "orca", "agent": "trae", "model": "gpt-5.6-sol"},
                "baseline": {"repo": "/r", "baseSha": "0" * 40, "scaffoldSha": "1" * 40},
                "limits": {"maxWorkers": 2, "controllerLimit": 2, "launchSkewMs": 0,
                           "startupTimeoutMs": 1000, "perWorkerDurationMs": 1000,
                           "trialDeadlineAt": "2999-01-01T00:00:00+00:00", "stopGraceMs": 0,
                           "evaluatorDrainMs": 0},
                "budget": {"maxSubmissions": 1}, "board": {"enabled": True}, "evaluator": None,
                "selection": {"direction": "maximize",
                              "tieBreak": ["earliestAccepted", "candidateSha256"]}}
        grant = {"path": "/g.json", "sha256": "2" * 64}

        def member(member_id, group, order):
            return {"memberId": member_id, "group": group, "order": order, "grantRef": grant}

        wide = dict(base, members=[member("a", "team", 0), member("b", "team", 1),
                                   member("c", "team", 2)])
        with self.assertRaises(Refusal) as caught:
            plan.validate(wide, require_future_deadline=False)
        self.assertEqual(caught.exception.code, "peer_plan_invalid")
        self.assertEqual(caught.exception.details.get("reason"), "team_must_fit_concurrently")

        shared = dict(base, board={"enabled": False},
                      members=[member("a", "block", 0), member("b", "block", 1)])
        with self.assertRaises(Refusal) as caught:
            plan.validate(shared, require_future_deadline=False)
        self.assertEqual(caught.exception.details.get("reason"),
                         "board_off_member_must_be_its_own_group")

    def test_unfilled_placeholders_are_blocking_and_never_defaults(self):
        text = read(DOC)
        self.assertIn("An\nunfilled placeholder is a refusal, not a default.", text)
        self.assertIn("cannot start while any row is a placeholder", text)
        self.assertIn("The runner invents no value", text)

    def test_unknown_usage_and_hidden_scoring_rules_are_stated(self):
        text = read(DOC)
        self.assertIn("`tokens: null`", text)
        self.assertIn("never `0`", text)
        self.assertIn("frozen", text)
        self.assertIn("hidden best-of-N is never reported as if it had been the chosen", text)

    def test_the_freeze_record_and_archive_rule_are_present(self):
        text = read(DOC)
        self.assertIn("## 11. Freeze record", text)
        self.assertIn("new experiment id", text)
        self.assertIn("trial-<trial-id>-<slug>", text)
        self.assertIn("no global `sync`", text)

    def test_deviations_and_failures_stay_visible(self):
        text = read(DOC)
        self.assertIn("No arm is dropped", text)
        self.assertIn("nothing\n   is removed", text)
        self.assertIn("computed over the planned unit count, not over survivors", text)

    def test_both_entry_documents_route_here(self):
        self.assertIn("experiment-e1-prereg.md", read(ENTRY_PATHS))
        self.assertIn("experiment-e1-prereg.md", read(RUNNER))
        self.assertIn("authorizes no run either", read(RUNNER))

    def test_the_public_file_carries_no_host_paths_or_credentials(self):
        text = read(DOC)
        for marker in ("/mnt/", "/home/", "/Users/", "BEGIN PRIVATE KEY"):
            self.assertNotIn(marker, text, "pre-registration leaked %r" % marker)


if __name__ == "__main__":
    unittest.main()
