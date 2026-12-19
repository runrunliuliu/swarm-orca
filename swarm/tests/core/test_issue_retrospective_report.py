"""Report contract: copied numbers, resolving evidence, and a skill that cannot apply itself.

The validator exists because the report is written by a model. Everything checkable mechanically is
checked here; what cannot be checked (is the root cause right?) is out of scope on purpose.
"""

import contextlib
import hashlib
import io
import json
import tempfile
import unittest
from pathlib import Path

import issue_retrospective_report as reports

SKILL = Path(__file__).resolve().parents[2] / "skills" / "issue-retrospective"

MARKDOWN = """# Retrospective

## 1. Outcome
- Worktree: /scratch/wt
- Delivered.

## 2. Completeness
- Verdict: complete. This report is read-only.

## 3. Metrics
- 1 session, 1 turn.

## 4. Findings
No findings — the facts supported none.

## 5. Gaps
- none

## 6. Not applied
- Nothing was applied.
"""


def line_sha(lines, count):
    digest = hashlib.sha256()
    for index, line in enumerate(lines, 1):
        if index > count:
            break
        digest.update(line)
        digest.update(b"\n")
    return digest.hexdigest()


class ReportCase(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name)
        self.transcript = self.base / "session.jsonl"
        self.transcript.write_text('{"a": 1}\n{"b": 2}\n{"c": 3}\n', encoding="utf-8")
        self.lines = self.transcript.read_bytes().splitlines()
        self.facts = {
            "schema_version": 1,
            "issue": "#123",
            "worktree": "/scratch/wt",
            "completeness": {"verdict": "complete", "gaps": [], "excluded_sessions": []},
            "summary_metrics": {"sessions_count": 1, "total_turns": 1,
                                "canonical_tool_calls": {"read": 2, "edit": 1},
                                "agents_involved": ["pi"]},
            "token_usage_groups": [{"agent": "pi", "contract": "pi-transcript-v3", "known": True,
                                    "counter_semantics": "per_response_delta", "total_tokens": 125,
                                    "sessions": 1, "cost_known": False}],
            "sessions": [{"agent": "pi", "session_id": "S1", "path": str(self.transcript),
                          "sha256": line_sha(self.lines, 3), "thread_source": "user"}],
        }
        self.report = {
            "schema_version": 1,
            "issue": "#123",
            "generated_at": "2026-11-30T06:00:00Z",
            "facts": {"path": "issue-facts.json", "sha256": "0" * 64},
            "completeness": {"verdict": "complete", "gaps": []},
            "summary_metrics": {"sessions_count": 1, "total_turns": 1,
                                "canonical_tool_calls": {"read": 2, "edit": 1}},
            "token_usage_groups": self.facts["token_usage_groups"],
            "findings": [],
            "not_applied": True,
        }

    def finding(self, **overrides):
        finding = {
            "id": "F-01",
            "dimension": "system_defect",
            "category": "protocol_friction",
            "severity": "high",
            "title": "bare sync stalls the archive check",
            "root_cause": "the brief asked for a read-back check without forbidding a global sync",
            "evidence_pointers": [{"agent": "pi", "session_id": "S1",
                                   "path": str(self.transcript), "sha256": line_sha(self.lines, 3),
                                   "line_start": 2, "line_end": 2,
                                   "prefix_sha256": line_sha(self.lines, 2)}],
            "measured_waste": {"turns": 1, "wall_seconds": 30},
            "proposal": {"target_path": "swarm/AGENTS.md",
                         "change_summary": "say read-back is read-only",
                         "verification_metric": "bare sync calls: 0"},
        }
        finding.update(overrides)
        return finding

    def errors(self, report=None, facts=None):
        return [item["code"] for item in reports.validate(
            facts or self.facts, report or self.report, transcript_reader=lambda path: self.lines)]

    def untimed_waste(self, kind):
        impact = {
            "coverage": "every tool result is missing its exit code, so consecutive_tool_error "
                        "can never fire on this trace",
            "authority": "the delivery session ran `gh pr merge` and `gh issue close` with no "
                         "authorisation record in the facts or the briefs",
        }[kind]
        return {"kind": kind, "impact": impact,
                "basis": "method.md §4: rated by what it disables / changes, not by seconds"}


