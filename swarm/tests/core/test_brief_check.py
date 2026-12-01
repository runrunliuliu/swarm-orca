"""`brief_check.py`: which declared brief values are refused, and which refusal names what (issue #107).

Why these cases: the bug was a brief that left a handoff value out, so the tests are written from
the reader's side - a complete brief passes, and every way of not declaring a value fails with the
field named. The synthetic briefs are built in a temporary tree because the checks are about real
paths; nothing here touches the repository or a deployment.
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import brief_check

TESTS = Path(__file__).resolve().parents[1]
SWARM = TESTS.parent


class Brief:
    """A brief written into a scratch tree, plus the real paths its values point at."""

    def __init__(self, case):
        self.scratch = tempfile.TemporaryDirectory()
        case.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name).resolve()
        self.worktree = self.root / "worktree"
        self.worktree.mkdir()
        self.archive = self.root / "archive" / "run-1"
        self.archive.mkdir(parents=True)
        self.policy = self.root / "private" / "policy.md"
        self.policy.parent.mkdir()
        self.policy.write_text("# private policy\n", encoding="utf-8")
        self.path = self.root / "BRIEF.md"
        self.values = {
            "working directory": str(self.worktree),
            "archive directory": str(self.archive),
            "private-policy entry": f"{self.policy} @ artifact-2026.01",
            "writable allowlist": "swarm/brief_check.py, swarm/tests/core/",
            "fix items": "fix item F1 -> swarm/brief_check.py, swarm/tests/core/test_brief_check.py",
        }

    def text(self, **overrides):
        """The brief as markdown. `None` removes a line, a string replaces it verbatim."""
        values = dict(self.values)
        values.update(overrides)
        lines = ["# Brief D", "", "## Handoff paths", ""]
        for field in brief_check.FIELDS:
            if values.get(field) is not None:
                lines.append(f"- {field}: {values[field]}")
        if values.get("fix items") is not None:
            items = values["fix items"]
            for item in (items if isinstance(items, (list, tuple)) else [items]):
                lines.append(f"- {item}")
        return "\n".join(lines) + "\n"

    def write(self, **overrides):
        self.path.write_text(self.text(**overrides), encoding="utf-8")
        return self.path


def cli(path, *options):
    return subprocess.run([sys.executable, "-B", str(SWARM / "brief_check.py"), *options, str(path)],
                          capture_output=True, text=True)


class CompleteBriefTests(unittest.TestCase):
    def test_a_complete_brief_passes_and_reports_the_declared_values(self):
        brief = Brief(self)
        values, problems = brief_check.validate(brief.text())
        self.assertEqual(problems, [])
        self.assertEqual(values[brief_check.WORKING], str(brief.worktree))
        self.assertEqual(values[brief_check.ARCHIVE], str(brief.archive))
        self.assertEqual(values["fix items"],
                         {"F1": ["swarm/brief_check.py", "swarm/tests/core/test_brief_check.py"]})

    def test_the_command_exits_zero_and_says_so(self):
        brief = Brief(self)
        done = cli(brief.write())
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("1 brief(s) ok", done.stdout)

    def test_json_reports_the_same_verdict(self):
        brief = Brief(self)
        done = cli(brief.write(), "--json")
        self.assertEqual(done.returncode, 0, done.stderr)
        report = json.loads(done.stdout)
        self.assertTrue(report["ok"])
        self.assertEqual(report["briefs"][0]["values"][brief_check.WORKING], str(brief.worktree))


class RefusalTests(unittest.TestCase):
    """One test per way a brief can leave a handoff value undeclared or unusable."""

    def assertRefused(self, problems, field, needle=None):
        named = [problem for problem in problems if problem.startswith(field + ":")]
        self.assertTrue(named, f"no problem named {field!r}: {problems}")
        if needle is not None:
            self.assertTrue(any(needle in problem for problem in named), named)

    def test_a_missing_field_is_named_and_the_command_exits_two(self):
        brief = Brief(self)
        text = brief.text(**{"private-policy entry": None})
        _, problems = brief_check.validate(text)
        self.assertRefused(problems, brief_check.POLICY, "not declared")

        done = cli(brief.write(**{"private-policy entry": None}))
        self.assertEqual(done.returncode, 2)
        self.assertIn("private-policy entry: not declared", done.stderr)

    def test_the_two_absolute_paths_must_differ(self):
        brief = Brief(self)
        _, problems = brief_check.validate(brief.text(**{"archive directory": str(brief.worktree)}))
        self.assertRefused(problems, brief_check.ARCHIVE, "must differ")

    def test_a_path_that_does_not_exist_is_refused(self):
        brief = Brief(self)
        _, problems = brief_check.validate(brief.text(**{"archive directory": str(brief.root / "gone")}))
        self.assertRefused(problems, brief_check.ARCHIVE, "no such directory")

    def test_a_relative_working_directory_is_refused(self):
        brief = Brief(self)
        _, problems = brief_check.validate(brief.text(**{"working directory": "worktree"}))
        self.assertRefused(problems, brief_check.WORKING, "absolute")

    def test_the_working_directory_can_never_be_none(self):
        brief = Brief(self)
        _, problems = brief_check.validate(brief.text(**{"working directory": "none: read only"}))
        self.assertRefused(problems, brief_check.WORKING, "not a handoff path")

    def test_an_unreadable_policy_entry_is_refused(self):
        brief = Brief(self)
        with mock.patch.object(brief_check, "is_readable", return_value=False):
            _, problems = brief_check.validate(brief.text())
        self.assertRefused(problems, brief_check.POLICY, "not readable")

    @unittest.skipIf(os.geteuid() == 0, "root reads a 0o000 file, so the mode proves nothing")
    def test_the_readability_check_reads_the_mode(self):
        brief = Brief(self)
        brief.policy.chmod(0o000)
        self.addCleanup(brief.policy.chmod, 0o644)
        self.assertFalse(brief_check.is_readable(brief.policy))
        _, problems = brief_check.validate(brief.text())
        self.assertRefused(problems, brief_check.POLICY, "not readable")

    def test_the_policy_entry_must_carry_its_version(self):
        brief = Brief(self)
        _, problems = brief_check.validate(brief.text(**{"private-policy entry": str(brief.policy)}))
        self.assertRefused(problems, brief_check.POLICY, "pinned version")

    def test_a_trailing_at_without_a_version_is_refused(self):
        # The value is stripped, so `@` with nothing after it is the same failure as no `@` at all:
        # there is a version separator and no version.
        brief = Brief(self)
        _, problems = brief_check.validate(
            brief.text(**{"private-policy entry": f"{brief.policy} @ "}))
        self.assertRefused(problems, brief_check.POLICY, "pinned version")

    def test_an_empty_allowlist_is_refused(self):
        brief = Brief(self)
        _, problems = brief_check.validate(brief.text(**{"writable allowlist": ""}))
        self.assertRefused(problems, brief_check.ALLOWLIST, "empty")

    def test_an_absolute_allowlist_entry_is_refused(self):
        brief = Brief(self)
        _, problems = brief_check.validate(
            brief.text(**{"writable allowlist": "/etc/passwd", "fix items": None}))
        self.assertRefused(problems, brief_check.ALLOWLIST, "repo-relative")

    def test_a_bare_none_is_not_a_declaration(self):
        brief = Brief(self)
        _, problems = brief_check.validate(brief.text(**{"archive directory": "none"}))
        self.assertRefused(problems, brief_check.ARCHIVE, "needs a reason")

    def test_none_with_a_reason_is_a_declaration(self):
        brief = Brief(self)
        values, problems = brief_check.validate(
            brief.text(**{"archive directory": "none: task produces no files", "fix items": None}))
        self.assertEqual(problems, [])
        self.assertEqual(values[brief_check.ARCHIVE], "none: task produces no files")

    def test_a_fix_item_file_outside_the_allowlist_is_refused(self):
        brief = Brief(self)
        _, problems = brief_check.validate(
            brief.text(**{"fix items": "fix item F2 -> swarm/tests/blast_radius.py"}))
        self.assertRefused(problems, "fix item F2", "not covered")

    def test_a_fix_item_file_covered_by_an_allowlist_directory_passes(self):
        brief = Brief(self)
        values, problems = brief_check.validate(
            brief.text(**{"fix items": "fix item F2 -> swarm/tests/core/test_other.py"}))
        self.assertEqual(problems, [])
        self.assertEqual(values["fix items"], {"F2": ["swarm/tests/core/test_other.py"]})

    def test_a_fix_item_may_not_declare_an_absolute_path(self):
        brief = Brief(self)
        _, problems = brief_check.validate(
            brief.text(**{"fix items": "fix item F3 -> /etc/passwd"}))
        self.assertRefused(problems, "fix item F3", "repo-relative")

    def test_a_fix_item_without_files_is_refused(self):
        brief = Brief(self)
        _, problems = brief_check.validate(brief.text(**{"fix items": "fix item F4 -> "}))
        self.assertTrue(any(problem.startswith("fix item:") and "expected" in problem
                            for problem in problems), problems)

    def test_a_review_brief_declares_an_empty_allowlist_explicitly(self):
        brief = Brief(self)
        _, problems = brief_check.validate(
            brief.text(**{"writable allowlist": "none: read-only review", "fix items": None}))
        self.assertEqual(problems, [])

    def test_an_unreadable_brief_file_is_reported_by_name(self):
        brief = Brief(self)
        done = cli(brief.root / "absent.md")
        self.assertEqual(done.returncode, 2)
        self.assertIn("unreadable brief", done.stderr)

    def test_every_refusal_scenario_exits_two_on_the_command_line(self):
        # The in-process tests above assert the problems; this one pins the CLI contract acceptance
        # item 4 names - each scenario exits 2 and the field is on stderr - so a `main()` that
        # returned 0 while `validate()` still reported the problem cannot pass unnoticed. Each value
        # is computed from the same scratch Brief the subtest writes, so "same path" really is the
        # same path.
        cases = (
            ("archive directory", lambda brief: str(brief.worktree),
             brief_check.ARCHIVE, "must differ"),
            ("archive directory", lambda brief: str(brief.root / "gone"),
             brief_check.ARCHIVE, "no such directory"),
            ("working directory", lambda brief: "worktree",
             brief_check.WORKING, "absolute"),
            ("working directory", lambda brief: "none: read only",
             brief_check.WORKING, "not a handoff path"),
            ("private-policy entry", lambda brief: str(brief.policy),
             brief_check.POLICY, "pinned version"),
            ("writable allowlist", lambda brief: "",
             brief_check.ALLOWLIST, "empty"),
        )
        for field, value_for, expected_field, needle in cases:
            with self.subTest(field=field, needle=needle):
                brief = Brief(self)
                done = cli(brief.write(**{field: value_for(brief)}))
                self.assertEqual(done.returncode, 2, done.stdout + done.stderr)
                self.assertIn(f"{expected_field}:", done.stderr)
                self.assertIn(needle, done.stderr)

    @unittest.skipIf(os.geteuid() == 0, "root reads a 0o000 file, so the mode proves nothing")
    def test_an_unreadable_policy_entry_exits_two_on_the_command_line(self):
        brief = Brief(self)
        brief.policy.chmod(0o000)
        self.addCleanup(brief.policy.chmod, 0o644)
        done = cli(brief.write())
        self.assertEqual(done.returncode, 2, done.stdout + done.stderr)
        self.assertIn("private-policy entry: entry is not readable", done.stderr)

    def test_a_fix_item_id_may_contain_a_hyphen(self):
        brief = Brief(self)
        values, problems = brief_check.validate(
            brief.text(**{"fix items": "fix item F-2 -> swarm/brief_check.py"}))
        self.assertEqual(problems, [])
        self.assertEqual(values["fix items"], {"F-2": ["swarm/brief_check.py"]})

    def test_a_file_where_a_directory_is_required_says_so(self):
        brief = Brief(self)
        a_file = brief.root / "not-a-dir"
        a_file.write_text("x", encoding="utf-8")
        _, problems = brief_check.validate(
            brief.text(**{"archive directory": str(a_file)}))
        self.assertRefused(problems, brief_check.ARCHIVE, "not a directory")


class ShapeTests(unittest.TestCase):
    def test_a_brief_without_the_section_names_the_heading(self):
        _, problems = brief_check.validate("# Brief A\n\nCurrent worktree is the workspace.\n")
        self.assertTrue(any("missing section" in problem for problem in problems), problems)
        self.assertTrue(any("## Handoff paths" in problem for problem in problems), problems)

    def test_the_chinese_heading_is_accepted(self):
        brief = Brief(self)
        text = brief.text().replace("## Handoff paths", "## 交接路径")
        _, problems = brief_check.validate(text)
        self.assertEqual(problems, [])

    def test_markdown_emphasis_on_the_key_is_tolerated(self):
        brief = Brief(self)
        text = brief.text().replace("- working directory:", "- **working directory**:")
        _, problems = brief_check.validate(text)
        self.assertEqual(problems, [])

    def test_prose_outside_the_section_is_ignored(self):
        brief = Brief(self)
        text = "# Brief D\n\nFix items are listed under Handoff paths.\n\n" + brief.text()
        _, problems = brief_check.validate(text)
        self.assertEqual(problems, [])

    def test_a_field_declared_twice_is_refused(self):
        brief = Brief(self)
        text = brief.text() + f"- {brief_check.WORKING}: {brief.worktree}\n"
        _, problems = brief_check.validate(text)
        self.assertTrue(any("declared more than once" in problem for problem in problems), problems)


if __name__ == "__main__":
    unittest.main()
