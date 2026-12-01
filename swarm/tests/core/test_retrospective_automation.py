"""The hourly selector: which finished issue to retrospect, and whether it was already done.

The gap this pins (issue #122): the three stages were read-only CLIs, but nothing chose the issue or
reported "this one is already archived", so no schedule could run without either duplicating an
index line or making the previous one unreachable. Two failures are worse than a missed run, and
they get the most tests here:

* a repeat run of an unchanged workspace must create **no** attempt directory and append **no** index
  line — otherwise hourly means one row and one directory per hour forever;
* an input the caller did not supply must be recorded `missing` (and an input this host cannot use,
  `unavailable`) — never guessed, never written as `0` or an empty string.

The stores here are real directories with real `pi` transcripts (built by `session_fixtures`), so the
silence gate and the facts digest are exercised end to end; only the two cases that need a verdict or
an error that real bytes cannot produce use `unittest.mock`.
"""

import contextlib
import io
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import retrospective_automation as automation
import retrospective_index
import session_retrospective
from coordinator_io import digest
from session_fixtures import pi_session, write_jsonl

DESIGN = Path(__file__).resolve().parents[2] / "docs" / "design" / "issue-retrospective.md"
SKILL = Path(__file__).resolve().parents[2] / "skills" / "issue-retrospective" / "SKILL.md"

SELECTOR = "00000000-0000-4000-8000-000000000000::"
METRIC = "bare `sync` calls in review sessions: 0"


def finding(identifier="F-01"):
    return {"id": identifier, "title": "a cause", "dimension": "system_defect",
            "category": "code_defect", "severity": "low", "root_cause": "because",
            "evidence_pointers": [], "measured_waste": {"turns": 1, "wall_seconds": 1.0},
            "proposal": {"target_path": "swarm/AGENTS.md", "change_summary": "change it",
                         "verification_metric": METRIC}}


