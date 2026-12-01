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


class OutputMarkerTests(unittest.TestCase):
    """Diagnostics a tool printed, collected while the output text is still in hand."""

    def test_each_marker_names_the_rule_it_feeds(self):
        hits = records.output_markers("Refused by the search-scope gate: grep would walk /x", 7)
        self.assertEqual(hits, [{"rule": "search_guard_refused",
                                 "marker": "Refused by the search-scope gate", "line": 7}])

    def test_several_markers_in_one_output_are_kept_and_deduplicated(self):
        text = ('{"code": "file_pin_changed", "recovery": "x"}\n'
                "swarm.observation_budget.ObservationBusy: busy\n"
                "ObservationTimeout: tui_turn_end_observation_timeout\n"
                "ObservationTimeout: tui_turn_end_observation_timeout")
        hits = records.output_markers(text, 3, False)
        self.assertEqual(sorted((hit["rule"], hit["marker"]) for hit in hits),
                         [("observation_timeout", "ObservationBusy"),
                          ("observation_timeout", "tui_turn_end_observation_timeout"),
                          ("protocol_gate_bounce", "file_pin_changed")])
        self.assertEqual({hit["line"] for hit in hits}, {3})

    def test_output_parts_are_joined_so_a_split_marker_still_matches(self):
        self.assertEqual(records.output_markers(["first", 'file_pin_changed: "{"code": "file_pin_changed"}"'],
                                                2)[0]["marker"], "file_pin_changed")

    def test_prose_quoting_a_marker_is_not_a_diagnostic(self):
        # Measured false positives from one real session: the code in a source line, in a worktree
        # directory name, and in an issue body all contain the same string as a gate code.
        for text in ("| `file_pin_changed` | x |",
                     "bug-launch-agent-brief-launch_unconfirmed-shell  4ca075b0",
                     '    result["error"] = "file_pin_changed"',
                     "- `protocol_gate_bounce`：启动被门禁打回",
                     "observation_timeout"):
            self.assertEqual(records.output_markers(text, 1, False), [], text)

    def test_a_call_that_reported_success_is_quoting_not_bouncing(self):
        text = '{"code": "file_pin_changed"}'
        self.assertEqual(records.output_markers(text, 1, True), [])
        self.assertEqual(len(records.output_markers(text, 1, False)), 1)

    def test_ordinary_output_has_no_markers(self):
        for text in ("Ran 41 tests\nOK", "", None, [None, 3]):
            self.assertEqual(records.output_markers(text, 1), [], text)

    def test_the_registry_is_the_single_list_of_rule_names(self):
        self.assertEqual({rule for rule, _marker in records.OUTPUT_MARKERS},
                         {"search_guard_refused", "observation_timeout", "protocol_gate_bounce"})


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
