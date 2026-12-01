"""The retrospective outbox: an append-only report index and a non-judging metric comparison.

The gap this pins (issue #118): `report.json` was validated and written, and then nothing could say
which retrospectives existed for an issue or what a repeated `verification_metric` later measured.
Two failure modes matter more than the happy path, so they get the most tests here:

* a report that is registered but no longer reads back must **not** look like "no report" — the three
  row states (`ok` / `unreadable` / `mismatch`) and the four query states are kept apart;
* a corrupt index line must be named by line number and must stop a key from claiming `archived`,
  because an unparsable line could be that key's own record.

Everything here is synthetic (`acme/repo#123`, `/workspace/example`): the index is a public
repository artifact, so no real archive path, host name or report content may appear in it.
"""

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import delivery_archive
import retrospective_index as index
from coordinator_io import digest

WORKTREE = "00000000-0000-4000-8000-000000000000::/workspace/example"
OTHER_WORKTREE = "00000000-0000-4000-8000-000000000001::/workspace/second"

SKILL = Path(__file__).resolve().parents[2] / "skills" / "issue-retrospective" / "SKILL.md"
DESIGN = Path(__file__).resolve().parents[2] / "docs" / "design" / "issue-retrospective.md"

METRIC = "bare `sync` calls in delivery sessions: 0"


def finding(identifier="F-01", *, severity="low", metric=METRIC,
            waste=None):
    return {"id": identifier, "title": "a cause", "dimension": "system_defect",
            "category": "code_defect", "severity": severity,
            "root_cause": "because", "evidence_pointers": [],
            "measured_waste": waste if waste is not None else {"turns": 1, "wall_seconds": 0.0},
            "proposal": {"target_path": "swarm/AGENTS.md", "change_summary": "change it",
                         "verification_metric": metric}}


