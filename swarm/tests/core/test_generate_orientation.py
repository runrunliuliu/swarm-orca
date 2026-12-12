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
        )
        for helper, value in cases:
            with self.subTest(guard=helper), redirect_stderr(io.StringIO()), \
                    mock.patch.object(generator, helper, return_value=value):
                self.assertEqual(generator.main(["--check"]), 2)
        with redirect_stderr(io.StringIO()), mock.patch.object(generator, "MAX_ROWS", 1):
            self.assertEqual(generator.main(["--check"]), 2)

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
