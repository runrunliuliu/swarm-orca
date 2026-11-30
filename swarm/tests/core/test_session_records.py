"""Shared primitives: timestamps, verdicts and digests are where a silent mistake hides."""

import hashlib
import tempfile
import unittest
from pathlib import Path

import session_records as records


class TimestampTests(unittest.TestCase):
    def test_millisecond_epochs_are_understood(self):
        self.assertTrue(records._iso(1_700_000_000_000).startswith("2023-11-14"))

    def test_junk_timestamps_become_none_not_an_exception(self):
        for value in (True, -5, "2026-13-99T00:00:00Z", float("nan")):
            self.assertIsNone(records._iso(value), value)

    def test_offset_and_z_forms_agree(self):
        self.assertEqual(records._iso("2026-11-30T06:00:00Z"),
                         records._iso("2026-11-30T06:00:00+00:00"))


class ExitCodeTests(unittest.TestCase):
    def test_every_shape_tooling_prints_is_read(self):
        for text in ("Exit code 1", "exit code: 2", "Process exited with code 0", "EXIT=3",
                     '"exit_code": 4'):
            self.assertIsNotNone(records._exit_code(text), text)

    def test_output_without_a_verdict_is_none_not_zero(self):
        self.assertIsNone(records._exit_code("Ran 41 tests in 0.3s\nOK"))


class ReadTests(unittest.TestCase):
    def test_prefix_hash_is_the_hash_of_the_first_n_lines(self):
        with tempfile.TemporaryDirectory() as scratch:
            path = Path(scratch) / "t.jsonl"
            path.write_bytes(b'{"a":1}\n{"b":2}\n{"c":3}\n')
            digest = hashlib.sha256()
            for line in path.read_bytes().split(b"\n")[:2]:
                digest.update(line)
                digest.update(b"\n")
            self.assertEqual(records.prefix_sha256(str(path), 2), digest.hexdigest())

    def test_a_symlink_is_refused(self):
        with tempfile.TemporaryDirectory() as scratch:
            real = Path(scratch) / "real.jsonl"
            real.write_bytes(b"{}\n")
            link = Path(scratch) / "link.jsonl"
            link.symlink_to(real)
            with self.assertRaises(OSError):
                records._read_lines(str(link))


if __name__ == "__main__":
    unittest.main()