class IndexCase(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.root = Path(scratch.name).resolve() / "archive-root"
        self.root.mkdir(mode=0o700)

    def write_report(self, label, *, issue="acme/repo#123", generated_at="2026-12-01T05:00:00Z",
                     verdict="partial", findings=None):
        directory = self.root / label
        directory.mkdir(mode=0o700)
        facts = {"schema_version": 1, "issue": issue, "worktree": "/workspace/example",
                 "completeness": {"verdict": verdict, "gaps": ["one store missing"]}}
        facts_raw = (json.dumps(facts, sort_keys=True) + "\n").encode()
        (directory / index.FACTS).write_bytes(facts_raw)
        report = {"schema_version": 1, "issue": issue, "generated_at": generated_at,
                  "facts": {"path": index.FACTS, "sha256": digest(facts_raw)},
                  "completeness": {"verdict": verdict, "gaps": ["one store missing"]},
                  "summary_metrics": {"sessions_count": 1, "total_turns": 2},
                  "token_usage_groups": [],
                  "findings": findings if findings is not None else [finding()],
                  "not_applied": True}
        (directory / index.REPORT).write_bytes(
            (json.dumps(report, sort_keys=True) + "\n").encode())
        return directory, report

    def register(self, label="issue-123-first", **options):
        directory, _ = self.write_report(label, **options)
        return index.record(str(self.root), issue=123, worktree=WORKTREE,
                            directory=str(directory))

    def lines(self):
        return (self.root / index.INDEX).read_bytes().splitlines()


class RecordAndLookupTests(IndexCase):
    def test_record_appends_one_line_carrying_what_the_index_must_answer(self):
        result = self.register()
        self.assertEqual(result["state"], index.ARCHIVED)
        self.assertTrue(result["ok"])
        directory = self.root / "issue-123-first"
        report_raw = (directory / index.REPORT).read_bytes()
        facts_raw = (directory / index.FACTS).read_bytes()

        self.assertEqual(len(self.lines()), 1)
        entry = json.loads(self.lines()[0])
        self.assertEqual(entry["kind"], "retrospective")
        self.assertEqual(entry["schema_version"], 1)
        self.assertEqual(entry["issue"], 123)
        self.assertEqual(entry["worktree"], WORKTREE)
        self.assertEqual(entry["path"], str(directory))
        self.assertEqual(entry["attempt"], "issue-123-first")
        self.assertEqual(entry["generated_at"], "2026-12-01T05:00:00Z")
        self.assertTrue(entry["recorded_at"])
        self.assertEqual(entry["report"], {"name": "report.json",
                                           "sha256": digest(report_raw), "bytes": len(report_raw)})
        self.assertEqual(entry["facts"]["sha256"], digest(facts_raw))
        self.assertEqual(entry["completeness"], "partial")
        self.assertEqual(entry["findings"], {"count": 1, "by_severity": {"low": 1}})

        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["state"], index.ARCHIVED)
        self.assertEqual(listed["answer"], f"archived: 1 report(s) for issue 123")
        self.assertEqual([row["line"] for row in listed["reports"]], [1])
        self.assertEqual(listed["reports"][0]["state"], index.OK)
        self.assertNotIn("_document", listed["reports"][0])

    def test_lookup_by_issue_and_by_worktree_selector_agree(self):
        self.register()
        for selector in (WORKTREE, "/workspace/example"):
            with self.subTest(selector=selector):
                listed = index.reports(str(self.root), worktree=selector)
                self.assertEqual(listed["state"], index.ARCHIVED)
                self.assertEqual(len(listed["reports"]), 1)
        self.assertEqual(index.reports(str(self.root), issue=999)["state"], index.UNKNOWN)
        with self.assertRaisesRegex(ValueError, "retrospective_lookup_key_required"):
            index.reports(str(self.root))

    def test_a_second_attempt_is_appended_and_never_overwrites_the_first(self):
        first = self.register()
        first_line = self.lines()[0]
        second = self.register("issue-123-second", generated_at="2026-12-01T10:00:00Z",
                               findings=[finding(severity="medium",
                                                 waste={"turns": 3, "wall_seconds": 112.2})])
        self.assertEqual(len(self.lines()), 2)
        # The earlier line is byte-identical: a retry cannot erase the attempt it replaced.
        self.assertEqual(self.lines()[0], first_line)
        self.assertNotEqual(first["report"]["sha256"], second["report"]["sha256"])
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["state"], index.ARCHIVED)
        self.assertEqual([row["attempt"] for row in listed["reports"]],
                         ["issue-123-first", "issue-123-second"])

    def test_the_delivery_index_is_unaffected_by_report_rows(self):
        # The two indexes share a root and a vocabulary; `lookup` must not read report rows as
        # `kind: "archive"` entries, which is why the file is separate.
        self.register()
        self.assertEqual(delivery_archive.lookup(str(self.root), issue=123)["state"],
                         delivery_archive.UNKNOWN)
        self.assertFalse((self.root / delivery_archive.INDEX).exists())


class BrokenReportTests(IndexCase):
    def test_a_report_that_no_longer_matches_is_mismatch_not_absent(self):
        self.register()
        directory = self.root / "issue-123-first"
        (directory / index.REPORT).write_bytes(b'{"schema_version":1}\n')
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["state"], index.UNVERIFIED)
        self.assertEqual(listed["reports"], [])
        # The row is still listed with its own verdict, so "gone" never reads as "never existed".
        self.assertEqual(len(listed["unverified"]), 1)
        self.assertEqual(listed["unverified"][0]["state"], index.MISMATCH)
        self.assertEqual(listed["unverified"][0]["reasons"], ["report_sha256_mismatch"])
        self.assertEqual(listed["none"], [])
        self.assertIn("unverified (report_sha256_mismatch)", listed["answer"])
        # A tampered report contributes no metric: listing it would launder what it now says.
        compared = index.metrics(str(self.root), issue=123)
        self.assertEqual(compared["metrics"], [])
        self.assertEqual(compared["state"], index.UNVERIFIED)

    def test_a_report_file_that_cannot_be_read_is_unreadable_not_absent(self):
        self.register()
        (self.root / "issue-123-first" / index.REPORT).unlink()
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["state"], index.UNVERIFIED)
        self.assertEqual(listed["unverified"][0]["state"], index.UNREADABLE)
        self.assertEqual(listed["unverified"][0]["reasons"], ["report_missing"])
        self.assertIn("report_missing", listed["answer"])

    def test_a_missing_facts_file_is_unreadable_and_not_a_metric_source(self):
        self.register()
        (self.root / "issue-123-first" / index.FACTS).unlink()
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["unverified"][0]["reasons"], ["facts_missing"])
        self.assertEqual(index.metrics(str(self.root), issue=123)["metrics"], [])


