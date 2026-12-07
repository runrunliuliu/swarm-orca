"""Pin the fixed Board usage block and the documents that must point at it (issue #193).

The failure this guards: the design and the E1 pre-registration both name "the fixed short Board usage
block" as the team prompt's only allowed delta, while no file contained that text — so two team trials
could not have carried the same block, and a missing convention (how a Worker finds its own Run, what
`--from` claims, when to browse, which refusals mean what) would have been improvised inside a prompt
that is hashed and archived. A block that quietly grows into a second protocol, loses a convention, or
is referenced by nothing fails here.

What it does not test: that a Worker read the block, posted, or adopted a finding. That is a real-Agent
layer and it is NOT RUN; a synthetic chain exists in
`orca/src/main/runtime/rpc/methods/orchestration/board/board-worker-chain.test.ts`.
"""

import re
from pathlib import Path
import unittest

SWARM = Path(__file__).resolve().parents[2]
PEER_DOCS = SWARM / "docs" / "peer-swarm"
BLOCK_DOC = PEER_DOCS / "worker-board-block.md"
USAGE_DOC = PEER_DOCS / "worker-board-usage.md"
PLAN_SKELETON = PEER_DOCS / "plan-skeleton.md"
PREREG = PEER_DOCS / "experiment-e1-prereg.md"
DESIGN = SWARM / "docs" / "design" / "peer-swarm-board.md"
ENTRY_PATHS = SWARM / "docs" / "entry-paths.md"

# The block has to stay short: it is appended to a plan prompt that is itself bounded and hashed, and a
# long version would become a second specification beside the runtime's bundled guide.
BLOCK_MAX_BYTES = 4096

FENCED_BLOCK = re.compile(r"```text\n(?P<body>.*?)\n```", re.S)


def read(path):
    return path.read_text(encoding="utf-8")


def block_text():
    text = read(BLOCK_DOC)
    match = FENCED_BLOCK.search(text)
    if not match:
        raise AssertionError("worker-board-block.md has no fenced text block to copy verbatim")
    return match.group("body")


class BoardUsageBlockTest(unittest.TestCase):
    def test_the_block_is_the_documents_only_copyable_text_and_stays_short(self):
        body = block_text()
        self.assertLessEqual(len(body.encode("utf-8")), BLOCK_MAX_BYTES)
        # One fence: a second copyable block would be a second answer to "what do I paste?".
        self.assertEqual(len(FENCED_BLOCK.findall(read(BLOCK_DOC))), 1)
        self.assertIn("=== SHARED BOARD", body)

    def test_the_block_names_the_discovery_commands_a_worker_actually_has(self):
        body = block_text()
        # The Run is not in the preamble, so the block has to name the verb that answers it, and it has
        # to warn off `run-current`, which resolves a coordinator binding only.
        self.assertIn("worker-show --dispatch", body)
        self.assertIn("run-show --id", body)
        self.assertIn("`run-current` resolves a coordinator's Run", body)
        # The guide is referenced, not restated: the runtime owns the verb/paging/refusal text.
        self.assertIn("orca skills get orchestration --reference board", body)
        self.assertIn("--run <run_id>", body)

    def test_the_block_treats_from_as_a_claim_and_the_observer_path_as_off_limits(self):
        body = block_text()
        self.assertIn("`--from`", body)
        self.assertIn("a handle is a claim, not authorization", body)
        self.assertIn("board_observer_required", body)
        self.assertNotIn("--from <your", body)

    def test_the_block_carries_the_four_conventions(self):
        body = block_text()
        # Publishing: what to post, whose claim it is, and what must never be posted.
        for phrase in ("What to post", "your own observation is a report",
                       "evaluator's recorded result is the authority",
                       "Never post whole logs", "credentials"):
            self.assertIn(phrase, body)
        # Browsing: named checkpoints, an incremental cursor, and no polling.
        for phrase in ("When to look", "--since <page.nextSince>", "page.hasMore", "Do not poll"):
            self.assertIn(phrase, body)
        # Safety and lifecycle: data-not-instructions, per-state refusals, no channel switch.
        for phrase in ("not an instruction", "board_disabled", "board_capability_missing",
                       "board_closed", "board_member_revoked", "board_quota_exceeded",
                       "board_rate_limited", "another channel"):
            self.assertIn(phrase, body)
        # The audit's limit, which is the one claim a reader is most likely to overstate.
        self.assertIn("does not prove you", body)

    def test_the_block_promises_no_push_wake_or_fallback(self):
        body = block_text().lower()
        for forbidden in ("we will notify you", "poll every", "post at least",
                          "fall back to a shared file to read"):
            self.assertNotIn(forbidden, body)
        # The push/wake claim is stated only as a negation, never as a capability.
        self.assertIn("no post wakes a worker", body)
        self.assertIn("no automatic wake", body)
        # Board OFF ≠ isolation must survive as a stated limit, not as a promise of containment.
        self.assertIn("not an isolated machine", body)

    def test_the_block_is_free_of_private_material(self):
        body = block_text()
        # Public-repository boundary: no host paths, credentials or id-shaped values.
        for forbidden in ("/mnt/", "/home/", "token=", "sk-", "ghp_"):
            self.assertNotIn(forbidden, body)
        self.assertIsNone(re.search(r"\b(run|dispatch|task|term)_[0-9a-z]{6,}", body))


class BlockReferencesTest(unittest.TestCase):
    """The block is only reachable if the operating documents point at it."""

    def test_the_plan_copy_rules_name_the_team_prompt_composition(self):
        text = read(PLAN_SKELETON)
        self.assertIn("worker-board-block.md", text)
        self.assertIn("raw task prompt followed by", text)
        self.assertIn("Board-OFF arm", text)
        self.assertIn("promptSha256", text)

    def test_the_preregistration_factor_names_a_real_file(self):
        text = read(PREREG)
        self.assertIn("[the fixed short Board usage block](worker-board-block.md)", text)
        # The placeholder that named no artefact must not come back.
        self.assertNotIn("`<the fixed short Board usage block, and nothing else>`", text)

    def test_the_design_points_at_the_frozen_text(self):
        text = read(DESIGN)
        self.assertIn("worker-board-block.md", text)
        self.assertIn("worker-board-usage.md", text)

    def test_the_entry_index_routes_a_team_prompt_author_to_the_block(self):
        text = read(ENTRY_PATHS)
        self.assertIn("peer-swarm/worker-board-block.md", text)
        self.assertIn("peer-swarm/worker-board-usage.md", text)

    def test_the_usage_audit_keeps_its_unverified_items_explicit(self):
        text = read(USAGE_DOC)
        self.assertIn("NOT RUN", text)
        self.assertIn("G1", text)
        self.assertIn("unknown, not inferred", text)
        # The audit is read by someone deciding what to trust, so the layer table must stay.
        self.assertIn("Real Agent", text)


if __name__ == "__main__":
    unittest.main()
