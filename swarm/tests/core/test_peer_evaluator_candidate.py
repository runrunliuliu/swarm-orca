"""Candidate intake and baseline-coordinate edit-surface verification (D5 / issue #140).

These assertions cover the failure modes the design names explicitly: path traversal, symlinks,
non-regular files and mutable-path races on intake, and insertions/deletions at both boundaries of
an allowed baseline region. Line ranges are always judged in *baseline* coordinates, so a candidate
cannot shift an edit into the allowed window.
"""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import types
import unittest
from unittest.mock import patch

from peer_swarm import candidate
from peer_swarm.errors import Refusal


def surface(ranges=None, new_files=None, deletable=None):
    return {"allowedLineRanges": ranges or {},
            "allowedNewFiles": new_files or [],
            "deletableFiles": deletable or []}


class IntakeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        (self.root / "src").mkdir()

    def write(self, relative, raw):
        target = self.root / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(raw)
        return target

    def test_relative_path_rules(self):
        for value in ("/etc/passwd", "../outside", "src/../../x", "src//kernel.py",
                      "./src/kernel.py", "src\\kernel.py", "", "src/."):
            with self.assertRaises(Refusal) as caught:
                candidate.normalize_path(value)
            self.assertEqual(caught.exception.code, "evaluator_candidate_path_unsafe", value)

    def test_dotfile_and_underscore_components_are_accepted(self):
        # Normal scaffolds contain `.gitignore`, `__init__.py` and `_private.py`; only `.`/`..`
        # and separators are unsafe.
        for value in (".gitignore", "src/__init__.py", "src/_private.py", "src/-flag.txt"):
            with self.subTest(value=value):
                self.assertEqual(candidate.normalize_path(value), value)

    def test_capture_reads_exact_bytes(self):
        self.write("src/kernel.py", b"work = 1\n")
        capture = candidate.capture_file(self.root, "src/kernel.py")
        self.assertEqual(capture["raw"], b"work = 1\n")
        self.assertEqual(capture["size"], 9)

    def test_symlinked_file_is_refused(self):
        target = self.write("secret.txt", b"hidden\n")
        (self.root / "src" / "link.py").symlink_to(target)
        with self.assertRaises(Refusal) as caught:
            candidate.capture_file(self.root, "src/link.py")
        self.assertEqual(caught.exception.code, "evaluator_candidate_path_unsafe")

    def test_symlinked_directory_is_refused(self):
        real = self.root / "real"
        real.mkdir()
        (real / "kernel.py").write_text("work = 1\n")
        (self.root / "src" / "inner").symlink_to(real)
        with self.assertRaises(Refusal) as caught:
            candidate.capture_file(self.root, "src/inner/kernel.py")
        self.assertEqual(caught.exception.code, "evaluator_candidate_path_unsafe")

    def test_non_regular_file_is_refused(self):
        # A FIFO with no writer blocks in open() if the flag order regresses, so this regression is
        # checked in a bounded child process: a hang fails the test instead of stalling the suite.
        fifo = self.root / "src" / "pipe"
        os.mkfifo(fifo)
        script = (
            "import sys\n"
            "from peer_swarm import candidate\n"
            "from peer_swarm.errors import Refusal\n"
            "try:\n"
            "    candidate.capture_file(sys.argv[1], 'src/pipe')\n"
            "except Refusal as refusal:\n"
            "    print(refusal.code)\n"
            "    sys.exit(0)\n"
            "sys.exit(3)\n")
        swarm_root = Path(__file__).resolve().parents[2]
        environment = dict(os.environ, PYTHONPATH=str(swarm_root))
        completed = subprocess.run([sys.executable, "-B", "-c", script, str(self.root)],
                                   cwd=str(swarm_root), env=environment,
                                   capture_output=True, text=True, timeout=60)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(completed.stdout.strip(), "evaluator_candidate_path_unsafe")

    def test_oversized_and_duplicate_submissions_are_refused(self):
        self.write("src/kernel.py", b"work = 1\n")
        self.write("src/big.py", b"x" * (candidate.MAX_FILE_BYTES + 1))
        with self.assertRaises(Refusal) as caught:
            candidate.capture_file(self.root, "src/big.py")
        self.assertEqual(caught.exception.code, "evaluator_candidate_too_large")
        with self.assertRaises(Refusal) as caught:
            candidate.capture_files(self.root, ["src/kernel.py", "src/kernel.py"])
        self.assertEqual(caught.exception.code, "evaluator_candidate_invalid")

    def test_mutable_path_race_is_detected(self):
        target = self.write("src/kernel.py", b"work = 1\n")
        real = target.stat()
        before = types.SimpleNamespace(**{key: getattr(real, key) for key in
                                          ("st_dev", "st_ino", "st_size", "st_mode",
                                           "st_mtime_ns", "st_ctime_ns")})
        after = types.SimpleNamespace(**{**vars(before), "st_mtime_ns": real.st_mtime_ns + 1,
                                         "st_size": real.st_size + 4})
        with patch("peer_swarm.candidate.os.fstat", side_effect=[before, after]):
            with self.assertRaises(Refusal) as caught:
                candidate.capture_file(self.root, "src/kernel.py")
        self.assertEqual(caught.exception.code, "evaluator_candidate_raced")

    def test_baseline_tree_refuses_links_and_empty_roots(self):
        empty = self.root / "empty"
        empty.mkdir()
        with self.assertRaises(Refusal) as caught:
            candidate.tree_files(str(empty))
        self.assertEqual(caught.exception.code, "evaluator_baseline_invalid")
        outside = self.write("secret.txt", b"hidden\n")
        (self.root / "src" / "link.py").symlink_to(outside)
        with self.assertRaises(Refusal) as caught:
            candidate.tree_files(str(self.root))
        self.assertEqual(caught.exception.code, "evaluator_baseline_unsafe")
        self.assertEqual(caught.exception.details["path"], "src/link.py")