class CorruptIndexTests(IndexCase):
    def test_a_corrupt_line_is_kept_counted_and_named(self):
        self.register("issue-123-first")
        self.register("issue-123-second")
        with (self.root / index.INDEX).open("ab") as stream:
            stream.write(b"not json at all\n")
        # An unparsable line cannot be attributed to a key, so even a healthy row cannot be called
        # `archived` while one exists.
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["state"], index.UNVERIFIED)
        self.assertEqual(listed["skipped"], [{"line": 3, "reason": "unparsable"}])
        self.assertFalse(listed["tail_incomplete"])
        self.assertEqual(len(listed["reports"]), 2)
        self.assertIn("skipped index line(s) 3 (unparsable)", listed["answer"])

    def test_a_mid_file_bad_line_does_not_hide_the_rows_after_it(self):
        self.register("issue-123-first")
        self.register("issue-123-second")
        raw = (self.root / index.INDEX).read_bytes().splitlines(keepends=True)
        (self.root / index.INDEX).write_bytes(raw[0] + b"{}\n" + raw[1])
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["skipped"], [{"line": 2, "reason": "not_a_retrospective_row"}])
        self.assertEqual([row["attempt"] for row in listed["reports"]],
                         ["issue-123-first", "issue-123-second"])

    def test_a_torn_tail_is_reported_as_incomplete(self):
        self.register()
        with (self.root / index.INDEX).open("ab") as stream:
            stream.write(b'{"kind":"retrosp')
        listed = index.reports(str(self.root), issue=123)
        self.assertTrue(listed["tail_incomplete"])
        self.assertEqual(listed["state"], index.UNVERIFIED)
        self.assertEqual(listed["skipped"], [{"line": 2, "reason": "unparsable"}])
        self.assertEqual(len(listed["reports"]), 1)

    def test_an_empty_index_is_unknown_not_a_torn_tail(self):
        (self.root / index.INDEX).write_bytes(b"")
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["state"], index.UNKNOWN)
        self.assertFalse(listed["tail_incomplete"])
        self.assertEqual(listed["skipped"], [])


class DeclaredAbsenceTests(IndexCase):
    def test_no_report_is_an_explicit_state_never_an_empty_list(self):
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["state"], index.UNKNOWN)
        self.assertFalse(listed["ok"])
        self.assertEqual(listed["answer"],
                         "unknown (no retrospective report registered for issue 123)")

        declared = index.declare_none(str(self.root), issue=123, worktree=WORKTREE,
                                      reason="the task ended before analysis started")
        self.assertEqual(declared["state"], index.NONE)
        self.assertEqual(declared["answer"], "none (the task ended before analysis started)")
        listed = index.reports(str(self.root), issue=123)
        self.assertEqual(listed["state"], index.NONE)
        self.assertEqual(listed["answer"], "none (the task ended before analysis started)")
        self.assertEqual(listed["none"][0]["reason"], "the task ended before analysis started")
        self.assertEqual(listed["reports"], [])

    def test_a_declaration_cannot_break_the_answer_format(self):
        for reason in ("", "a" * 201, "contains (parens)", "two\nlines"):
            with self.subTest(reason=reason):
                with self.assertRaisesRegex(ValueError, "retrospective_none_reason_invalid"):
                    index.declare_none(str(self.root), issue=123, worktree=WORKTREE, reason=reason)
        self.assertFalse((self.root / index.INDEX).exists())


