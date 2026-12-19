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

    def test_git_grep_is_a_search_not_a_read(self):
        # The search-tax rule reads only `kind == "search"`; `git grep` is the form AGENTS.md tells
        # agents to prefer, so classifying it as a read leaves the rule silently blind to it.
        self.assertEqual(self.kind("Bash", command="git grep -n file_sha256 -- 'swarm/*.py'"),
                         "search")
        self.assertEqual(self.kind("Bash", command="git status --porcelain"), "read")


class SearchTermsTests(unittest.TestCase):
    """Which token a search actually looked for: the pattern, not a flag value and not a path."""

    def terms(self, command, name="bash", **arguments):
        return taxonomy.search_terms(name, arguments, command)

    def test_shell_search_pattern_is_the_first_positional(self):
        self.assertEqual(self.terms("rg -n foo swarm"), ["foo"])
        self.assertEqual(self.terms("git grep -n file_sha256 -- 'swarm/*.py'"), ["file_sha256"])
        self.assertEqual(self.terms("cd /x && rg -n 'a|b' . | tail -5"), ["a|b"])

    def test_value_flag_is_not_mistaken_for_the_pattern(self):
        # `--max-depth 3` used to put `3` in front of the real pattern, hiding every hit.
        self.assertEqual(self.terms("rg -n --max-depth 3 blind_symbol_search ."),
                         ["blind_symbol_search"])
        self.assertEqual(self.terms("rg -A 3 -m 2 session_windows swarm"), ["session_windows"])

    def test_pattern_flags_and_find_name_are_read(self):
        self.assertEqual(self.terms("grep -e 'a|b' -e dag ."), ["a|b", "dag"])
        self.assertEqual(self.terms("find . -name '*.py' -type f"), ["*.py"])
        self.assertEqual(self.terms("python3 swarm/fast_search.py build_facts"), ["build_facts"])
        # `-g` filters paths in `rg`; it is not a pattern and its value must not become one.
        self.assertEqual(self.terms("rg -g '*.py' file_sha256 swarm"), ["file_sha256"])

    def test_grep_extended_regex_flag_does_not_swallow_the_pattern(self):
        # `-E` is the extended-regex boolean for `grep` but `--encoding` (takes a value) for `rg`;
        # a shared value-flag table read the path as the pattern and hid every indexed hit.
        self.assertEqual(self.terms("grep -E 'file_sha256' swarm/session_records.py"),
                         ["file_sha256"])
        self.assertEqual(self.terms("grep -n -E 'file_sha256|build_facts' swarm/"),
                         ["file_sha256|build_facts"])
        self.assertEqual(self.terms("git grep -E 'file_sha256' -- 'swarm/*.py'"), ["file_sha256"])
        # For ripgrep the value really is consumed, so the next token is the pattern.
        self.assertEqual(self.terms("rg -E utf-8 file_sha256 swarm"), ["file_sha256"])

    def test_a_pattern_file_states_no_extractable_pattern(self):
        # `grep -f pats.txt check` searches the *contents* of pats.txt; `check` is the target, not
        # the pattern, and returning it invents a blind-search pointer against a path.
        self.assertEqual(self.terms("grep -f pats.txt check"), [])
        self.assertEqual(self.terms("rg --file=pats.txt build_facts swarm"), [])

    def test_fd_value_flags_are_skipped_before_the_pattern(self):
        self.assertEqual(self.terms("fd -t f build_facts"), ["build_facts"])
        self.assertEqual(self.terms("fd -e py -t f session_windows"), ["session_windows"])

    def test_structured_search_tool_states_its_pattern_as_an_argument(self):
        self.assertEqual(self.terms(None, name="Grep", pattern="dispatch_identity", path="swarm"),
                         ["dispatch_identity"])
        # A path is not a pattern: naming a file does not say what was looked for in it.
        self.assertEqual(self.terms(None, name="Grep", path="swarm"), [])

    def test_a_command_that_searches_for_nothing_has_no_terms(self):
        for command in ("ls -la", "git status --porcelain", ""):
            self.assertEqual(self.terms(command), [], command)


