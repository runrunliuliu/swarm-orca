"""ORIENTATION.md is an index of positions, so the only thing that matters is that it is true.

A stale index is worse than none: a wrong line range sends the reader to unrelated code and
removes the reason to search. These assertions therefore re-derive every row from the sources
instead of trusting the file: the symbol must start exactly at the line the row claims.
"""

import ast
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
TARGET = ROOT / "ORIENTATION.md"


class OrientationTests(unittest.TestCase):
    def run_generator(self, *args):
        return subprocess.run([sys.executable, "-B", str(ROOT / "generate_orientation.py"), *args],
                              cwd=ROOT, capture_output=True, text=True, timeout=120)

    def rows(self):
        rows = []
        for line in TARGET.read_text().splitlines():
            if not line.startswith("| `"):
                continue
            cells = [cell.strip() for cell in line.strip("|").split("|")]
            symbol = cells[0].strip("`")
            file, span = cells[1].strip("`").split(":")
            start, end = (int(part) for part in span.split("-"))
            rows.append((symbol, file, start, end))
        return rows

    def test_the_committed_index_matches_the_sources(self):
        completed = self.run_generator("--check")
        self.assertEqual(completed.returncode, 0, completed.stderr)

    def test_every_row_points_at_the_definition_it_names(self):
        # Why re-derive: this is the assertion that makes the index trustworthy. A row is either
        # exactly right or the test fails; there is no "close enough" for a line number.
        cache = {}
        for symbol, file, start, end in self.rows():
            self.assertTrue((ROOT / file).exists(), f"{file} does not exist")
            if file not in cache:
                cache[file] = ast.parse((ROOT / file).read_text())
            found = [
                node for node in ast.walk(cache[file])
                if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef))
                and node.name == symbol
                # The row may start at the first decorator, which is part of what the symbol means.
                and start == min([dec.lineno for dec in node.decorator_list] + [node.lineno])
            ]
            self.assertTrue(found, f"{symbol} does not start at {file}:{start}")
            self.assertGreaterEqual(end, start)

    def test_every_indexed_symbol_is_named_by_a_source_document(self):
        # Why this direction: an invented row is worse than a missing one, because it sends the
        # reader to a line range that exists but has nothing to do with the name.
        from generate_orientation import source_documents
        docs = "\n".join(document.read_text() for document in source_documents())
        for symbol, _, _, _ in self.rows():
            self.assertRegex(docs, r"\b" + symbol + r"\b")

    def test_the_index_keeps_the_symbols_the_docs_point_at(self):
        # The current entry documents still name these: the start-grant verbs, the plan builders
        # operator-prepare routes through, and the publish/gate helpers start-grant relies on.
        text = TARGET.read_text()
        for symbol in ("mint", "strict_plan", "build_plan", "publish_new", "startup_gate"):
            self.assertIn(f"`{symbol}`", text)

    def test_the_archived_stubs_are_no_longer_sources(self):
        # Why: the two stubs keep an archive hint only, and scanning them made the index answer
        # for a protocol whose tools no longer exist.
        from generate_orientation import SOURCES_OF_TRUTH
        declared = " ".join(SOURCES_OF_TRUTH)
        self.assertNotIn("strict-bootstrap-protocol.md", declared)
        self.assertNotIn("coordinator-strict-start.md", declared)

    def test_every_declared_source_exists(self):
        from generate_orientation import missing_sources
        self.assertEqual(missing_sources(), [])

    def test_every_layout_path_exists(self):
        # The layout table is the map's other half: a path that moved sends the reader searching
        # for a directory the file just claimed was there.
        from generate_orientation import missing_paths
        self.assertEqual(missing_paths(), [])

    def test_a_missing_layout_path_is_reported(self):
        from generate_orientation import missing_paths
        with tempfile.TemporaryDirectory() as tmp:
            self.assertIn("docs/entry-paths.md", missing_paths(Path(tmp)))

    def test_the_index_stays_one_screen(self):
        from generate_orientation import MAX_ROWS, build
        _, rows = build()
        self.assertLessEqual(rows, MAX_ROWS)

    def test_check_refuses_each_new_guard_input(self):
        # Why drive main(): each helper is easy to test alone, but the guards only protect
        # `--check` if main() actually returns 2 before rendering. A future edit that dropped a
        # `return 2` would still pass every helper-level assertion above.
        import io
        from contextlib import redirect_stderr
        from unittest import mock
        import generate_orientation as generator
        cases = (
            ("missing_paths", ["docs/entry-paths.md"]),
            ("missing_sources", ["docs/gone.md"]),
            ("invalid_action_routes", ["missing script nope.py"]),
            ("invalid_failure_routes", ["missing anchor docs/gone.md"]),
            ("check_field_guide", ["KG-001: dangling evidence pointer 'docs/gone.md'"]),
        )
        for helper, value in cases:
            with self.subTest(guard=helper), redirect_stderr(io.StringIO()), \
                    mock.patch.object(generator, helper, return_value=value):
                self.assertEqual(generator.main(["--check"]), 2)
        with redirect_stderr(io.StringIO()), mock.patch.object(generator, "MAX_ROWS", 1):
            self.assertEqual(generator.main(["--check"]), 2)

    def test_action_and_failure_routes_are_rendered_and_valid(self):
        from generate_orientation import (
            ACTION_ROUTES, FAILURE_ROUTES, MAX_ACTION_ROUTES, MAX_FAILURE_ROUTES,
            invalid_action_routes, invalid_failure_routes,
        )
        text = TARGET.read_text(encoding="utf-8")
        self.assertIn("## 动作 → 入口命令路由", text)
        self.assertIn("## 高频故障 → 最小排查命令", text)
        self.assertEqual(invalid_action_routes(), [])
        self.assertEqual(invalid_failure_routes(), [])
        self.assertLessEqual(len(ACTION_ROUTES), MAX_ACTION_ROUTES)
        self.assertLessEqual(len(FAILURE_ROUTES), MAX_FAILURE_ROUTES)
        for action, _, script, _ in ACTION_ROUTES:
            self.assertIn(action, text)
            self.assertIn(f"`{script}`", text)
        for symptom, _, anchors in FAILURE_ROUTES:
            self.assertIn(symptom, text)
            for anchor in anchors:
                self.assertIn(f"`{anchor}`", text)

    def test_auto_evolve_routes_are_registered_and_valid(self):
        # The Auto Evolve entry points are the high-frequency read-only surfaces; pinning
        # them here keeps a rename from silently dropping the route the index exists for.
        from generate_orientation import ACTION_ROUTES, FAILURE_ROUTES
        actions = {(script, token) for _, _, script, token in ACTION_ROUTES}
        for expected in (("auto_evolve_tick.py", "--dry-run"),
                         ("auto_evolve_cli.py", "status"),
                         ("auto_evolve_live.py", "summary")):
            self.assertIn(expected, actions)
        symptoms = " ".join(symptom for symptom, _, _ in FAILURE_ROUTES)
        for signature in ("archive_missing", "dependency_unverified",
                          "agent_unavailable", "reconcile_blocked",
                          "runtime_identity_mismatch"):
            self.assertIn(signature, symptoms)
        anchors = {anchor for _, _, paths in FAILURE_ROUTES for anchor in paths}
        for expected in ("auto_evolve_completion.py", "auto_evolve_scheduler.py",
                         "auto_evolve_goal_judge.py", "auto_evolve_tick.py"):
            self.assertIn(expected, anchors)

    def test_action_route_checks_detect_missing_script_and_missing_subcommand(self):
        from unittest import mock
        import generate_orientation as generator
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            script = tmp_root / "tool.py"
            script.write_text("import argparse\np = argparse.ArgumentParser()\np.add_argument('--ok')\n",
                              encoding="utf-8")
            routes = (
                ("good", "`tool.py --ok`", "tool.py", "--ok"),
                ("bad flag", "`tool.py --gone`", "tool.py", "--gone"),
                ("missing", "`nope.py --x`", "nope.py", "--x"),
            )
            with mock.patch.object(generator, "ACTION_ROUTES", routes):
                issues = generator.invalid_action_routes(tmp_root)
        self.assertEqual(len(issues), 2)
        self.assertTrue(any("--gone" in issue for issue in issues))
        self.assertTrue(any("nope.py" in issue for issue in issues))

    def test_failure_route_checks_detect_missing_anchor_and_archived_stub(self):
        from unittest import mock
        import generate_orientation as generator
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            (tmp_root / "live.md").write_text("# Live doc\n", encoding="utf-8")
            (tmp_root / "archived.md").write_text("# （已归档）旧协议\n\n已归档。\n", encoding="utf-8")
            routes = (
                ("ok", "`cmd`", ("live.md",)),
                ("missing", "`cmd`", ("gone.md",)),
                ("stub", "`cmd`", ("archived.md",)),
            )
            with mock.patch.object(generator, "FAILURE_ROUTES", routes):
                issues = generator.invalid_failure_routes(tmp_root)
        self.assertEqual(len(issues), 2)
        self.assertTrue(any("missing anchor gone.md" in issue for issue in issues))
        self.assertTrue(any("archived stub anchor archived.md" in issue for issue in issues))

    def test_field_guide_health_check_validates_lifecycle_and_pointers(self):
        from generate_orientation import check_field_guide
        self.assertEqual(check_field_guide(), [])
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            (tmp_root / "field-guide").mkdir()
            (tmp_root / "live.py").write_text("# ok\n", encoding="utf-8")
            (tmp_root / "old-stub.md").write_text("# （已归档）旧协议\n\n已归档到部署方的私有归档。\n",
                                                  encoding="utf-8")
            guide = tmp_root / "field-guide" / "index.md"
            guide.write_text(
                "# Field guide\n\n"
                "### [KG-001] 正常条目\n"
                "- **前提 / 基线**：基线 A\n"
                "- **事实 / 动作**：动作 A\n"
                "- **证据指针**：`live.py`\n"
                "- **沉降 / 淘汰条件**：下沉后删去\n\n"
                "### [KG-002] 悬空与归档指针且缺淘汰条件\n"
                "- **前提 / 基线**：基线 B\n"
                "- **事实 / 动作**：动作 B\n"
                "- **证据指针**：`missing.py`、`old-stub.md`\n",
                encoding="utf-8",
            )
            issues = check_field_guide(tmp_root)
        self.assertTrue(any("KG-002" in issue and "沉降 / 淘汰条件" in issue for issue in issues), issues)
        self.assertTrue(any("dangling evidence pointer 'missing.py'" in issue for issue in issues), issues)
        self.assertTrue(any("old-stub.md" in issue and "archived stub" in issue for issue in issues), issues)
        self.assertFalse(any("KG-001" in issue for issue in issues), issues)

    def test_prose_words_in_backticks_are_not_indexed(self):
        # Why: `--check` and `run-create` are how the docs name CLI flags and verbs; indexing
        # their words is what turned a lookup table into 280 rows of noise.
        from generate_orientation import named_in_docs
        index = {"check": [("a.py", 1, 2)], "mint": [("a.py", 3, 4)],
                 "strict_plan": [("a.py", 5, 6)]}
        self.assertEqual(named_in_docs(index, ["run `--check`, then `mint`; `strict_plan`"]),
                         ["mint", "strict_plan"])

    def test_a_fenced_example_does_not_name_a_symbol(self):
        # Pasted code is not the protocol pointing at a definition, and its backticks otherwise
        # pair with the prose around it.
        from generate_orientation import named_in_docs
        index = {"strict_plan": [("a.py", 1, 2)]}
        self.assertEqual(named_in_docs(index, ["prose\n```python\nstrict_plan(...)\n```\n"]), [])

    def test_the_index_carries_no_absolute_path(self):
        text = TARGET.read_text()
        self.assertNotIn("/mnt/", text)
        self.assertNotIn("/home/", text)

    def test_a_stale_index_is_refused_not_warned(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "ORIENTATION.md"
            path.write_text(TARGET.read_text().replace("1-", "999-", 1))
            completed = self.run_generator("--check", "--path", str(path))
            self.assertEqual(completed.returncode, 2)
            self.assertIn("stale", completed.stderr)

    def test_the_lookup_rule_survives_in_every_place_the_reader_meets_it(self):
        """A generated index nobody is told to consult earns nothing; measure it, then pin it."""
        # The strict protocol used to be a third place; it is archived now, and the rule lives where
        # the reader actually meets it: the repository guide and the entry module that repeats it.
        for path, phrase in ((ROOT.parent / "AGENTS.md", "look a name up there first"),
                             (ROOT / "coordinator_strict.py", "look a name up here before searching")):
            with self.subTest(path=path.name):
                # Whitespace is flattened: these are wrapped paragraphs, not single lines.
                flat = " ".join(path.read_text(encoding="utf-8").split()).lower()
                self.assertIn(phrase, flat)

    def test_the_index_does_not_copy_code_bodies(self):
        # Why: a body copy is a second source of truth. The file may name symbols and ranges only.
        text = TARGET.read_text()
        self.assertNotIn("    def ", text)
        self.assertNotIn("    return ", text)


if __name__ == "__main__":
    unittest.main()