class EnvelopeTests(ReportCase):
    def test_valid_report_has_no_errors(self):
        self.assertEqual(self.errors(), [])

    def test_report_must_not_claim_it_applied_anything(self):
        report = dict(self.report, not_applied=False)
        self.assertIn("not_applied", self.errors(report))

    def test_forbidden_fields_are_refused(self):
        report = dict(self.report, commits=["abc"])
        self.assertIn("forbidden_field", self.errors(report))

    def test_facts_provenance_is_required(self):
        report = {key: value for key, value in self.report.items() if key != "facts"}
        self.assertIn("facts_missing", self.errors(report))

    def test_facts_sha_must_look_like_a_digest(self):
        report = dict(self.report, facts={"path": "issue-facts.json", "sha256": "abc"})
        self.assertIn("facts_sha_format", self.errors(report))

    def test_report_issue_must_match_the_facts(self):
        self.assertIn("issue_mismatch", self.errors(dict(self.report, issue="#999")))

    def test_issue_spelling_may_differ(self):
        facts = dict(self.facts, issue="89")
        self.assertEqual(self.errors(dict(self.report, issue="#89"), facts), [])
        self.assertEqual(self.errors(dict(self.report, issue="acme/repo#89"), facts), [])

    def test_same_number_in_another_repository_is_not_the_same_issue(self):
        facts = dict(self.facts, issue="acme/repo#89")
        self.assertIn("issue_mismatch", self.errors(dict(self.report, issue="other/repo#89"), facts))

    def test_unavailable_facts_cannot_produce_a_report(self):
        facts = dict(self.facts, completeness={"verdict": "unavailable", "gaps": [],
                                               "excluded_sessions": []})
        report = dict(self.report, completeness={"verdict": "unavailable", "gaps": []})
        self.assertIn("unavailable_verdict", self.errors(report, facts))

    def test_schema_version_is_checked(self):
        self.assertIn("schema_version", self.errors(dict(self.report, schema_version=2)))

    def test_offset_timestamps_are_valid(self):
        self.assertEqual(self.errors(dict(self.report, generated_at="2026-11-30T06:00:00+00:00")), [])

    def test_impossible_timestamps_are_refused(self):
        self.assertIn("generated_at_format",
                      self.errors(dict(self.report, generated_at="2026-13-99T00:00:00Z")))



class CopiedNumberTests(ReportCase):
    def test_a_softened_verdict_is_refused(self):
        facts = dict(self.facts, completeness={"verdict": "partial", "gaps": [{"kind": "malformed_line"}],
                                               "excluded_sessions": []})
        self.assertIn("verdict_mismatch", self.errors(facts=facts))

    def test_partial_verdict_must_copy_the_gaps(self):
        facts = dict(self.facts, completeness={"verdict": "partial", "gaps": [{"kind": "open_turn"}],
                                               "excluded_sessions": []})
        report = dict(self.report, completeness={"verdict": "partial", "gaps": []})
        self.assertIn("gaps_mismatch", self.errors(report, facts))

    def test_a_remembered_metric_is_refused(self):
        report = dict(self.report, summary_metrics={"sessions_count": 3, "total_turns": 1,
                                                    "canonical_tool_calls": {"read": 2, "edit": 1}})
        self.assertIn("metric_mismatch", self.errors(report))

    def test_token_groups_must_be_copied(self):
        report = dict(self.report, token_usage_groups=[{"agent": "pi", "known": True, "total_tokens": 800000}])
        self.assertIn("tokens_mismatch", self.errors(report))

    def test_token_groups_may_not_be_omitted(self):
        report = {key: value for key, value in self.report.items() if key != "token_usage_groups"}
        self.assertIn("tokens_missing", self.errors(report))

    def test_gaps_must_be_copied_not_just_counted(self):
        facts = dict(self.facts, completeness={"verdict": "partial",
                                               "gaps": [{"kind": "malformed_line", "line": 3}],
                                               "excluded_sessions": []})
        report = dict(self.report, completeness={"verdict": "partial",
                                                 "gaps": [{"kind": "open_turn", "line": 3}]})
        self.assertIn("gaps_mismatch", self.errors(report, facts))


