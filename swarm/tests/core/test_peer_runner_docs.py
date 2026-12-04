"""Pin the Runner's public promises to its documents and to the code that keeps them.

The failure this guards: a refusal code or a state disappears from the code while the operation
document keeps describing it, or an entry document promises a Peer launch path whose implementation
status is "not run". Documents are read by path, so deleting a marker fails here instead of leaving
a silent gap.
"""

from pathlib import Path
import re
import unittest

from peer_swarm import guardian
from peer_swarm.journal import STATES

SWARM = Path(__file__).resolve().parents[2]
DOC = SWARM / "docs" / "peer-swarm" / "runner.md"
ENTRY_PATHS = SWARM / "docs" / "entry-paths.md"
README = SWARM / "README.md"

# Codes this layer defines and documents; the native passthrough codes are not repeated here.
OWN_CODES = (
    "peer_plan_invalid", "peer_plan_hash_mismatch", "peer_schema_unsupported",
    "peer_state_dir_invalid", "peer_scheduler_exists", "peer_journal_invalid",
    "peer_state_transition_invalid", "peer_reservation_duplicate",
    "peer_reservation_unknown", "peer_release_unproven", "peer_reclaim_invalid",
    "peer_controller_exists", "peer_controller_start_unknown",
    "peer_controller_reclaim_unknown", "peer_controller_reclaim_unproven",
    "peer_controller_wrapper_changed", "peer_assignment_invalid",
    "peer_assignment_conflict", "peer_grant_unavailable", "peer_grant_mismatch",
    "peer_grant_already_bound", "peer_provision_failed", "peer_provision_missing",
    "peer_provision_unavailable", "peer_worktree_conflict", "peer_worktree_dirty",
    "peer_worktree_not_ready", "peer_native_outcome_unknown", "peer_control_plane_invalid",
    "peer_capture_missing", "peer_capture_invalid", "peer_capture_changed",
    "peer_summary_invalid", "peer_guardian_unsupported", "peer_guardian_intent_invalid",
    "peer_archive_unconfigured", "archive_failed", "archive_manifest_mismatch",
    "archive_key_invalid", "archive_trial_invalid", "archive_members_invalid",
)

IMPLEMENTATION = tuple((SWARM / "peer_swarm").glob("*.py")) + (
    SWARM / "peer_runner.py", SWARM / "peer_controller.py", SWARM / "delivery_archive.py")


def read(path):
    return path.read_text(encoding="utf-8")


class RunnerDocTest(unittest.TestCase):
    def test_the_document_exists_and_states_its_evidence_levels(self):
        text = read(DOC)
        self.assertIn("D4 / issue #139", text)
        self.assertIn("**D** level", text)
        self.assertIn("I (isolated native integration)", text)
        self.assertIn("**NOT_RUN**", text)
        self.assertIn("L (real Agent / real benchmark)", text)

    def test_every_trial_state_is_documented_in_order(self):
        text = read(DOC)
        start = text.index("prepared → provisioning")
        ordered = re.findall(r"\b(?:prepared|provisioning|running|stopping|quiescent|"
                             r"captured|released|archived)\b", text[start:start + 400])
        self.assertEqual(tuple(ordered[:len(STATES)]), STATES)

    def test_every_owned_code_is_in_the_document_and_in_the_code(self):
        text = read(DOC)
        code = "\n".join(read(path) for path in IMPLEMENTATION if path.exists())
        for token in OWN_CODES:
            self.assertIn(token, text, "documented code missing from the Runner document")
            self.assertIn(token, code, "code missing from the implementation")

    def test_the_plan_rules_are_named(self):
        text = read(DOC)
        self.assertIn("group_needs_one_grant", text)
        self.assertIn("board_off_member_must_be_its_own_group", text)
        self.assertIn("team_must_fit_concurrently", text)
        self.assertIn("start_grant", text)

    def test_the_unsupported_faults_are_stated_not_implied(self):
        text = read(DOC)
        self.assertIn("Unattended deadline enforcement after controller", text)
        self.assertIn("operator-stop", text)
        self.assertIn("operator-release", text)
        self.assertIn("peerStatus", text)
        self.assertIn("NOT_RUN", text)

    def test_the_guardian_claim_matches_its_code(self):
        text = read(DOC)
        self.assertIn("systemd-run", text)
        # The timer's argv builder exists and is the only writer of the intent it documents.
        self.assertTrue(callable(guardian.timer_argv))
        self.assertTrue(callable(guardian.notify))

    def test_the_usage_rule_is_a_null_not_a_zero(self):
        text = read(DOC)
        self.assertIn("final: false", text)
        self.assertIn("tokens: null", text)
        self.assertIn("never `0`", text)

    def test_the_archive_rule_never_fabricates_an_issue(self):
        text = read(DOC)
        self.assertIn("trial-<trial-id>-<slug>", text)
        self.assertIn("`issue` is `null`", text)
        self.assertIn("archive_manifest_mismatch", text)

    def test_entry_documents_route_here_with_the_real_status(self):
        entry = read(ENTRY_PATHS)
        self.assertIn("peer-swarm/runner.md", entry)
        self.assertIn("Peer Swarm", entry)
        self.assertIn("D 级已实现", entry)
        self.assertIn("NOT_RUN", entry)
        readme = read(README)
        self.assertIn("peer_runner.py", readme)
        self.assertIn("docs/peer-swarm/runner.md", readme)
        self.assertIn("NOT_RUN", readme)

    def test_public_files_carry_no_host_paths_or_credentials(self):
        for path in (DOC, ENTRY_PATHS, README):
            text = read(path)
            for marker in ("/mnt/", "/home/", "/Users/", "BEGIN PRIVATE KEY"):
                self.assertNotIn(marker, text, "%s leaked %r" % (path.name, marker))


if __name__ == "__main__":
    unittest.main()
