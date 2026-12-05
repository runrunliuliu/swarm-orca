"""Pin the evidence-archive contract in the documents that state it (issue #109).

The bug was a contract gap, not a code bug: every document that mentioned "archive" could be read
as "archive the workspace", so a delivery could satisfy all of them and create no evidence
directory. A guard for that has to read the documents by path and fail when the rule stops being
stated — and it has to prove it is not vacuous, because a checker that passes on an empty string
would make the whole test green the day someone deletes the section.
"""

import unittest
from pathlib import Path

import blast_radius
from delivery_archive import ARCHIVED, NONE, UNVERIFIED, parse_comment

ROOT = Path(__file__).resolve().parents[2]
REPOSITORY_ROOT = ROOT.parent

DELIVERY_SKILL = "swarm/skills/worktree-delivery/SKILL.md"
RETRO_SKILL = "swarm/skills/issue-retrospective/SKILL.md"
RETRO_DESIGN = "swarm/docs/design/issue-retrospective.md"
ROOT_AGENTS = "AGENTS.md"
# The publisher ships `swarm/AGENTS.md` as the artifact's `code/AGENTS.md`; the repository root
# `AGENTS.md` is not published, so the rule has to be stated in both.
SWARM_AGENTS = "swarm/AGENTS.md"

# The minimum a reader needs to act correctly: which archive is meant, who names the directory,
# where it is registered, how it is found again, and that "there is none" is also a recorded value.
DELIVERY_MARKERS = (
    "### Two different archives",
    "`worktree archive` is metadata only",
    "issue-<number>-<title slug>",
    "<archive root>/index.jsonl",
    "append-only",
    "archived: <absolute dir> at <timestamp>",
    "archived: none (<why>)",
    "--worktree <repoId>::<path>",
    # The trial key is a query key too: it was supported by the library and missing from the CLI.
    "--trial <trial id>",
    "`unverified`",
    "`unknown`",
)

RETRO_MARKERS = (
    "index.jsonl",
    "archived: none (",
    "unverified",
)
# The skill must say what to do on `unknown`; the design record names the state itself.
RETRO_SKILL_MARKERS = RETRO_MARKERS + ("no step declared an archive",)
RETRO_DESIGN_MARKERS = RETRO_MARKERS + ("unknown",)

# Artifact-relative paths: this file is published as `code/AGENTS.md`, where `swarm/` is the root.
SWARM_AGENTS_MARKERS = (
    "delivery_archive.py",
    "index.jsonl",
    "archived: <目录> at <时间>",
    "none (<理由>)",
    "`unverified`",
    "`unknown`",
)

# The wording this contract replaced: an unnamed caller is what left the directory nobody owned.
RETIRED_WORDING = "the caller named"


def read(relative):
    """`relative` is repository-relative, the same form `blast_radius.PATH_MAP` uses."""
    return (REPOSITORY_ROOT / relative).read_text(encoding="utf-8")


def missing(text, markers):
    return [marker for marker in markers if marker not in text]


def document_problems(documents):
    """`{path: [missing markers]}` for the real contract documents; empty means the rule is stated."""
    problems = {}
    for relative, markers in documents.items():
        absent = missing(read(relative), markers)
        if absent:
            problems[relative] = absent
    for relative in (RETRO_SKILL, RETRO_DESIGN):
        if RETIRED_WORDING in read(relative):
            problems.setdefault(relative, []).append(RETIRED_WORDING)
    return problems


class DeliveryArchiveDocumentTests(unittest.TestCase):
    def test_the_contract_is_stated_where_a_delivery_reads_it(self):
        self.assertEqual(document_problems({
            DELIVERY_SKILL: DELIVERY_MARKERS,
            RETRO_SKILL: RETRO_SKILL_MARKERS,
            RETRO_DESIGN: RETRO_DESIGN_MARKERS,
            ROOT_AGENTS: ("<archive root>/index.jsonl", "archived: <dir> at", "none (<reason>)",
                          "swarm/delivery_archive.py"),
            SWARM_AGENTS: SWARM_AGENTS_MARKERS,
        }), {})

    def test_a_document_that_only_says_archive_the_workspace_is_rejected(self):
        # Synthetic negative: the checker must fail on the wording that was sufficient before this
        # issue. Without this, deleting the section from the real files would still pass.
        text = "## 5. Cleanup\n\narchive the workspace with `worktree archive` and report it.\n"
        self.assertEqual(missing(text, DELIVERY_MARKERS), list(DELIVERY_MARKERS))
        self.assertIn("`worktree archive` is metadata only", missing(text, DELIVERY_MARKERS))

    def test_the_quoted_comment_shapes_are_the_ones_the_tool_accepts(self):
        # Ties the prose to the parser: a document that invents a fourth shape fails here.
        statements = {
            "archived: /archive/issue-1-x at 2026-01-01T00:00:00+00:00": ARCHIVED,
            "archived: none (task produced no files)": NONE,
            "archived: unverified (directory moved away)": UNVERIFIED,
        }
        for statement, state in statements.items():
            with self.subTest(statement=statement):
                self.assertEqual(parse_comment(statement)["state"], state)

    def test_each_pinned_document_selects_this_guard(self):
        for relative in (DELIVERY_SKILL, RETRO_SKILL, RETRO_DESIGN, ROOT_AGENTS, SWARM_AGENTS):
            with self.subTest(path=relative):
                self.assertIn("core.test_delivery_archive_docs",
                              blast_radius.path_policy_modules(relative))


if __name__ == "__main__":
    unittest.main()