class TestScopeTests(unittest.TestCase):
    """Whole suite, selected subset, or neither - the axis the test-cost dimension compares."""

    def test_the_suite_runner_is_full_without_a_selector(self):
        for command in ("tests/run_offline.sh", "tests/run_offline.sh --fast --jobs 4",
                        "cd /x && tests/run_offline.sh 2>&1 | tail -20"):
            self.assertEqual(taxonomy.test_scope(command), taxonomy.FULL_SCOPE, command)

    def test_selectors_narrow_the_suite_runner(self):
        for command in ('tests/run_offline.sh --modules a.b c.d',
                        'tests/run_offline.sh -p "test_coordinator_*"'):
            self.assertEqual(taxonomy.test_scope(command), taxonomy.TARGETED_SCOPE, command)

    def test_blast_radius_and_single_modules_are_targeted(self):
        for command in ("tests/run_blast.sh --range HEAD~1",
                        "PYTHONPATH=.:tests python3 -B -m unittest operators.test_operator_monitor",
                        "python3 -m pytest swarm/tests -q", "pytest -k weird"):
            self.assertEqual(taxonomy.test_scope(command), taxonomy.TARGETED_SCOPE, command)

    def test_discovery_and_bare_pytest_are_full(self):
        for command in ("PYTHONPATH=.:tests python3 -m unittest discover -s tests",
                        "env -u SWARM_WORKER_PROFILES PYTHONPATH=.:tests python3 -B -m unittest "
                        "discover -s tests", "pytest",
                        "node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts"):
            self.assertEqual(taxonomy.test_scope(command), taxonomy.FULL_SCOPE, command)

    def test_vitest_paths_are_targeted(self):
        self.assertEqual(taxonomy.test_scope(
            "node node_modules/vitest/vitest.mjs run --config config/vitest.config.ts a/b.test.ts"),
            taxonomy.TARGETED_SCOPE)

    def test_selection_only_runs_are_unknown_not_zero(self):
        # `--list` and `--dry-run` select without running: counting them as full-suite cost would
        # invent time nobody spent.
        for command in ("tests/run_offline.sh --list", "tests/run_blast.sh --range main --dry-run",
                        "npm test", "go test ./...", None):
            self.assertIsNone(taxonomy.test_scope(command), command)

    def test_annotate_call_attaches_both_facts(self):
        call = taxonomy.annotate_call({"kind": "test", "name": "Bash",
                                       "command": "tests/run_offline.sh"})
        self.assertEqual(call["test_scope"], taxonomy.FULL_SCOPE)
        self.assertEqual(call["search_terms"], [])
        search = taxonomy.annotate_call({"kind": "search", "name": "Grep", "command": None},
                                        {"pattern": "build_facts"})
        self.assertIsNone(search["test_scope"])
        self.assertEqual(search["search_terms"], ["build_facts"])


class ReadTargetTests(unittest.TestCase):
    """Which file and which line range a read opened - the unit the overlap arithmetic needs."""

    def target(self, command, name="bash", **arguments):
        return taxonomy.read_target(name, arguments, command)

    def test_sed_ranges_are_read(self):
        for command, expected in (("sed -n '10,30p' swarm/x.py", (10, 30)),
                                  ("sed -n '10,+5p' swarm/x.py", (10, 15)),
                                  ("sed -n '50p' swarm/x.py", (50, 50))):
            target = self.target(command)
            self.assertEqual((target["start"], target["end"]), expected, command)
            self.assertEqual(target["source"], "command")

    def test_head_states_its_count_or_states_nothing(self):
        self.assertEqual(self.target("head -n 20 swarm/x.py")["end"], 20)
        self.assertEqual(self.target("head -20 swarm/x.py")["end"], 20)
        # A bare `head f` implies ten lines but says nothing: unknown, not guessed.
        self.assertIsNone(self.target("head swarm/x.py"))

    def test_whole_file_reads_state_no_end(self):
        target = self.target("cat swarm/x.py")
        self.assertEqual((target["path"], target["start"], target["end"]),
                         ("swarm/x.py", 1, None))

    def test_read_tool_arguments_carry_the_range(self):
        target = self.target(None, name="Read", path="/x/y.py", offset=40, limit=20)
        self.assertEqual((target["start"], target["end"], target["source"]), (40, 59, "arguments"))
        # `end_line` is absolute, not a count: reading 5..9 is four lines, not 5..13.
        target = self.target(None, name="Read", Path="/x/y.py", start_line=5, end_line=9)
        self.assertEqual((target["start"], target["end"]), (5, 9))
        self.assertIsNone(self.target(None, name="Read", path="/x/y.py")["end"])

    def test_a_write_or_a_search_is_not_a_read_target(self):
        for command in ("sed -i 's/a/b/' swarm/x.py", "grep -n foo swarm/x.py",
                        "tests/run_offline.sh", None):
            self.assertIsNone(self.target(command), command)

    def test_annotate_call_only_records_a_target_for_reads(self):
        read = taxonomy.annotate_call({"kind": "read", "name": "Read", "command": None},
                                      {"file_path": "/x", "offset": 2, "limit": 3})
        self.assertEqual(read["read_target"]["start"], 2)
        edit = taxonomy.annotate_call({"kind": "edit", "name": "Read", "command": None},
                                      {"file_path": "/x"})
        self.assertIsNone(edit["read_target"])