class FindingTests(ReportCase):
    def test_v1_markdown_proposal_without_swm_fields_still_passes(self):
        self.assertEqual(self.errors(dict(self.report, findings=[self.finding()])), [])

    def test_swm_proposal_accepts_applicable_compression_checks(self):
        reason = {"why_not_lower_layer": "Explains a judgment that depends on context"}
        cases = (
            {"target_path": "map.json", "swm_action": "map_patch", "compression_check": {}},
            {"swm_action": "knowledge_delta", "compression_check": reason},
            {"swm_action": "code_fix", "change_summary": "delete: obsolete standalone document"},
            {"compression_check": reason},
            {"target_path": "check.py", "swm_action": "skill_compile",
             "compression_check": {"replaces_paths": ["swarm/AGENTS.md"]}},
            {"target_path": "check.py", "swm_action": "guardrail_promote",
             "compression_check": {"replaces_paths": ["none:The rule is new"]}},
        )
        for update in cases:
            with self.subTest(update=update):
                finding = self.finding()
                finding["proposal"].update(update)
                self.assertEqual(self.errors(dict(self.report, findings=[finding])), [])

    def test_swm_proposal_rejects_invalid_compression_claims(self):
        reason = {"why_not_lower_layer": "Requires judgment"}
        cases = [
            ("proposal_swm_action", {"swm_action": "append_notes", "compression_check": reason}),
            ("proposal_swm_action", {"swm_action": None, "compression_check": reason}),
            ("proposal_compression_check", {"compression_check": None}),
            ("proposal_compression_check", {"compression_check": dict(reason, auto_apply=True)}),
            ("proposal_why_not_lower_layer", {"compression_check": {}}),
            ("proposal_why_not_lower_layer", {"swm_action": "code_fix", "change_summary": "delete: "}),
            ("proposal_why_not_lower_layer", {"swm_action": "code_fix",
                                             "change_summary": "Delete old examples and add a rule"}),
            ("proposal_why_not_lower_layer", {"target_path": "guide.txt", "swm_action": "knowledge_delta"}),
            ("proposal_why_not_lower_layer", {"swm_action": "knowledge_delta",
                                             "change_summary": "delete: obsolete guide"}),
            ("proposal_why_not_lower_layer", {"compression_check": {"why_not_lower_layer": " "}}),
            ("proposal_replaces_paths", {"swm_action": "skill_compile", "compression_check": reason}),
            ("proposal_replaces_paths", {"swm_action": "guardrail_promote",
                                         "compression_check": dict(reason, replaces_paths=[])}),
        ]
        cases += [
            ("proposal_replaces_paths", {"compression_check": dict(reason, replaces_paths=paths)})
            for paths in ("doc.md", [None], ["/doc.md"], ["../doc.md"], ["none: "],
                          ["none:no old docs", "doc.md"])
        ]
        for code, update in cases:
            with self.subTest(update=update):
                finding = self.finding()
                finding["proposal"].update(update)
                self.assertEqual(self.errors(dict(self.report, findings=[finding])), [code])

    def test_skill_json_example_proposal_passes_the_validator(self):
        skill = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        example = json.loads(skill.split("```json\n", 1)[1].split("```", 1)[0])
        proposal = example["findings"][0]["proposal"]
        self.assertTrue({"swm_action", "compression_check"} <= proposal.keys())
        self.assertEqual(self.errors(dict(self.report, findings=[self.finding(proposal=proposal)])), [])

    def test_finding_needs_a_title_and_a_root_cause(self):
        codes = self.errors(dict(self.report, findings=[self.finding(root_cause="")]))
        self.assertIn("finding_text", codes)

    def test_finding_without_evidence_is_refused(self):
        report = dict(self.report, findings=[self.finding(evidence_pointers=[])])
        self.assertIn("evidence_missing", self.errors(report))

    def test_pointer_must_resolve_to_a_facts_session(self):
        bad = self.finding()
        bad["evidence_pointers"][0]["session_id"] = "other"
        self.assertIn("pointer_unresolved", self.errors(dict(self.report, findings=[bad])))

    def test_pointer_sha_must_match_the_facts(self):
        bad = self.finding()
        bad["evidence_pointers"][0]["sha256"] = "f" * 64
        self.assertIn("pointer_sha", self.errors(dict(self.report, findings=[bad])))

    def test_prefix_hash_is_required(self):
        bad = self.finding()
        bad["evidence_pointers"][0].pop("prefix_sha256")
        self.assertIn("pointer_prefix_format", self.errors(dict(self.report, findings=[bad])))

    def test_line_end_beyond_the_file_is_refused(self):
        bad = self.finding()
        bad["evidence_pointers"][0]["line_end"] = 99
        self.assertIn("pointer_range", self.errors(dict(self.report, findings=[bad])))

    def test_trailing_newline_does_not_add_a_phantom_line(self):
        # The fixture file ends with a newline: 3 lines, so line 4 must be out of range.
        self.assertEqual(len(reports.read_transcript(str(self.transcript))), 3)
        bad = self.finding()
        bad["evidence_pointers"][0]["line_end"] = 4
        self.assertIn("pointer_range", self.errors(dict(self.report, findings=[bad])))

    def test_unreadable_transcript_is_an_error_not_a_crash(self):
        bad = self.finding()
        bad["evidence_pointers"][0]["path"] = str(self.base / "gone.jsonl")
        self.facts["sessions"][0]["path"] = str(self.base / "gone.jsonl")
        errors = reports.validate(self.facts, dict(self.report, findings=[bad]),
                                  transcript_reader=reports.read_transcript)
        self.assertIn("pointer_unreadable", [item["code"] for item in errors])

    def test_symlinked_transcript_is_refused(self):
        link = self.base / "link.jsonl"
        link.symlink_to(self.transcript)
        with self.assertRaises(OSError):
            reports.read_transcript(str(link))

    def test_pointer_prefix_is_recomputed_from_the_file(self):
        bad = self.finding()
        bad["evidence_pointers"][0]["prefix_sha256"] = "f" * 64
        self.assertIn("pointer_prefix", self.errors(dict(self.report, findings=[bad])))

    def test_category_must_belong_to_its_dimension(self):
        bad = self.finding(dimension="system_defect", category="over_swarmed")
        self.assertIn("finding_pair", self.errors(dict(self.report, findings=[bad])))

    def test_non_finite_waste_is_refused(self):
        bad = self.finding(measured_waste={"turns": float("nan"), "wall_seconds": float("inf")})
        codes = self.errors(dict(self.report, findings=[bad]))
        self.assertEqual(codes.count("waste_value"), 2)

    def test_waste_and_proposal_are_mandatory(self):
        codes = self.errors(dict(self.report, findings=[self.finding(measured_waste=None)]))
        self.assertIn("waste_missing", codes)
        bad = self.finding()
        bad["proposal"]["verification_metric"] = "make it faster"
        self.assertIn("proposal_metric_not_countable",
                      self.errors(dict(self.report, findings=[bad])))

    def test_absolute_target_path_is_refused(self):
        bad = self.finding()
        bad["proposal"]["target_path"] = "/etc/passwd"
        self.assertIn("proposal_target", self.errors(dict(self.report, findings=[bad])))

    def test_authority_is_its_own_dimension(self):
        finding = self.finding(dimension="authority_provenance", category="unauthorized_action")
        self.assertEqual(self.errors(dict(self.report, findings=[finding])), [])
        wrong = self.finding(dimension="verification", category="unauthorized_action")
        self.assertIn("finding_pair", self.errors(dict(self.report, findings=[wrong])))

    def test_waste_source_must_be_declared_honestly(self):
        bad = self.finding(measured_waste={"turns": 1, "wall_seconds": 3, "source": "guess"})
        self.assertIn("waste_source", self.errors(dict(self.report, findings=[bad])))
        no_basis = self.finding(measured_waste={"turns": 1, "wall_seconds": 3, "source": "slice"})
        self.assertIn("waste_basis", self.errors(dict(self.report, findings=[no_basis])))
        ok = self.finding(measured_waste={"turns": 1, "wall_seconds": 3, "source": "slice",
                                          "basis": "difference between the two record timestamps"})
        self.assertEqual(self.errors(dict(self.report, findings=[ok])), [])

    def test_a_coverage_defect_needs_no_seconds(self):
        # The rules it blinds emit nothing, so there is no slice time to point at: the cost is the
        # impact sentence. This is the shape #92's M3 run could not file.
        finding = self.finding(dimension="system_defect", category="observability_gap",
                               measured_waste=self.untimed_waste("coverage"))
        self.assertEqual(self.errors(dict(self.report, findings=[finding])), [])

    def test_an_unauthorised_action_needs_no_seconds(self):
        finding = self.finding(dimension="authority_provenance", category="unauthorized_action",
                               measured_waste=self.untimed_waste("authority"))
        self.assertEqual(self.errors(dict(self.report, findings=[finding])), [])

    def test_untimed_waste_still_needs_an_impact(self):
        for bad in (None, "", "   "):
            waste = self.untimed_waste("coverage")
            if bad is None:
                waste.pop("impact")
            else:
                waste["impact"] = bad
            finding = self.finding(dimension="system_defect", category="observability_gap",
                                   measured_waste=waste)
            self.assertIn("waste_impact", self.errors(dict(self.report, findings=[finding])), repr(bad))
        no_basis = self.untimed_waste("authority")
        no_basis.pop("basis")
        finding = self.finding(dimension="authority_provenance", category="unauthorized_action",
                               measured_waste=no_basis)
        self.assertIn("waste_basis", self.errors(dict(self.report, findings=[finding])))

    def test_untimed_waste_kind_must_match_the_dimension(self):
        # A coverage defect filed under authority_provenance would be routed to the wrong owner.
        coverage_on_authority = self.finding(dimension="authority_provenance",
                                             category="unauthorized_action",
                                             measured_waste=self.untimed_waste("coverage"))
        self.assertIn("waste_kind_mismatch",
                      self.errors(dict(self.report, findings=[coverage_on_authority])))
        authority_on_verification = self.finding(dimension="verification",
                                                 category="redundant_verification",
                                                 measured_waste=self.untimed_waste("authority"))
        self.assertIn("waste_kind_mismatch",
                      self.errors(dict(self.report, findings=[authority_on_verification])))
        unknown = self.finding(measured_waste=dict(self.untimed_waste("coverage"), kind="vibes"))
        self.assertIn("waste_kind", self.errors(dict(self.report, findings=[unknown])))

    def test_untimed_waste_may_not_also_carry_seconds_or_a_source(self):
        # `0` is the number that would look like a measurement nobody made, so both a real second
        # count and a zero are refused, and `source` only describes timed numbers.
        for seconds in ({"turns": 0, "wall_seconds": 0}, {"turns": 1, "wall_seconds": 30}):
            finding = self.finding(dimension="system_defect", category="observability_gap",
                                   measured_waste=dict(self.untimed_waste("coverage"), **seconds))
            codes = self.errors(dict(self.report, findings=[finding]))
            self.assertEqual(codes.count("waste_mixed"), 2, seconds)
        sourced = self.finding(dimension="system_defect", category="observability_gap",
                               measured_waste=dict(self.untimed_waste("coverage"), source="facts"))
        self.assertIn("waste_source", self.errors(dict(self.report, findings=[sourced])))
        nulled = self.finding(dimension="system_defect", category="observability_gap",
                              measured_waste=dict(self.untimed_waste("coverage"),
                                                  turns=None, wall_seconds=None))
        self.assertEqual(self.errors(dict(self.report, findings=[nulled])), [])

    def test_a_timed_finding_still_owes_both_numbers(self):
        self.assertIn("waste_value", self.errors(dict(self.report, findings=[self.finding(
            measured_waste={"turns": 1})])))

    def test_redundant_verification_is_its_own_category(self):
        finding = self.finding(dimension="verification", category="redundant_verification")
        self.assertEqual(self.errors(dict(self.report, findings=[finding])), [])

    def test_verification_dimension_does_not_take_a_search_category(self):
        bad = self.finding(dimension="verification", category="blind_search")
        self.assertIn("finding_pair", self.errors(dict(self.report, findings=[bad])))

    def test_closed_vocabularies(self):
        codes = self.errors(dict(self.report, findings=[self.finding(category="vibes")]))
        self.assertIn("finding_category", codes)

    def test_duplicate_ids_are_refused(self):
        codes = self.errors(dict(self.report, findings=[self.finding(), self.finding()]))
        self.assertIn("finding_id_duplicate", codes)