class AutomationCase(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        base = Path(scratch.name).resolve()
        self.root = base / "archive-root"
        self.root.mkdir(mode=0o700)
        self.workspaces = base / "workspaces"
        self.workspaces.mkdir()
        self.worktree = self.workspaces / "issue-89"
        self.worktree.mkdir()
        self.ops = self.workspaces / "ops"
        self.ops.mkdir()
        self.pi = base / "pi"
        self.pi.mkdir()
        self.candidates = base / "candidates.json"
        self.selector = SELECTOR + str(self.worktree)

    # --- inputs ---------------------------------------------------------------------------------
    def session(self, *, cwd=None, session_id="pi-1", user_text="issue #89", age_seconds=3600):
        cwd = cwd or self.worktree
        path = write_jsonl(self.pi / session_retrospective.pi_slug(str(cwd)) / f"{session_id}.jsonl",
                           pi_session(session_id=session_id, cwd=str(cwd), user_text=user_text))
        moment = time.time() - age_seconds
        os.utime(path, (moment, moment))
        return path

    def write_candidates(self, *entries):
        self.candidates.write_text(json.dumps(list(entries)), encoding="utf-8")

    def gh_issue(self, issue=89, *, closed_at="2026-12-01T00:00:00Z", worktree=None,
                 pinned=None, **extra):
        """One entry in the shape a caller builds from `gh issue list --json` plus the feed."""
        entry = {"number": issue, "closedAt": closed_at, "title": f"issue {issue}"}
        if worktree is not None:
            entry["worktree"] = worktree
        if pinned is not None:
            entry["pinnedSha"] = pinned
        entry.update(extra)
        return entry

    # --- running --------------------------------------------------------------------------------
    def run_cli(self, *extra, stdin=None):
        out, err = io.StringIO(), io.StringIO()
        argv = ["--candidates", str(self.candidates), "--archive-root", str(self.root),
                "--root", f"pi={self.pi}", "--agents", "pi", *extra]
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = automation.main(argv)
        return code, out.getvalue(), err.getvalue()

    def run_json(self, *extra):
        code, out, _err = self.run_cli(*extra)
        self.assertEqual(out.count("\n"), 1, "stdout must be exactly one JSON document")
        return code, json.loads(out)

    def attempt_directories(self):
        return sorted(item.name for item in self.root.iterdir()
                      if item.is_dir() and automation.ATTEMPT_NAME.fullmatch(item.name))

    def index_lines(self):
        target = self.root / retrospective_index.INDEX
        return target.read_bytes().splitlines() if target.exists() else []

    def snapshot(self):
        return json.loads((self.root / automation.CANDIDATES_FILE).read_text(encoding="utf-8"))

    def cli_attempt(self, issue, worktree):
        """Register facts produced through the CLI, so this run leaves no probe cursor behind."""
        directory = self.root / f"cli-{issue}"
        directory.mkdir(mode=0o700)
        with contextlib.redirect_stdout(io.StringIO()):
            import session_retrospective
            session_retrospective.main(["--worktree", str(worktree), "--issue", str(issue),
                                        "--root", f"pi={self.pi}", "--agents", "pi",
                                        "--issue-closed-at", "2026-12-01T00:00:00Z",
                                        "--out", str(directory / automation.FACTS)])
        return self.register(directory, issue=issue)

    def register(self, directory, *, issue=89, verdict="complete"):
        facts_raw = (directory / automation.FACTS).read_bytes()
        report = {"schema_version": 1, "issue": issue, "generated_at": "2026-12-01T05:00:00Z",
                  "facts": {"path": automation.FACTS, "sha256": digest(facts_raw)},
                  "completeness": {"verdict": verdict, "gaps": []},
                  "summary_metrics": {"sessions_count": 1, "total_turns": 1},
                  "token_usage_groups": [], "findings": [finding()], "not_applied": True}
        (directory / retrospective_index.REPORT).write_text(
            json.dumps(report, sort_keys=True) + "\n", encoding="utf-8")
        return retrospective_index.record(str(self.root), issue=issue, worktree=self.selector,
                                          directory=str(directory))


class CandidateTests(AutomationCase):
    def test_an_empty_list_is_no_candidate_and_writes_no_attempt(self):
        self.write_candidates()
        code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (1, "no-candidate"))
        self.assertEqual(self.attempt_directories(), [])
        self.assertEqual(self.index_lines(), [])
        self.assertEqual(self.snapshot()["candidates"], [])

    def test_an_open_issue_is_not_a_candidate(self):
        self.session()
        self.write_candidates(self.gh_issue(closed_at=None, worktree=self.selector))
        code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (1, "no-candidate"))
        self.assertEqual(result["candidates"][0]["reasons"], ["not_closed"])
        closed = result["candidates"][0]["inputs"]["closed_at"]
        self.assertEqual((closed["status"], closed["value"]), ("missing", None))

    def test_a_closed_at_that_cannot_be_read_is_unavailable_not_open(self):
        self.session()
        self.write_candidates(self.gh_issue(closed_at="last tuesday", worktree=self.selector))
        _code, result = self.run_json()
        closed = result["candidates"][0]["inputs"]["closed_at"]
        self.assertEqual((closed["status"], closed["value"]), ("unavailable", "last tuesday"))
        self.assertEqual(result["candidates"][0]["reasons"], ["closed_at_unreadable"])

    def test_a_worktree_that_is_still_writing_is_not_a_candidate(self):
        self.session(age_seconds=60)
        self.write_candidates(self.gh_issue(worktree=self.selector))
        code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (1, "no-candidate"))
        self.assertEqual(result["candidates"][0]["reasons"], ["not_quiet"])
        silence = result["candidates"][0]["inputs"]["silence"]
        self.assertEqual(silence["status"], "resolved")
        self.assertLess(silence["silence_seconds"], 30 * 60)
        self.assertEqual(self.attempt_directories(), [])

    def test_the_quiet_threshold_is_the_callers_and_is_reported(self):
        self.session(age_seconds=600)
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, result = self.run_json("--quiet-minutes", "5")
        self.assertEqual(result["outcome"], "needs-analysis")
        self.assertEqual(result["thresholds"]["quiet_minutes"], 5)

    def test_a_candidate_without_a_selector_is_recorded_missing_and_not_guessed(self):
        self.session()
        # Exactly what `gh issue list --json number,closedAt` gives: no worktree, no baseline.
        self.write_candidates(self.gh_issue())
        code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (1, "no-candidate"))
        inputs = result["candidates"][0]["inputs"]
        self.assertEqual(inputs["worktree"]["status"], "missing")
        self.assertIsNone(inputs["worktree"]["value"])
        self.assertEqual(result["candidates"][0]["reasons"], ["worktree_missing"])
        self.assertEqual(inputs["pinned_sha"]["status"], "missing")

    def test_a_bare_path_is_supplied_but_unusable_not_missing(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=str(self.worktree)))
        _code, result = self.run_json()
        self.assertEqual(result["candidates"][0]["reasons"], ["worktree_unavailable"])
        worktree = result["candidates"][0]["inputs"]["worktree"]
        self.assertEqual((worktree["status"], worktree["value"]),
                         ("unavailable", str(self.worktree)))
        self.assertIn("id:<repoId>::<path>", worktree["detail"])

    def test_a_worktree_this_host_cannot_read_is_unavailable(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=SELECTOR + "/elsewhere/issue-89"))
        _code, result = self.run_json()
        worktree = result["candidates"][0]["inputs"]["worktree"]
        self.assertEqual(worktree["status"], "unavailable")
        self.assertEqual(result["candidates"][0]["reasons"], ["worktree_unavailable"])

    def test_a_worktree_with_no_session_record_is_not_a_candidate(self):
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, result = self.run_json()
        silence = result["candidates"][0]["inputs"]["silence"]
        self.assertEqual((silence["status"], silence["value"]), ("missing", None))
        self.assertEqual(result["candidates"][0]["reasons"], ["no_session_records"])

    def test_only_the_requested_issue_is_considered(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, result = self.run_json("--issue", "90")
        self.assertEqual(result["outcome"], "no-candidate")
        self.assertEqual(result["candidates"][0]["reasons"], ["not_requested"])

    def test_one_candidate_runs_and_the_rest_are_deferred_not_dropped(self):
        second = self.workspaces / "issue-90"
        second.mkdir()
        self.session()
        self.session(cwd=second, session_id="pi-90", user_text="issue #90")
        self.write_candidates(self.gh_issue(worktree=self.selector),
                              self.gh_issue(issue=90, worktree=SELECTOR + str(second)))
        _code, result = self.run_json()
        self.assertEqual(result["outcome"], "needs-analysis")
        self.assertEqual(result["selected"]["issue"], 89)
        self.assertEqual(result["deferred"], [90])


class AttemptTests(AutomationCase):
    def test_needs_analysis_writes_one_attempt_and_no_index_line(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        before = sorted(self.worktree.iterdir())
        code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        names = self.attempt_directories()
        self.assertEqual(len(names), 1)
        self.assertRegex(names[0], r"^89-\d{8}T\d{6}Z$")
        directory = self.root / names[0]
        self.assertEqual(sorted(item.name for item in directory.iterdir()),
                         [automation.ATTEMPT_RECORD, automation.FACTS])
        self.assertEqual(self.index_lines(), [])
        self.assertEqual(result["facts"]["verdict"], "complete")
        self.assertEqual(result["facts"]["git_coverage"], "unverified")
        # The worktree is only read: the facts run git metadata commands and nothing else.
        self.assertEqual(sorted(self.worktree.iterdir()), before)

    def test_a_missing_baseline_is_recorded_and_never_replaced_by_a_guess(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, result = self.run_json()
        pinned = result["selected"]["inputs"]["pinned_sha"]
        self.assertEqual((pinned["status"], pinned["value"]), ("missing", None))
        self.assertEqual(result["facts"]["git_coverage"], "unverified")
        attempt = json.loads((Path(result["attempt"]["record"])).read_text(encoding="utf-8"))
        self.assertEqual(attempt["inputs"]["pinned_sha"]["status"], "missing")
        self.assertEqual(attempt["facts"]["verdict"], "complete")

    def test_a_baseline_from_the_feed_is_used_as_given(self):
        self.session()
        sha = "0123456789abcdef0123456789abcdef01234567"
        self.write_candidates(self.gh_issue(worktree=self.selector, pinned=sha))
        _code, result = self.run_json()
        self.assertEqual(result["selected"]["inputs"]["pinned_sha"]["value"], sha)
        self.assertEqual(result["selected"]["inputs"]["pinned_sha"]["source"],
                         "candidates:pinnedSha")
        # The directory is not a git repository, so coverage is unavailable, not zero commits.
        self.assertEqual(result["facts"]["git_coverage"], "unavailable")

    def test_facts_only_stops_before_the_analysis_agent(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        code, result = self.run_json("--facts-only")
        self.assertEqual((code, result["outcome"]), (0, "facts-only"))
        self.assertEqual(len(self.attempt_directories()), 1)

    def test_the_candidates_snapshot_carries_every_decision(self):
        self.session()
        self.write_candidates(self.gh_issue(closed_at=None, worktree=self.selector),
                              self.gh_issue(issue=90))
        _code, result = self.run_json()
        snapshot = self.snapshot()
        self.assertEqual([item["issue"] for item in snapshot["candidates"]], [89, 90])
        self.assertEqual(snapshot["candidates"][0]["reasons"], ["not_closed"])
        self.assertEqual(snapshot["outcome"], result["outcome"])
        self.assertEqual(snapshot["candidates_file"], result["candidates_file"])

    def test_an_unavailable_verdict_is_not_handed_to_an_agent(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        facts = {"schema_version": 1, "issue": 89, "worktree": str(self.worktree),
                 "completeness": {"verdict": "unavailable",
                                  "gaps": [{"kind": "sessions_unbound", "count": 1,
                                            "agent": "agy"}],
                                  "git_coverage": {"status": "unverified"}},
                 "summary_metrics": {"sessions_count": 0}, "sessions": [],
                 "token_usage_groups": [], "anomaly_pointers": []}
        with patch.object(session_retrospective, "build_facts", return_value=facts):
            code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (3, "unavailable"))
        self.assertEqual(result["facts"]["gaps"], ["sessions_unbound"])
        # The attempt is still evidence of the run, but it is not a candidate for analysis.
        self.assertEqual(len(self.attempt_directories()), 1)
        self.assertEqual(self.index_lines(), [])


class IdempotenceTests(AutomationCase):
    def first_attempt(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        code, result = self.run_json("--skip-recorded")
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        return Path(result["attempt"]["directory"])

    def test_a_second_run_skips_registered_facts_and_writes_nothing(self):
        directory = self.first_attempt()
        self.register(directory)
        lines, names = self.index_lines(), self.attempt_directories()
        listing = sorted(item.name for item in directory.iterdir())

        code, result = self.run_json("--skip-recorded")

        self.assertEqual((code, result["outcome"]), (4, "skipped-recorded"))
        self.assertEqual([item["state"] for item in result["skipped"]], ["archived"])
        self.assertEqual([item["matching"] for item in result["skipped"]], [1])
        self.assertEqual(self.index_lines(), lines, "the skip must not append an index line")
        self.assertEqual(self.attempt_directories(), names, "the skip must not open a directory")
        self.assertEqual(sorted(item.name for item in directory.iterdir()), listing)

    def test_a_repeat_with_identical_facts_reuses_the_attempt_without_writing(self):
        first = self.first_attempt()
        code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        self.assertTrue(result["reused"])
        self.assertEqual(Path(result["attempt"]["directory"]), first)
        self.assertTrue(result["attempt"]["reused"])
        self.assertEqual(self.attempt_directories(), [first.name])
        self.assertEqual(self.index_lines(), [])

    def test_a_registered_directory_is_never_offered_for_analysis_again(self):
        first = self.first_attempt()
        self.register(first)
        before = sorted(item.name for item in first.iterdir())
        # Without --skip-recorded the selector still must not hand an already registered report
        # back as a fresh candidate: a second write there would invalidate the index row.
        code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        self.assertNotEqual(Path(result["attempt"]["directory"]), first)
        self.assertEqual(sorted(item.name for item in first.iterdir()), before)
        self.assertEqual(retrospective_index.reports(str(self.root), issue=89)["state"], "archived")

    def test_changed_facts_are_not_skipped_and_get_their_own_directory(self):
        first = self.first_attempt()
        self.register(first)
        # A second session changes the workspace, so neither the recorded digest nor the pending
        # attempt can describe it.
        self.session(session_id="pi-2", age_seconds=3600)
        code, result = self.run_json("--skip-recorded")
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        self.assertEqual(result["recorded"]["matching"], 0)
        self.assertFalse(result.get("reused"))
        self.assertNotEqual(Path(result["attempt"]["directory"]), first)
        self.assertEqual(len(self.attempt_directories()), 2)

    def test_a_report_that_no_longer_verifies_does_not_count_as_recorded(self):
        directory = self.first_attempt()
        self.register(directory)
        # The row is still there but its bytes no longer match the digest it registered, so it
        # cannot prove the work was done.
        report = directory / retrospective_index.REPORT
        report.write_bytes(report.read_bytes() + b" ")
        code, result = self.run_json("--skip-recorded")
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        self.assertEqual(result["recorded"]["state"], "unverified")
        self.assertEqual(result["recorded"]["matching"], 0)
        self.assertNotEqual(Path(result["attempt"]["directory"]), directory)


class SelfContaminationTests(AutomationCase):
    def test_the_ops_workspace_is_never_a_candidate(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        code, result = self.run_json("--ops-worktree", str(self.worktree))
        self.assertEqual((code, result["outcome"]), (1, "no-candidate"))
        self.assertEqual(result["candidates"][0]["reasons"], ["ops_workspace"])
        self.assertEqual(self.attempt_directories(), [])

    def test_a_session_inside_the_ops_workspace_stops_the_run(self):
        review = self.worktree / "review"
        review.mkdir()
        self.session()
        self.session(cwd=review, session_id="reviewer", age_seconds=3600)
        self.write_candidates(self.gh_issue(worktree=self.selector))
        code, result = self.run_json("--ops-worktree", str(review))
        self.assertEqual((code, result["outcome"]), (3, "unavailable"))
        self.assertIn("ops_workspace_session_present", result["reason"])
        contamination = result["self_contamination"]
        self.assertEqual((contamination["checked"], contamination["verified_absent"]),
                         (True, False))
        self.assertEqual([item["session_id"] for item in contamination["sessions"]], ["reviewer"])
        # A polluted facts file is never written, so no report can be built on it.
        self.assertEqual(self.attempt_directories(), [])

    def test_absence_is_claimed_only_when_an_ops_workspace_was_declared(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, result = self.run_json()
        self.assertEqual((result["self_contamination"]["checked"],
                          result["self_contamination"]["verified_absent"]), (False, None))
        _code, result = self.run_json("--ops-worktree", str(self.ops))
        self.assertEqual((result["self_contamination"]["checked"],
                          result["self_contamination"]["verified_absent"]), (True, True))


class ContractTests(AutomationCase):
    def test_a_scheduled_run_needs_an_absolute_existing_archive_root(self):
        self.write_candidates()
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = automation.main(["--candidates", str(self.candidates),
                                    "--archive-root", str(self.root / "missing")])
        self.assertEqual(code, 2)
        self.assertEqual(out.getvalue(), "")
        self.assertFalse(json.loads(err.getvalue())["ok"])

    def test_a_malformed_candidate_document_is_a_usage_error_not_a_candidate(self):
        for document in ("not json", json.dumps({"number": 89}), json.dumps([{"number": 0}])):
            self.candidates.write_text(document, encoding="utf-8")
            code, out, err = self.run_cli()
            self.assertEqual((code, out), (2, ""), document)
            self.assertIn("error", json.loads(err))

    def test_a_declared_ops_workspace_must_be_a_directory_on_this_host(self):
        # A typo would make the exclusion and the absence claim vacuous, so it fails closed.
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        code, out, err = self.run_cli("--ops-worktree", str(self.workspaces / "nope"))
        self.assertEqual((code, out), (2, ""))
        self.assertIn("--ops-worktree", json.loads(err)["error"])

    def test_a_baseline_needs_its_issue(self):
        self.write_candidates()
        code, _out, err = self.run_cli("--base", "0123456")
        self.assertEqual(code, 2)
        self.assertIn("--issue", json.loads(err)["error"])

    def test_the_candidate_list_can_come_from_stdin(self):
        raw = json.dumps([{"number": 89, "closedAt": None}]).encode("utf-8")
        with patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(raw))):
            entries = automation.load_candidates("-")
        self.assertEqual(entries[0]["issue"], 89)

    def test_the_snapshot_name_is_fixed_so_no_caller_path_can_be_redirected(self):
        self.write_candidates()
        with self.assertRaises(SystemExit):
            self.run_cli("--out", str(self.root / "elsewhere.json"))
        self.assertEqual([item.name for item in self.root.iterdir()], [])

    def test_the_design_record_states_the_selector_and_its_outcomes(self):
        design = DESIGN.read_text(encoding="utf-8")
        section = design.split("## 9. ", 1)[1]
        self.assertIn("retrospective_automation.py", section)
        for outcome in ("no-candidate", "skipped-recorded", "unavailable", "facts-only",
                        "needs-analysis"):
            self.assertIn(outcome, section)
        self.assertIn("skipped_precheck", section)
        # The corrections the review required, pinned so they cannot drift back out.
        for claim in ("不建尝试目录", "ancestry_unverified", "--max-probes", "partial: true"):
            self.assertIn(claim, section)

    def test_the_skill_says_where_the_facts_may_come_from(self):
        skill = SKILL.read_text(encoding="utf-8")
        self.assertIn("retrospective_automation.py", skill)
        for claim in ("skipped-recorded", "attempt.directory", "*not* a delivery registration",
                      "ancestry_unverified"):
            self.assertIn(claim, skill)


class RegressionTests(AutomationCase):
    """The findings an independent review raised against the first version, each pinned.

    Every case here failed against that version: facts that differ from the CLI's own output, a
    recorded first candidate starving the rest (and only up to a probe budget), a caller-chosen
    snapshot path that could overwrite an index, an unusable baseline degrading into "no baseline
    given", and claims of absence or durability the code could not support.
    """

    def test_the_selector_writes_the_same_facts_bytes_as_the_cli(self):
        self.session()
        cli = self.root / "cli-attempt"
        cli.mkdir(mode=0o700)
        with contextlib.redirect_stdout(io.StringIO()):
            import session_retrospective
            code = session_retrospective.main(
                ["--worktree", str(self.worktree), "--issue", "89",
                 "--root", f"pi={self.pi}", "--agents", "pi",
                 "--issue-closed-at", "2026-12-01T00:00:00Z",
                 "--out", str(cli / automation.FACTS)])
        self.assertEqual(code, 0)
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, result = self.run_json()
        selected = Path(result["attempt"]["directory"]) / automation.FACTS
        self.assertEqual(selected.read_bytes(), (cli / automation.FACTS).read_bytes(),
                         "the two entry points must produce identical facts bytes")

    def test_facts_registered_from_the_cli_are_skipped_by_the_selector(self):
        self.session()
        cli = self.root / "cli-attempt"
        cli.mkdir(mode=0o700)
        with contextlib.redirect_stdout(io.StringIO()):
            import session_retrospective
            session_retrospective.main(["--worktree", str(self.worktree), "--issue", "89",
                                        "--root", f"pi={self.pi}", "--agents", "pi",
                                        "--issue-closed-at", "2026-12-01T00:00:00Z",
                                        "--out", str(cli / automation.FACTS)])
        self.register(cli)
        self.write_candidates(self.gh_issue(worktree=self.selector))
        code, result = self.run_json("--skip-recorded")
        self.assertEqual((code, result["outcome"]), (4, "skipped-recorded"))
        self.assertNotIn("attempt", result, "a skip names no directory")

    def test_a_baseline_that_is_not_a_commit_id_waits_for_a_fix(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector, pinned="main"))
        code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (1, "no-candidate"))
        pinned = result["candidates"][0]["inputs"]["pinned_sha"]
        self.assertEqual((pinned["status"], pinned["value"]), ("unavailable", "main"))
        self.assertIn("pinned_sha_unusable", result["candidates"][0]["reasons"])
        self.assertEqual(self.attempt_directories(), [])

    def test_a_duplicate_issue_is_refused(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector),
                              self.gh_issue(worktree=self.selector))
        code, out, err = self.run_cli()
        self.assertEqual((code, out), (2, ""))
        self.assertIn("listed twice", json.loads(err)["error"])

    def test_a_recorded_first_candidate_does_not_starve_the_second(self):
        second = self.workspaces / "issue-90"
        second.mkdir()
        self.session()
        self.session(cwd=second, session_id="pi-90", user_text="issue #90")
        self.write_candidates(self.gh_issue(worktree=self.selector),
                              self.gh_issue(issue=90, worktree=SELECTOR + str(second)))
        code, first = self.run_json("--skip-recorded")
        self.assertEqual((code, first["outcome"]), (0, "needs-analysis"))
        self.register(Path(first["attempt"]["directory"]))
        # Same fixed list, first issue now archived: the probe cursor starts after 89, so the run
        # moves on instead of answering "skipped" forever.
        code, second_run = self.run_json("--skip-recorded")
        self.assertEqual((code, second_run["outcome"]), (0, "needs-analysis"))
        self.assertEqual(second_run["selected"]["issue"], 90)
        self.assertEqual(second_run["probed"], [90])
        self.assertEqual(second_run["deferred"], [89])

    def test_the_probe_budget_rotates_so_a_fixed_list_still_progresses(self):
        candidates = [self.gh_issue(issue=89, worktree=self.selector)]
        self.session(age_seconds=3600)
        for issue in (90, 91):
            worktree = self.workspaces / f"issue-{issue}"
            worktree.mkdir()
            self.session(cwd=worktree, session_id=f"pi-{issue}", user_text=f"issue #{issue}",
                         age_seconds=3600)
            candidates.append(self.gh_issue(issue=issue, worktree=SELECTOR + str(worktree)))
        self.write_candidates(*candidates)

        # Record the first two, leaving 91 fresh and outside a one-probe budget.
        self.cli_attempt(89, self.worktree)
        self.cli_attempt(90, self.workspaces / "issue-90")

        code, first = self.run_json("--skip-recorded", "--max-probes", "1")
        self.assertEqual((code, first["outcome"]), (4, "skipped-recorded"))
        self.assertEqual(first["probed"], [89])
        self.assertEqual(first["unprobed"], [90, 91])
        self.assertIn("not probed", first["reason"])
        self.assertEqual(first["probe_cursor"], 89)

        code, second = self.run_json("--skip-recorded", "--max-probes", "1")
        self.assertEqual((code, second["outcome"]), (4, "skipped-recorded"))
        self.assertEqual(second["probed"], [90])
        self.assertEqual(second["probe_cursor"], 90)

        # The third run starts after 90 and finally reaches the fresh candidate.
        code, third = self.run_json("--skip-recorded", "--max-probes", "1")
        self.assertEqual((code, third["outcome"]), (0, "needs-analysis"))
        self.assertEqual(third["selected"]["issue"], 91)

    def test_an_unreadable_session_record_makes_silence_unavailable(self):
        record = self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        found = [("pi", str(self.pi / "gone.jsonl"), {}), ("pi", str(record), {})]
        with patch.object(session_retrospective, "discover", return_value=(found, [])):
            code, result = self.run_json()
        silence = result["candidates"][0]["inputs"]["silence"]
        self.assertEqual(silence["status"], "unavailable")
        self.assertEqual(result["candidates"][0]["reasons"], ["session_store_unreadable"])
        self.assertIn("could not be stat-ed", silence["detail"])
        self.assertEqual(self.attempt_directories(), [])

    def test_a_store_root_that_cannot_be_listed_is_unavailable(self):
        if os.geteuid() == 0:
            self.skipTest("root can read a mode-000 directory")
        self.session()
        trae = self.pi.parent / "trae"
        trae.mkdir(mode=0o700)
        self.addCleanup(os.chmod, trae, 0o700)
        os.chmod(trae, 0o000)
        self.write_candidates(self.gh_issue(worktree=self.selector))
        code, result = self.run_json("--agents", "pi,trae", "--root", f"trae={trae}")
        silence = result["candidates"][0]["inputs"]["silence"]
        self.assertEqual(silence["status"], "unavailable")
        self.assertIn("trae", silence["detail"])

    def test_an_enumeration_error_is_not_hidden_by_a_readable_store(self):
        # Access bits say nothing about an EIO, and `discover` turns a failed `scandir` into "no
        # sessions": the enumeration has to be attempted, including when another store is readable.
        record = self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        trae = self.pi.parent / "trae"
        trae.mkdir(mode=0o700)
        real_scandir = os.scandir

        def failing_scandir(path, **options):
            if os.fspath(path) == str(trae):
                raise OSError(5, "Input/output error")
            return real_scandir(path, **options)

        with patch.object(automation.os, "scandir", side_effect=failing_scandir):
            code, result = self.run_json("--agents", "pi,trae", "--root", f"trae={trae}")
        silence = result["candidates"][0]["inputs"]["silence"]
        self.assertEqual(silence["status"], "unavailable")
        self.assertIn("trae", silence["detail"])
        self.assertIn("Input/output error", silence["detail"])
        self.assertEqual(self.attempt_directories(), [])

    def test_a_failed_root_stat_is_not_a_missing_store(self):
        record = self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        real_stat = os.stat

        def failing_stat(path, *args, **kwargs):
            if os.fspath(path) == str(self.pi):
                raise OSError(5, "Input/output error")
            return real_stat(path, *args, **kwargs)

        with patch.object(session_retrospective.os, "stat", side_effect=failing_stat):
            code, result = self.run_json()
        silence = result["candidates"][0]["inputs"]["silence"]
        self.assertEqual(silence["status"], "unavailable")
        self.assertIn("Input/output error", silence["detail"])
        self.assertEqual(result["candidates"][0]["reasons"], ["session_store_unreadable"])
        self.assertTrue(str(record).endswith(".jsonl"))

    def test_a_session_that_states_no_workspace_prevents_the_absence_claim(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        facts = {"schema_version": 1, "issue": "89", "worktree": str(self.worktree),
                 "completeness": {"verdict": "complete", "gaps": [],
                                  "git_coverage": {"status": "unverified"}},
                 "summary_metrics": {"sessions_count": 2},
                 "sessions": [{"agent": "pi", "session_id": "pi-1", "cwd": str(self.worktree),
                               "workspace_roots": []},
                              {"agent": "agy", "session_id": "agy-1", "cwd": None,
                               "workspace_roots": []}],
                 "token_usage_groups": [], "anomaly_pointers": []}
        with patch.object(session_retrospective, "build_facts", return_value=facts):
            _code, result = self.run_json("--ops-worktree", str(self.ops))
        contamination = result["self_contamination"]
        self.assertIsNone(contamination["verified_absent"])
        self.assertEqual([item["session_id"] for item in contamination["sessions_without_workspace"]],
                         ["agy-1"])

    def test_an_unlisted_parent_is_named_as_unverified_ancestry(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        facts = {"schema_version": 1, "issue": "89", "worktree": str(self.worktree),
                 "completeness": {"verdict": "complete", "gaps": [],
                                  "git_coverage": {"status": "unverified"}},
                 "summary_metrics": {"sessions_count": 1},
                 "sessions": [{"agent": "trae", "session_id": "child", "cwd": str(self.worktree),
                               "workspace_roots": [str(self.worktree)],
                               "parent_thread_id": "parent-not-in-facts"}],
                 "token_usage_groups": [], "anomaly_pointers": []}
        with patch.object(session_retrospective, "build_facts", return_value=facts):
            _code, result = self.run_json("--ops-worktree", str(self.ops))
        contamination = result["self_contamination"]
        self.assertTrue(contamination["verified_absent"])
        self.assertEqual(contamination["ancestry_unverified"], ["parent-not-in-facts"])

    def test_a_failed_snapshot_keeps_the_outcome_and_names_the_gap(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        (self.root / automation.CANDIDATES_FILE).mkdir(mode=0o700)
        code, result = self.run_json()
        # The outcome and the attempt are real; only the durable receipt is missing, so the caller
        # still gets them and the exit code still says "analyse this".
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        self.assertFalse(result["ok"])
        self.assertEqual(result["snapshot"]["written"], False)
        self.assertTrue(result["snapshot"]["error"])
        self.assertEqual(len(self.attempt_directories()), 1)
        self.assertTrue((Path(result["attempt"]["directory"]) / automation.ATTEMPT_RECORD).is_file())

    def test_only_the_snapshot_and_one_attempt_appear_in_the_root(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, _result = self.run_json()
        names = sorted(item.name for item in self.root.iterdir())
        self.assertEqual(names, sorted([automation.CANDIDATES_FILE] + self.attempt_directories()))

    def test_a_failed_receipt_write_reports_a_partial_attempt(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        real = automation._write_at
        calls = {"count": 0}

        def flaky(directory_fd, name, value):
            calls["count"] += 1
            if calls["count"] == 2:
                raise OSError(28, "No space left on device")
            return real(directory_fd, name, value)

        with patch.object(automation, "_write_at", side_effect=flaky):
            code, result = self.run_json()
        self.assertEqual((code, result["outcome"]), (3, "unavailable"))
        self.assertTrue(result["partial"])
        self.assertIn("attempt_partial", result["reason"])
        # The receipt name is known even though its write failed; its size is not, and stays null.
        self.assertEqual(result["attempt"]["record"],
                         str(Path(result["attempt"]["directory"]) / automation.ATTEMPT_RECORD))
        self.assertIsNone(result["attempt"]["record_bytes"])
        directory = Path(result["attempt"]["directory"])
        self.assertEqual(sorted(item.name for item in directory.iterdir()), [automation.FACTS])

    def test_a_failing_candidate_does_not_block_the_next_hour(self):
        second = self.workspaces / "issue-90"
        second.mkdir()
        self.session()
        self.session(cwd=second, session_id="pi-90", user_text="issue #90")
        self.write_candidates(self.gh_issue(worktree=self.selector),
                              self.gh_issue(issue=90, worktree=SELECTOR + str(second)))
        with patch.object(session_retrospective, "build_facts",
                          side_effect=ValueError("facts exploded")):
            code, failed = self.run_json()
        self.assertEqual((code, failed["outcome"]), (3, "unavailable"))
        self.assertEqual(failed["failed"], [89])
        self.assertEqual(failed["probe_cursor"], 89)
        self.assertEqual(self.attempt_directories(), [])
        # The cursor moved past the broken candidate, so the next hour reaches the healthy one.
        code, healthy = self.run_json()
        self.assertEqual((code, healthy["outcome"]), (0, "needs-analysis"))
        self.assertEqual(healthy["selected"]["issue"], 90)

    def test_a_residue_attempt_is_named_and_not_adopted(self):
        self.session()
        stale = self.root / "89-20260101T000000Z"
        stale.mkdir(mode=0o700)
        (stale / automation.FACTS).write_bytes(b"{}\n")
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, result = self.run_json()
        self.assertEqual([item["directory"] for item in result["residue"]], [str(stale)])
        self.assertEqual(result["residue"][0]["reason"], "missing")
        # The residue is reported, never deleted or reused as this run's attempt.
        self.assertTrue(stale.is_dir())
        self.assertNotEqual(Path(result["attempt"]["directory"]), stale)

    def test_a_receipt_with_an_unhashable_outcome_is_residue_not_a_crash(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, first = self.run_json()
        receipt = Path(first["attempt"]["directory"]) / automation.ATTEMPT_RECORD
        body = json.loads(receipt.read_text(encoding="utf-8"))
        body["outcome"] = []
        receipt.write_text(json.dumps(body), encoding="utf-8")
        code, second = self.run_json()
        self.assertEqual((code, second["outcome"]), (0, "needs-analysis"))
        self.assertEqual([item["reason"] for item in second["residue"]],
                         ["malformed_receipt (facts.sha256 or outcome)"])

    def test_a_receipt_naming_another_issue_is_residue(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, first = self.run_json()
        receipt = Path(first["attempt"]["directory"]) / automation.ATTEMPT_RECORD
        body = json.loads(receipt.read_text(encoding="utf-8"))
        body["issue"] = 90
        receipt.write_text(json.dumps(body), encoding="utf-8")
        _code, second = self.run_json()
        self.assertEqual([item["reason"] for item in second["residue"]],
                         ["receipt_names_another_issue"])

    def test_an_indexed_attempt_is_not_reused_when_its_report_disappears(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, first = self.run_json("--skip-recorded")
        directory = Path(first["attempt"]["directory"])
        self.register(directory)
        # The row is now unverified (its report.json is gone) but it still names this directory:
        # handing it back would let the next analysis rewrite the evidence under that row.
        (directory / retrospective_index.REPORT).unlink()
        self.assertEqual(retrospective_index.reports(str(self.root), issue=89)["state"],
                         "unverified")
        code, result = self.run_json("--skip-recorded")
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        self.assertFalse(result.get("reused"))
        self.assertNotEqual(Path(result["attempt"]["directory"]), directory)
        self.assertFalse((directory / retrospective_index.REPORT).exists())

    def test_a_row_with_a_damaged_issue_field_still_names_its_directory(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, first = self.run_json("--skip-recorded")
        directory = Path(first["attempt"]["directory"])
        self.register(directory)
        (directory / retrospective_index.REPORT).unlink()
        # The row can no longer be attributed to the issue (89 -> "89"), but it still names the
        # directory; reuse must not depend on the row's issue field being readable.
        index = self.root / retrospective_index.INDEX
        rows = [json.loads(line) for line in index.read_bytes().splitlines()]
        rows[-1]["issue"] = "89"
        index.write_bytes(b"".join(json.dumps(row, sort_keys=True).encode() + b"\n"
                                   for row in rows))
        code, result = self.run_json("--skip-recorded")
        self.assertEqual((code, result["outcome"]), (0, "needs-analysis"))
        self.assertFalse(result.get("reused"))
        self.assertNotEqual(Path(result["attempt"]["directory"]), directory)

    def test_an_unparsable_index_line_refuses_the_run_instead_of_repeating_it(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, first = self.run_json()
        attempt = Path(first["attempt"]["directory"])
        with open(self.root / retrospective_index.INDEX, "ab") as sink:
            sink.write(b"{not a line}\n")
        for _ in range(3):
            code, result = self.run_json("--skip-recorded")
            self.assertEqual((code, result["outcome"]), (3, "unavailable"))
            self.assertIn("retrospective_index_unusable", result["reason"])
            self.assertIn("line 1", result["reason"])
        # No repeated attempt, no repeated analysis authorization, nothing touched.
        self.assertEqual(self.attempt_directories(), [attempt.name])

    def test_a_registered_report_is_not_reanalysed_while_the_index_is_unreadable(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, first = self.run_json()
        self.register(Path(first["attempt"]["directory"]))
        index = self.root / retrospective_index.INDEX
        before = index.read_bytes()
        with open(index, "ab") as sink:
            sink.write(b"{not a line}\n")
        code, result = self.run_json("--skip-recorded")
        self.assertEqual((code, result["outcome"]), (3, "unavailable"))
        self.assertEqual(len(self.attempt_directories()), 1)
        self.assertEqual(index.read_bytes(), before + b"{not a line}\n")

    def test_a_pre_existing_temporary_file_is_never_deleted(self):
        self.write_candidates()
        marker = ".retrospective-candidates.json.<pid>.<random>.tmp"
        with patch.object(automation.os, "urandom", return_value=b"\x00\x00\x00\x00"):
            name = marker.replace("<pid>", str(os.getpid())).replace("<random>", "00000000")
            (self.root / name).write_bytes(b"someone else's bytes")
            code, result = self.run_json()
            self.assertEqual(code, 1)
            self.assertFalse(result["ok"])
            self.assertEqual((self.root / name).read_bytes(), b"someone else's bytes")

    def test_the_root_handle_is_closed_on_every_path(self):
        if not os.path.isdir("/proc/self/fd"):
            self.skipTest("no /proc to count descriptors")
        self.write_candidates()
        before = len(os.listdir("/proc/self/fd"))
        for _ in range(5):
            self.run_json()
            self.run_cli("--ops-worktree", str(self.workspaces / "nope"))
        self.assertEqual(len(os.listdir("/proc/self/fd")), before)

    def test_a_truncated_receipt_is_residue_not_a_finished_attempt(self):
        self.session()
        self.write_candidates(self.gh_issue(worktree=self.selector))
        _code, first = self.run_json()
        attempt = Path(first["attempt"]["directory"])
        (attempt / automation.ATTEMPT_RECORD).write_bytes(b"{\"kind\"")
        _code, second = self.run_json()
        self.assertEqual([item["reason"] for item in second["residue"]], ["unparsable"])
        self.assertFalse(second.get("reused"), "a truncated receipt cannot stand in for a receipt")


if __name__ == "__main__":
    unittest.main()