class EditPathsTests(unittest.TestCase):
    """Which files a write touched - the unit `abandoned_file_edits` compares with the diff."""

    def paths(self, name, arguments=None, command=None):
        return taxonomy.edit_paths(name, arguments, command)

    def test_shell_writes_state_their_targets(self):
        for command, expected in (
                ("sed -i 's/a/b/' swarm/x.py", ["swarm/x.py"]),
                ("sed -i '' 's/a/b/' f", ["f"]),          # BSD separate suffix is not a file
                ("sed -i.bak 's/a/b/' f1 f2", ["f1", "f2"]),
                ("echo done > out.log", ["out.log"]),
                ("ls 2>/dev/null >> out.log", ["out.log"]),
                ("cp a.py b.py", ["b.py"]),
                ("mv old new", ["new"]),
                ("tee -a log.txt", ["log.txt"]),
                ("git checkout -- swarm/x.py", ["swarm/x.py"]),
                ("git restore --staged f.py", ["f.py"])):
            self.assertEqual(self.paths("bash", {"command": command}, command),
                             expected, command)

    def test_fd_redirects_quotes_and_comparisons_are_not_targets(self):
        for command in ("ls 2>err.log", 'echo "a > b"', "[[ $x > f ]]", "git apply p.diff",
                        "git checkout main", "python3 fix.py"):
            self.assertIsNone(self.paths("bash", {"command": command}, command), command)

    def test_redirects_do_not_leak_into_operands(self):
        for command, expected in (
                ("sed -i 's/a/b/' f.py 2>/dev/null", ["f.py"]),
                ("cp a.py b.py 2>/dev/null", ["b.py"]),
                ("cp a.py b.py >/dev/null", ["/dev/null", "b.py"]),
                ("tee -a log.txt >/dev/null", ["/dev/null", "log.txt"]),
                ("git checkout -- f.py 2>/dev/null", ["f.py"]),
                ("tee f.py <<'EOF'", ["f.py"])):
            self.assertEqual(self.paths("bash", {"command": command}), expected, command)

    def test_quoted_redirect_text_is_not_a_target(self):
        for command, expected in (
                ("sed -i 's/a/>b/' f.py", ["f.py"]),
                ("sed -i 's/>=/>/g' f.py", ["f.py"]),
                ('echo "x>y" > out.txt', ["out.txt"]),
                ("python3 -c 'print(x>y)' > out.log", ["out.log"])):
            self.assertEqual(self.paths("bash", {"command": command}), expected, command)

    def test_git_restore_option_values_are_not_paths(self):
        for command in ("git restore -s HEAD f.py", "git restore --source HEAD f.py",
                        "git restore -sHEAD f.py", "git restore --source=HEAD f.py"):
            self.assertEqual(self.paths("bash", {"command": command}), ["f.py"], command)

    def test_a_cd_prefix_shifts_relative_targets(self):
        self.assertEqual(
            self.paths("bash", {"command": "cd swarm && sed -i 's/a/b/' x.py"}),
            ["swarm/x.py"])
        self.assertEqual(
            self.paths("bash", {"command": "cd /repo && echo x > out.log"}),
            ["/repo/out.log"])

    def test_script_string_arguments_keep_non_ascii_targets(self):
        args = taxonomy._custom_call_args('await tools.edit({file_path:"中文.py"});')
        self.assertEqual(args, [{"file_path": "中文.py"}])
        self.assertEqual(self.paths("Edit", args[0]), ["中文.py"])

    def test_a_heredoc_body_is_payload_not_redirects(self):
        command = "cat > f.txt <<EOF\nhello > world\nEOF\necho x > g.txt"
        self.assertEqual(self.paths("bash", {"command": command}), ["f.txt", "g.txt"])

    def test_patch_headers_name_every_file_the_patch_touches(self):
        patch = ("*** Begin Patch\n*** Update File: a.py\n*** Add File: b/c.py\n"
                 "*** Delete File: d.py\n*** End Patch")
        self.assertEqual(self.paths("apply_patch", {"input": patch}),
                         ["a.py", "b/c.py", "d.py"])

    def test_structured_edit_arguments_state_the_file(self):
        self.assertEqual(self.paths("Edit", {"file_path": "/x/y.py"}), ["/x/y.py"])
        # A write tool's file *content* is not a target list, even when it holds patch text.
        self.assertEqual(self.paths("write", {"file_path": "/x/y.py",
                                               "content": "*** Update File: z.py"}),
                         ["/x/y.py"])

    def test_unresolvable_writes_state_none_not_a_guess(self):
        # `cp -t dir a b` writes dir/a dir/b; the leaf names are not in the argv.
        self.assertIsNone(self.paths("bash", {"command": "cp -t dest a b"}, "cp -t dest a b"))
        self.assertIsNone(self.paths("bash", {"command": "cp -rt dest a b"}))
        self.assertIsNone(self.paths("edit", {}))

    def test_annotate_call_attaches_edit_paths_only_for_edits(self):
        edit = taxonomy.annotate_call({"kind": "edit", "name": "bash",
                                       "command": "sed -i s/a/b/ f"},
                                      {"command": "sed -i s/a/b/ f"})
        self.assertEqual(edit["edit_paths"], ["f"])
        read = taxonomy.annotate_call({"kind": "read", "name": "Read", "command": None},
                                      {"file_path": "/x"})
        self.assertIsNone(read["edit_paths"])