class MarkdownTests(unittest.TestCase):
    def test_template_has_every_required_section(self):
        template = (SKILL / "report-template.md").read_text(encoding="utf-8")
        for section in reports.REQUIRED_SECTIONS:
            self.assertIn(section, template, section)

    def test_missing_section_is_reported(self):
        broken = MARKDOWN.replace("## 5. Gaps\n- none\n", "")
        self.assertIn("markdown_section", [item["code"] for item in reports.validate_markdown(broken)])

    def test_worktree_must_be_named(self):
        codes = [item["code"] for item in reports.validate_markdown(MARKDOWN, worktree="/other/wt")]
        self.assertIn("markdown_worktree", codes)

    def test_no_findings_marker_cannot_contradict_the_report(self):
        codes = [item["code"] for item in reports.validate_markdown(MARKDOWN, has_findings=True)]
        self.assertIn("markdown_findings_conflict", codes)

    def test_a_finding_may_quote_the_no_findings_phrase(self):
        text = MARKDOWN.replace(
            "No findings — the facts supported none.",
            "### F-01 — rule\n- The skill says \"No findings\" when there are none.")
        codes = [item["code"] for item in reports.validate_markdown(text, has_findings=True)]
        self.assertNotIn("markdown_findings_conflict", codes)

    def test_worktree_with_a_trailing_slash_still_matches(self):
        codes = [item["code"] for item in reports.validate_markdown(MARKDOWN, worktree="/scratch/wt/")]
        self.assertNotIn("markdown_worktree", codes)

    def test_read_only_statement_is_required(self):
        broken = MARKDOWN.replace("This report is read-only.", "Nothing here.")
        self.assertIn("markdown_readonly", [item["code"] for item in reports.validate_markdown(broken)])



