"""Pin the Worker brief contract where a Coordinator reads it (issue #107).

The bug was a contract gap: the skill said a dispatch needs an archive directory and a
version-pinned private-policy entry, but nothing required a *brief* to carry them, so a Worker
stopped to ask and the Coordinator answered one field at a time. Fixing that in prose is not a fix -
the next editor can drop the section and every test stays green - so this module reads the skill by
path, fails when a field, a source or a pre-dispatch step stops being stated, and proves it is not
vacuous on the wording that was sufficient before the fix.
"""

import unittest
from pathlib import Path

import blast_radius
import brief_check

REPOSITORY_ROOT = Path(__file__).resolve().parents[3]
SKILL = "swarm/skills/swarm-orchestration/SKILL.md"
GUARD = "core.test_worker_brief_docs"

# What a Coordinator needs in front of it: the fields, where each value comes from, the shape the
# checker reads, that "none" is a declaration only with a reason, and the three dispatch steps.
# Each source-of-value cell is pinned separately: an editor can blank the "Source of the value"
# column while leaving the field names intact, and the field-name markers alone would stay green.
# Step 1 is pinned because it is the step that says to copy the value rather than remember it.
CONTRACT_MARKERS = (
    "### Worker brief: the handoff fields, and where each value comes from",
    "## Handoff paths",
    "per-task",
    "per-Run",
    "per-deployment",
    "per-brief",
    "the absolute path returned when the Run was bound",
    "the deployment archive root",
    "the entry the deployed artifact pins",
    "the repo-relative paths this brief may write",
    # The full row, not just its source phrase: "the files each fix item has to touch" is repeated
    # in step 2, so blanking this table cell alone would leave that phrase and the marker green.
    "| `fix item -> files` | the files each fix item has to touch | per-brief |",
    "Create it before dispatch",
    "are not declarations",
    "Copy the values; do not remember them",
    "Compare the allowlist with the fix items",
    "non-empty difference set",
    "brief_check.py",
    "none: <reason>",
    "a passing brief is still not permission",
)

# Sufficient before the fix: the workspace was named and the search rule was stated, and nothing
# said where evidence outlives the task or which entry pinned the deployment's private policy.
RETIRED_WORDING = "Current worktree is the workspace."


def read(relative):
    return (REPOSITORY_ROOT / relative).read_text(encoding="utf-8")


def missing(text, markers):
    return [marker for marker in markers if marker not in text]


class WorkerBriefContractTests(unittest.TestCase):
    def test_the_contract_is_stated_where_a_dispatch_reads_it(self):
        text = read(SKILL)
        self.assertEqual(missing(text, CONTRACT_MARKERS), [])

    def test_every_field_the_checker_reads_is_a_row_and_a_template_line(self):
        # Ties the prose to the parser: a field renamed on one side and not the other fails here
        # instead of becoming a brief nobody can validate.
        text = read(SKILL)
        for field in brief_check.FIELDS:
            with self.subTest(field=field):
                self.assertIn(f"`{field}`", text)
                self.assertIn(f"- {field}:", text)

    def test_the_template_heading_is_the_one_the_checker_accepts(self):
        self.assertIn(f"## {brief_check.SECTION_HEADINGS[0].removeprefix('## ')}", read(SKILL))

    def test_the_old_wording_is_rejected_by_the_same_checker(self):
        # Synthetic negative, in two directions: the document markers are all absent from the old
        # style brief, and the brief checker refuses it. Without this, deleting the section from the
        # real skill would still pass the positive test above.
        text = RETIRED_WORDING + " Search inside your own worktree, never above it."
        self.assertEqual(missing(text, CONTRACT_MARKERS), list(CONTRACT_MARKERS))
        _, problems = brief_check.validate(text)
        self.assertTrue(any("missing section" in problem for problem in problems), problems)

    def test_the_retired_wording_did_not_come_back(self):
        self.assertNotIn(RETIRED_WORDING, read(SKILL))

    def test_this_skill_selects_this_guard(self):
        self.assertIn(GUARD, blast_radius.path_policy_modules(SKILL))
        # A sibling skill does not: the row is the bundle, not "any skills/ path".
        self.assertNotIn(GUARD, blast_radius.path_policy_modules(
            "swarm/skills/incident-triage/SKILL.md"))


if __name__ == "__main__":
    unittest.main()