class MetricReviewTests(IndexCase):
    def test_the_same_metric_is_compared_across_two_reports(self):
        self.register("issue-123-first", generated_at="2026-12-01T05:00:00Z",
                      findings=[finding(waste={"turns": 1, "wall_seconds": 0.0})])
        self.register("issue-123-second", generated_at="2026-12-01T10:00:00Z",
                      findings=[finding(severity="medium",
                                        waste={"turns": 3, "wall_seconds": 112.2})])
        compared = index.metrics(str(self.root), issue=123)
        self.assertEqual(compared["state"], index.ARCHIVED)
        self.assertEqual(len(compared["metrics"]), 1)
        observations = compared["metrics"][0]["observations"]
        self.assertEqual([item["attempt"] for item in observations],
                         ["issue-123-first", "issue-123-second"])
        self.assertEqual([item["measured_waste"] for item in observations],
                         [{"turns": 1, "wall_seconds": 0.0},
                          {"turns": 3, "wall_seconds": 112.2}])
        # The declared numbers are quoted verbatim, not parsed into a threshold.
        self.assertEqual(observations[0]["declared_numbers"], ["0"])
        self.assertEqual(len(compared["changes"]), 1)
        change = compared["changes"][0]
        self.assertEqual(change["fields"], ["measured_waste.turns", "measured_waste.wall_seconds"])
        self.assertEqual(change["from"]["measured_waste"]["turns"], 1)
        self.assertEqual(change["to"]["measured_waste"]["turns"], 3)

    def test_the_comparison_states_values_and_never_a_verdict(self):
        self.register("issue-123-first")
        self.register("issue-123-second", generated_at="2026-12-01T10:00:00Z",
                      findings=[finding(waste={"turns": 3, "wall_seconds": 9.0})])
        compared = index.metrics(str(self.root), issue=123)
        forbidden = {"verdict", "score", "rank", "trend", "regression", "improved", "passed"}
        self.assertEqual(forbidden & set(compared), set())
        self.assertEqual(forbidden & set(compared["changes"][0]), set())
        self.assertIn("1 metric(s)", compared["answer"])
        self.assertIn("2 verified report(s)", compared["answer"])

    def test_identical_reports_produce_no_change_entry(self):
        self.register("issue-123-first")
        self.register("issue-123-second", generated_at="2026-12-01T10:00:00Z")
        compared = index.metrics(str(self.root), issue=123)
        self.assertEqual(len(compared["metrics"][0]["observations"]), 2)
        self.assertEqual(compared["changes"], [])

    def test_a_text_fragment_selects_the_metric(self):
        self.register("issue-123-first",
                      findings=[finding(), finding("F-02", metric="search calls: 3",
                                                   waste={"turns": 2, "wall_seconds": 4.0})])
        only = index.metrics(str(self.root), issue=123, metric="SEARCH")
        self.assertEqual([group["text"] for group in only["metrics"]], ["search calls: 3"])
        self.assertEqual(len(only["metrics"][0]["observations"]), 1)
        nothing = index.metrics(str(self.root), issue=123, metric="no such metric")
        self.assertEqual(nothing["metrics"], [])
        self.assertIn("0 metric(s) matching 'no such metric'", nothing["answer"])

    def test_an_untimed_waste_is_compared_field_by_field(self):
        coverage = {"kind": "coverage", "impact": "every exit code is blind",
                    "basis": "the whole failure class is blind -> medium"}
        self.register("issue-123-first", findings=[finding(waste=coverage)])
        self.register("issue-123-second", generated_at="2026-12-01T10:00:00Z",
                      findings=[finding(waste=dict(coverage, impact="only exits 1-2 are blind"))])
        compared = index.metrics(str(self.root), issue=123)
        self.assertEqual(compared["changes"][0]["fields"], ["measured_waste.impact"])


