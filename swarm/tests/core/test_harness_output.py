"""Replay the bounded presentation, raw evidence and caller capabilities."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import harness_output as harness
from replay_harness_output import FAILURE, LARGE, SHORT, replay


class HarnessOutputTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)

    def cli(self, *args):
        return subprocess.run(
            [sys.executable, "-B", str(harness.ROOT / "harness_output.py"), *args],
            cwd=harness.ROOT, capture_output=True, timeout=30,
        )

    def test_report_and_ranges_reconstruct_every_byte_without_masking_exit(self):
        for name, data, status in (
            ("short", SHORT, 0), ("large", LARGE, 0), ("failure", FAILURE, 1),
        ):
            with self.subTest(name=name):
                path = self.directory / name
                code, wire = replay(path, data, status, 1024)
                header, excerpt = wire.split(b"\n", 1)
                receipt = json.loads(header)
                self.assertEqual(code, status)
                self.assertEqual(receipt["exitCode"], status)
                self.assertEqual(receipt["truncated"], len(data) > 1024)
                self.assertLessEqual(len(wire), 1024)
                ranges = receipt["ranges"]
                self.assertEqual(excerpt, harness.SEPARATOR.join(data[a:b] for a, b in ranges))
                self.assertEqual(receipt["excerptBytes"], sum(b - a for a, b in ranges))
                self.assertEqual(receipt["rawBytes"], len(data))
                self.assertEqual(receipt["evidenceBytes"], len(data))
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
                if status:
                    self.assertIn(b"fixture.error", excerpt)
                    self.assertIn(b"AssertionError: end marker", excerpt)
                if receipt["truncated"]:
                    first_end, second_start = ranges[0][1], ranges[1][0]
                    gap = harness._read_range(path, receipt["sha256"], first_end,
                                              second_start - first_end)
                    restored = excerpt[:first_end] + gap + excerpt[first_end + len(harness.SEPARATOR):]
                    self.assertEqual(restored, path.read_bytes())
                    self.assertEqual(restored, data)

    def test_read_revalidates_content_and_access_without_emitting_stale_bytes(self):
        path = self.directory / "evidence"
        path.write_bytes(SHORT)
        pin = hashlib.sha256(SHORT).hexdigest()
        args = ("read", "--log", str(path), "--sha256", pin,
                "--offset", "1", "--limit", "4")
        self.assertEqual(self.cli(*args).stdout, SHORT[1:5])
        path.write_bytes(b"X" + SHORT[1:])  # even a change outside the page invalidates the pin
        for transition in ("changed", "expired", "symlink"):
            with self.subTest(transition=transition):
                if transition == "expired":
                    path.unlink()
                if transition == "symlink":
                    other = self.directory / "other"
                    other.write_bytes(SHORT)
                    path.symlink_to(other)
                result = self.cli(*args)
                self.assertEqual((result.returncode, result.stdout), (1, b""))
        self.assertEqual(self.cli(*args, "--limit", "0").returncode, 2)

    def test_timeout_preserves_partial_output_and_failure(self):
        path = self.directory / "timeout"
        status, wire = replay(path, SHORT, 0, 1024, timeout=1)
        receipt = json.loads(wire.split(b"\n", 1)[0])
        self.assertEqual((status, receipt["exitCode"], receipt["timedOut"]), (124, 124, True))
        self.assertEqual(path.read_bytes(), SHORT)

    def test_original_runner_with_both_capabilities_and_budget_disabled(self):
        selection = ("--modules", "core.test_capacity_io", "--jobs", "1")
        for capability, budget in (("legacy", "4096"), ("ranges", "0"), ("ranges", "1024")):
            with self.subTest(capability=capability, budget=budget):
                path = self.directory / f"log-{budget}"
                options = ["--log", str(path)] if capability == "ranges" else []
                result = self.cli("run", *selection, "--capability", capability,
                                  "--budget-bytes", budget, *options)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn(b"core.test_capacity_io\tok", result.stdout)
                self.assertIn(b"TARGETED OK", result.stdout)
                if capability == "legacy":
                    self.assertFalse(path.exists())
                elif budget == "0":
                    self.assertEqual(result.stdout, path.read_bytes())
                else:
                    receipt = json.loads(result.stdout.split(b"\n", 1)[0])
                    self.assertEqual(receipt["scope"], "targeted")
                    original = path.read_bytes()
                    retry = self.cli("run", *selection, *options)
                    self.assertNotEqual(retry.returncode, 0)
                    self.assertEqual(path.read_bytes(), original)

    def test_empty_blast_selection_remains_a_nonzero_exit(self):
        path = self.directory / "empty"
        result = self.cli("run", "--range", "HEAD..HEAD", "--log", str(path))
        self.assertEqual(result.returncode, 2, result.stderr)
        receipt = json.loads(result.stdout.split(b"\n", 1)[0])
        self.assertEqual(receipt["exitCode"], 2)
        self.assertIn(b"selection: 0/0 modules", result.stdout)