class SkillContractTests(unittest.TestCase):
    def test_front_matter_names_the_skill(self):
        text = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        self.assertTrue(text.startswith("---\nname: issue-retrospective\n"))
        self.assertIn("Never edits code, never files issues", text)

    def test_skill_states_the_read_only_and_no_auto_apply_rules(self):
        text = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        for phrase in ("Read-only.", "No auto-apply.", "Facts are copied", "Unknowns stay unknown"):
            self.assertIn(phrase, text)
        for phrase in ("do not stage, commit, push", "do not create or close issues",
                       "do not run `orca worktree archive`"):
            self.assertIn(phrase, text)  # named as forbidden, not as a step

    def test_skill_points_at_the_validator(self):
        text = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("issue_retrospective_report.py", text)
        self.assertIn("--facts", text)

    def test_method_covers_authority_metadata_scan_and_waste_source(self):
        method = (SKILL / "method.md").read_text(encoding="utf-8")
        self.assertIn("### 2.10 授权与交接来源", method)
        self.assertIn("什么算切片", method)
        self.assertIn("source: \"slice\"", method)
        self.assertIn("覆盖型缺陷", method)

    def test_method_and_template_define_the_untimed_waste_form(self):
        # The method may allow a cost that is not time only because the validator understands it;
        # documenting one without the other is how this bug appeared.
        method = (SKILL / "method.md").read_text(encoding="utf-8")
        self.assertIn('kind: "coverage"', method)
        self.assertIn('kind: "authority"', method)
        self.assertIn("不得写 `0`", method)
        template = (SKILL / "report-template.md").read_text(encoding="utf-8")
        self.assertIn('kind: "coverage"|"authority"', template)
        for kind, dimension in reports.WASTE_KIND_BY_DIMENSION.items():
            self.assertIn(dimension, reports.CATEGORY_BY_DIMENSION)

    def test_template_leaves_room_for_rejected_candidates(self):
        template = (SKILL / "report-template.md").read_text(encoding="utf-8")
        self.assertIn("### 5.1 Considered and rejected", template)
        self.assertIn("blind_rules", template)

    def test_method_file_covers_the_analysis_not_just_the_format(self):
        method = (SKILL / "method.md").read_text(encoding="utf-8")
        for heading in ("## 1. 五步流程", "## 2. 十维判据", "## 3. 切片阅读规则",
                        "## 4. 影响门槛与停止规则", "## 5. 实例推演", "## 6. 方法盲区"):
            self.assertIn(heading, method, heading)
        for index in range(1, 11):
            self.assertIn(f"### 2.{index} ", method)
        # the two instructions that make it usable on a real trace
        self.assertIn("call_id", method)
        self.assertIn("且", method.split("## 4.")[1].split("## 5.")[0])  # both thresholds, not either

    def test_skill_points_at_the_method(self):
        text = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn("method.md", text)
        self.assertIn("five", text.lower())

    def test_skill_documents_the_whole_json_shape(self):
        # A reader who never saw this repository has to be able to write the file from the skill.
        text = (SKILL / "SKILL.md").read_text(encoding="utf-8")
        for field in ("\"schema_version\"", "\"issue\"", "\"generated_at\"", "\"facts\"",
                      "\"id\"", "\"severity\"", "\"root_cause\"", "\"prefix_sha256\"",
                      "\"verification_metric\"", "\"not_applied\"", "\"kind\"", "\"impact\""):
            self.assertIn(field, text, field)