BASE = "".join(f"line{number}\n" for number in range(1, 8)).encode()


class EditSurfaceTests(unittest.TestCase):
    """Allowed region is baseline lines 3-5; every case is expressed against those coordinates."""

    allowed = [[3, 5]]

    def verify(self, candidate_text, *, path="src/kernel.py", allowed=None, new_files=None):
        return candidate.verify_edit_surface(
            {path: BASE}, {path: candidate_text.encode()},
            surface({path: allowed or self.allowed}, new_files))

    def test_replace_and_delete_inside_the_region(self):
        replaced = "line1\nline2\nchanged\nline4\nline5\nline6\nline7\n"
        self.assertEqual(self.verify(replaced)["changedFiles"], 1)
        deleted = "line1\nline2\nline3\nline5\nline6\nline7\n"
        self.assertEqual(self.verify(deleted)["edits"][0]["tag"], "delete")

    def test_insertions_at_both_region_boundaries_are_allowed(self):
        before_first = "line1\nline2\nnew\nline3\nline4\nline5\nline6\nline7\n"
        self.verify(before_first)
        after_last = "line1\nline2\nline3\nline4\nline5\nnew\nline6\nline7\n"
        self.verify(after_last)

    def test_insertions_outside_the_region_are_refused(self):
        too_early = "line1\nnew\nline2\nline3\nline4\nline5\nline6\nline7\n"
        with self.assertRaises(Refusal) as caught:
            self.verify(too_early)
        self.assertEqual(caught.exception.code, "evaluator_edit_outside_surface")
        too_late = "line1\nline2\nline3\nline4\nline5\nline6\nnew\nline7\n"
        with self.assertRaises(Refusal) as caught:
            self.verify(too_late)
        self.assertEqual(caught.exception.code, "evaluator_edit_outside_surface")

    def test_shifted_edit_does_not_move_into_the_region(self):
        # Three lines inserted at the top used to look like "line 3" if candidate offsets were
        # trusted; in baseline coordinates the insertion is at line 1 and must be refused.
        shifted = "pad\npad\npad\nline1\nline2\nline3\nline4\nline5\nline6\nline7\n"
        with self.assertRaises(Refusal) as caught:
            self.verify(shifted)
        self.assertEqual(caught.exception.details["baselineLines"], [1, 0])

    def test_deletion_outside_the_region_is_refused(self):
        with self.assertRaises(Refusal) as caught:
            self.verify("line1\nline2\nline3\nline4\nline5\nline7\n", allowed=self.allowed)
        self.assertEqual(caught.exception.details["baselineLines"], [6, 6])

    def test_file_without_a_range_and_protected_removal_are_refused(self):
        with self.assertRaises(Refusal) as caught:
            candidate.verify_edit_surface(
                {"src/kernel.py": BASE, "src/util.py": b"x = 1\n"},
                {"src/kernel.py": BASE, "src/util.py": b"x = 2\n"},
                surface({"src/kernel.py": self.allowed}))
        self.assertEqual(caught.exception.details["path"], "src/util.py")
        with self.assertRaises(Refusal) as caught:
            candidate.verify_edit_surface({"src/kernel.py": BASE}, {}, surface())
        self.assertEqual(caught.exception.details["reason"], "file_removed")

    def test_new_files_follow_the_declared_glob(self):
        surface_map = surface({"src/kernel.py": self.allowed}, ["src/extra*.py"])
        accepted = candidate.verify_edit_surface(
            {"src/kernel.py": BASE},
            {"src/kernel.py": BASE, "src/extra_helpers.py": b"value = 1\n"}, surface_map)
        self.assertEqual(accepted["newFiles"], ["src/extra_helpers.py"])
        with self.assertRaises(Refusal) as caught:
            candidate.verify_edit_surface(
                {"src/kernel.py": BASE},
                {"src/kernel.py": BASE, "src/other.py": b"value = 1\n"}, surface_map)
        self.assertEqual(caught.exception.details["reason"], "new_file_refused")

    def test_single_star_does_not_cross_a_directory(self):
        surface_map = surface({"src/kernel.py": self.allowed}, ["src/*.py"])
        accepted = candidate.verify_edit_surface(
            {"src/kernel.py": BASE},
            {"src/kernel.py": BASE, "src/extra.py": b"value = 1\n"}, surface_map)
        self.assertEqual(accepted["newFiles"], ["src/extra.py"])
        with self.assertRaises(Refusal) as caught:
            candidate.verify_edit_surface(
                {"src/kernel.py": BASE},
                {"src/kernel.py": BASE, "src/sub/extra.py": b"value = 1\n"}, surface_map)
        self.assertEqual(caught.exception.details["reason"], "new_file_refused")

    def test_non_utf8_candidate_is_refused(self):
        with self.assertRaises(Refusal) as caught:
            candidate.verify_edit_surface(
                {"src/kernel.py": BASE}, {"src/kernel.py": b"work = 1\n\xff\n"},
                surface({"src/kernel.py": self.allowed}))
        self.assertEqual(caught.exception.code, "evaluator_edit_unsupported_file")


if __name__ == "__main__":
    unittest.main()