class RecordRefusalTests(IndexCase):
    def assertRefused(self, pattern, **options):
        with self.assertRaisesRegex(ValueError, pattern):
            self.register(**options)
        self.assertFalse((self.root / index.INDEX).exists())

    def test_a_report_whose_facts_digest_does_not_match_is_refused(self):
        directory, report = self.write_report("issue-123-first")
        report["facts"]["sha256"] = "0" * 64
        (directory / index.REPORT).write_text(json.dumps(report, sort_keys=True) + "\n")
        with self.assertRaisesRegex(ValueError, "retrospective_report_facts_sha_mismatch"):
            index.record(str(self.root), issue=123, worktree=WORKTREE, directory=str(directory))
        self.assertFalse((self.root / index.INDEX).exists())

    def test_an_unavailable_verdict_is_refused(self):
        self.assertRefused("retrospective_report_completeness", verdict="unavailable")

    def test_a_finding_without_a_countable_metric_is_refused(self):
        broken = finding()
        del broken["proposal"]["verification_metric"]
        self.assertRefused("retrospective_report_metric_missing", findings=[broken])

    def test_a_finding_severity_must_come_from_the_closed_set(self):
        self.assertRefused("retrospective_report_finding_severity",
                           findings=[finding(severity="urgent")])

    def test_the_report_issue_must_be_the_indexed_issue(self):
        self.assertRefused("retrospective_report_issue_mismatch", issue="acme/repo#999")
        directory, _ = self.write_report("issue-123-zero", issue="acme/repo#123")
        with self.assertRaisesRegex(ValueError, "retrospective_issue_invalid"):
            index.record(str(self.root), issue=0, worktree=WORKTREE, directory=str(directory))

    def test_a_worktree_selector_must_be_the_full_form(self):
        directory, _ = self.write_report("issue-123-first")
        with self.assertRaisesRegex(ValueError, "archive_worktree_selector_required"):
            index.record(str(self.root), issue=123, worktree="/workspace/example",
                         directory=str(directory))

    def test_a_directory_outside_the_archive_root_is_refused(self):
        # Beside the root, inside the test's own scratch directory: the refusal is about the root
        # boundary, not about the filesystem.
        outside = self.root.parent / "elsewhere"
        outside.mkdir(mode=0o700)
        with self.assertRaisesRegex(ValueError, "retrospective_path_outside_root"):
            index.record(str(self.root), issue=123, worktree=WORKTREE, directory=str(outside))
        self.assertFalse((self.root / index.INDEX).exists())

    def test_a_missing_report_file_is_refused_by_name(self):
        directory = self.root / "issue-123-empty"
        directory.mkdir(mode=0o700)
        with self.assertRaisesRegex(ValueError, "retrospective_file_missing"):
            index.record(str(self.root), issue=123, worktree=WORKTREE, directory=str(directory))


class CliTests(IndexCase):
    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = index.main(list(argv))
        return code, out.getvalue(), err.getvalue()

    def test_exit_codes_and_streams(self):
        directory, _ = self.write_report("issue-123-first")
        record = self.run_cli("record", "--root", str(self.root), "--issue", "123",
                              "--worktree", WORKTREE, "--directory", str(directory))
        self.assertEqual(record[0], 0)
        self.assertEqual(json.loads(record[1])["state"], index.ARCHIVED)
        code, output, _ = self.run_cli("reports", "--root", str(self.root), "--issue", "123")
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output)["answer"], "archived: 1 report(s) for issue 123")
        self.assertEqual(self.run_cli("reports", "--root", str(self.root),
                                      "--issue", "999")[0], 4)
        self.assertEqual(self.run_cli("metrics", "--root", str(self.root),
                                      "--worktree", WORKTREE)[0], 0)
        with (self.root / index.INDEX).open("ab") as stream:
            stream.write(b"not json\n")
        self.assertEqual(self.run_cli("reports", "--root", str(self.root),
                                      "--issue", "123")[0], 3)

    def test_a_refused_record_exits_two(self):
        directory, _ = self.write_report("issue-123-first")
        code, output, error = self.run_cli("record", "--root", str(self.root), "--issue", "123",
                                           "--worktree", "/workspace/example",
                                           "--directory", str(directory))
        self.assertEqual((code, output), (2, ""))
        self.assertIn("archive_worktree_selector_required", json.loads(error)["error"])
        self.assertFalse((self.root / index.INDEX).exists())


class DocumentTests(unittest.TestCase):
    """The skill and the design record state the outbox, so it cannot drift out of the contract."""

    SKILL_MARKERS = (
        "retrospective-index.jsonl",
        "retrospective_index.py",
        "verification_metric",
        "unreadable",
        "mismatch",
        "append-only",
    )
    DESIGN_MARKERS = (
        "retrospective-index.jsonl",
        "verification_metric",
        "unreadable",
        "mismatch",
        "unknown",
    )

    def test_the_skill_states_the_outbox_and_keeps_the_archive_contract(self):
        text = SKILL.read_text(encoding="utf-8")
        missing = [marker for marker in self.SKILL_MARKERS if marker not in text]
        self.assertEqual(missing, [])
        # The delivery-archive contract this skill already states is not replaced by the new step.
        for marker in ("index.jsonl", "archived: none (", "unverified",
                       "no step declared an archive"):
            self.assertIn(marker, text)

    def test_the_design_record_states_the_outbox(self):
        text = DESIGN.read_text(encoding="utf-8")
        missing = [marker for marker in self.DESIGN_MARKERS if marker not in text]
        self.assertEqual(missing, [])


if __name__ == "__main__":
    unittest.main()
