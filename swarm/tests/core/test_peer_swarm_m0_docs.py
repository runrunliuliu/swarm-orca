"""Pin the M0 decision record (D1 / issue #136) to its design and to its non-claims.

D1 froze the interfaces D2–D6 implement. The failure this guards is a record that drifts into an
implementation claim: the parent design stops pointing at it, the BLOCKED live check disappears, or
the frozen interface names are deleted while later work keeps citing "M0 decided". The test reads
both documents by path, so deleting a marker fails here instead of leaving a silent gap.
"""

import unittest
from pathlib import Path

import blast_radius

ROOT = Path(__file__).resolve().parents[2]
REPOSITORY_ROOT = ROOT.parent

DESIGN = "swarm/docs/design/peer-swarm-board.md"
RECORD = "swarm/docs/design/peer-swarm-m0-decisions.md"

DECISION_HEADINGS = (
    "## 2. D1-1",
    "## 3. D1-2",
    "## 4. D1-3",
    "## 5. D1-4",
    "## 6. D1-5",
    "## 7. D1-6",
    "## 8. D1-7",
)

# One marker per frozen decision: the capability a controller launches under, the grant field, the
# observer refusal, the bridge capability, and the issue-less archive name.
DECISION_MARKERS = (
    "`orchestration.controller-launch.v1`",
    "`boardConfigHash`",
    "`board_observer_required`",
    "`orchestration.peer.v1`",
    "trial-<trial-id>-<slug>",
)

# The record must keep saying these two things in words: a new required grant field would make every
# stored grant unreadable, and an unsupported fault may not be reported as unattended readiness.
BOUNDARY_MARKERS = (
    "必须可选",
    "不得宣称",
)

# The live native check is the one acceptance item that cannot be claimed from source review.
BLOCKED_MARKERS = (
    "原生 live 核验 = BLOCKED",
    "**BLOCKED**（无授权",
)

# Native prerequisites are separate issues; the record states which work is *not* native.
NATIVE_PACKAGES = ("**N1**", "**N2**", "不是原生依赖的项")

# Decision 2's guardian is only legitimate while the controller is alive: a strict/granted Run's
# stop/release requires the pinned coordinator's live proof, so a separate host timer cannot act as
# a stop authority after the controller dies and the fallback is a native package (N3).
GUARDIAN_MARKERS = (
    "不存在合法的独立主机 guardian 路由",
    "**N3**",
)


def read(relative):
    return (REPOSITORY_ROOT / relative).read_text(encoding="utf-8")


def missing(text, markers):
    return [marker for marker in markers if marker not in text]


def record_problems(design, record):
    """`{path: [missing markers]}`; empty means the record still says what it froze."""
    problems = {}
    absent = missing(
        record,
        DECISION_HEADINGS
        + DECISION_MARKERS
        + BOUNDARY_MARKERS
        + BLOCKED_MARKERS
        + NATIVE_PACKAGES
        + GUARDIAN_MARKERS,
    )
    if absent:
        problems[RECORD] = absent
    if Path(RECORD).name not in design:
        problems[DESIGN] = [Path(RECORD).name]
    return problems


class PeerSwarmM0DocumentTests(unittest.TestCase):
    def test_the_parent_design_points_at_the_frozen_decisions(self):
        design = read(DESIGN)
        self.assertIn(Path(RECORD).name, design)
        # The status line must not read as if M0 were still open or already implemented.
        self.assertIn("M0 decisions are frozen", design)

    def test_each_m0_question_is_answered_and_each_boundary_kept(self):
        self.assertEqual(record_problems(read(DESIGN), read(RECORD)), {})

    def test_the_live_check_is_recorded_as_blocked_not_as_a_pass(self):
        record = read(RECORD)
        # Both the header verdict and the acceptance-table row must stay BLOCKED: a record that only
        # mentions the word somewhere could still claim a pass in the table.
        for marker in BLOCKED_MARKERS:
            self.assertIn(marker, record)

    def test_a_record_that_drops_a_frozen_interface_is_rejected(self):
        # Synthetic negative: without this, deleting a section from the real file would still pass.
        text = "## 2. D1-1\n\ncontroller identity works.\n"
        self.assertEqual(missing(text, DECISION_MARKERS), list(DECISION_MARKERS))
        self.assertIn("`boardConfigHash`", missing(text, DECISION_MARKERS))

    def test_both_documents_select_this_guard(self):
        for relative in (DESIGN, RECORD):
            with self.subTest(path=relative):
                self.assertIn("core.test_peer_swarm_m0_docs",
                              blast_radius.path_policy_modules(relative))


if __name__ == "__main__":
    unittest.main()