class CliTests(ReportCase):
    def write(self, name, payload):
        path = self.base / name
        path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        return path

    def write_markdown(self, text=MARKDOWN):
        path = self.base / "report.md"
        path.write_text(text, encoding="utf-8")
        return path

    def run_cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = reports.main(list(args))
        return code, out.getvalue()

    def test_cli_accepts_a_valid_pair(self):
        facts = self.write("facts.json", self.facts)
        self.report["facts"]["sha256"] = reports.file_sha256(str(facts))
        report = self.write("report.json", self.report)
        markdown = self.base / "report.md"
        markdown.write_text(MARKDOWN, encoding="utf-8")
        code, out = self.run_cli("--facts", str(facts), "--report", str(report),
                                 "--markdown", str(markdown))
        self.assertEqual(code, 0, out)

    def test_cli_rejects_a_report_bound_to_other_facts(self):
        facts = self.write("facts.json", self.facts)
        report = self.write("report.json", self.report)  # sha stays "0"*64
        code, out = self.run_cli("--facts", str(facts), "--report", str(report),
                                 "--markdown", str(self.write_markdown()))
        self.assertEqual(code, 1)
        self.assertIn("facts_sha", out)

    def test_cli_requires_an_explicit_no_findings_statement(self):
        facts = self.write("facts.json", self.facts)
        self.report["facts"]["sha256"] = reports.file_sha256(str(facts))
        report = self.write("report.json", self.report)
        markdown = self.base / "report.md"
        markdown.write_text(MARKDOWN.replace("No findings — the facts supported none.", ""),
                            encoding="utf-8")
        code, out = self.run_cli("--facts", str(facts), "--report", str(report),
                                 "--markdown", str(markdown))
        self.assertEqual(code, 1)
        self.assertIn("markdown_no_findings", out)

    def test_cli_usage_error_for_missing_files(self):
        code, _ = self.run_cli("--facts", str(self.base / "nope.json"),
                               "--report", str(self.base / "nope2.json"),
                               "--markdown", str(self.base / "nope3.md"))
        self.assertEqual(code, 2)

    def test_cli_requires_the_markdown_half(self):
        facts = self.write("facts.json", self.facts)
        report = self.write("report.json", self.report)
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                reports.main(["--facts", str(facts), "--report", str(report)])


if __name__ == "__main__":
    unittest.main()
