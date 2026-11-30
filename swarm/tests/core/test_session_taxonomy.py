"""What a tool call is, mapped to one canonical kind: capitalised names, shell plumbing, runners."""

import json
import tempfile
import unittest
from pathlib import Path

from session_fixtures import WORKTREE, iso, pi_session, rollout, rollout_calls, write_jsonl
import session_taxonomy as taxonomy


class ToolTaxonomyTests(unittest.TestCase):
    """The taxonomy has to survive two real surprises: capitalised names and shell plumbing."""

    def kind(self, name, **arguments):
        return taxonomy.classify_tool(name, arguments)

    def test_claude_style_capitals_are_not_unknown(self):
        # traex-tui names its tools Bash/Read/Agent; a case-sensitive table reports exec_other.
        self.assertEqual(self.kind("Bash", command="grep -n x ."), "search")
        self.assertEqual(self.kind("Read", file_path="/x"), "read")
        self.assertEqual(self.kind("Agent", description="review"), "orchestration")

    def test_shell_plumbing_is_not_a_file_edit(self):
        # `2>&1` and `| tail` are not redirects; treating them as edits invented 8 edits out of 0.
        self.assertEqual(self.kind("Bash", command="gh pr merge 97 --merge 2>&1 | tail -5"),
                         "orchestration")
        self.assertEqual(self.kind("Bash", command="ls -la 2>&1 | head"), "read")
        self.assertEqual(self.kind("Bash", command="echo done > /tmp/evidence.txt"), "edit")

    def test_delivery_mutations_are_orchestration(self):
        for command in ("git push -u origin branch", "gh issue close 89", "orca worktree archive --json"):
            self.assertEqual(self.kind("Bash", command=command), "orchestration", command)

    def test_reads_tests_and_git(self):
        self.assertEqual(self.kind("Bash", command="git status --porcelain"), "read")
        self.assertEqual(self.kind("Bash", command="tests/run_blast.sh --range main"), "test")
        self.assertEqual(self.kind("Bash", command="PYTHONPATH=. python3 -m unittest core.test_x"),
                         "test")
        self.assertEqual(self.kind("Bash", command="cd /x && sed -n '1,20p' f"), "read")
        self.assertEqual(self.kind("Bash", command="cd /x && sed -i 's/a/b/' f"), "edit")

    def test_unknown_tool_is_not_guessed(self):
        self.assertEqual(self.kind("schedule_reminder", when="now"), "exec_other")


