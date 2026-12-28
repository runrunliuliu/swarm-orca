"""M4a usage records: multi-backend exact/partial/unknown parsing and generation sums.

Fixtures are sanitized inline documents — no real transcripts, no host paths, no credentials.
The invariants under test are the frozen M0 contract ones: `tokens` is a validated int or `None`,
`coverage` is only ever `exact`/`partial`/`unknown`, and a missing or unreadable counter is a gap,
never a fabricated `0`.
"""

import json
import tempfile
import unittest
from pathlib import Path

from peer_swarm import summary as summary_module
from peer_swarm import usage


CLAUDE_EXACT = "\n".join([
    json.dumps({"type": "user", "message": {"role": "user", "content": "hi"}}),
    json.dumps({"type": "assistant", "message": {"role": "assistant", "usage": {
        "input_tokens": 10, "output_tokens": 5,
        "cache_read_input_tokens": 3, "cache_creation_input_tokens": 2}}}),
    json.dumps({"type": "assistant", "message": {"role": "assistant", "usage": {
        "input_tokens": 7, "output_tokens": 4,
        "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}}}),
]) + "\n"

CODEX_ROLLOUT = "\n".join([
    json.dumps({"timestamp": "2026-01-01T00:00:00+00:00", "type": "session_meta",
                "payload": {"id": "sess-1", "source": "cli"}}),
    json.dumps({"timestamp": "2026-01-01T00:00:01+00:00", "type": "event_msg",
                "payload": {"type": "token_count", "info": {
                    "total_token_usage": {"input_tokens": 100, "output_tokens": 50},
                    "last_token_usage": {"input_tokens": 100, "output_tokens": 50}}}}),
    json.dumps({"timestamp": "2026-01-01T00:00:02+00:00", "type": "event_msg",
                "payload": {"type": "token_count", "info": {
                    "total_token_usage": {"input_tokens": 300, "output_tokens": 120},
                    "last_token_usage": {"input_tokens": 200, "output_tokens": 70}}}}),
]) + "\n"

SINCE = "2026-01-01T00:00:00+00:00"
UNTIL = "2026-01-01T01:00:00+00:00"


def write(root, name, text):
    target = Path(root) / name
    target.write_text(text, encoding="utf-8")
    return str(target)


class RecordFixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        # publish_new/file_ref refuse non-canonical paths; /var is a symlink on macOS.
        self.root = str(Path(self.temp.name).resolve())


class ClaudeTranscriptTest(RecordFixture):
    def test_a_clean_transcript_is_exact_with_the_four_counter_sum(self):
        path = write(self.root, "session.jsonl", CLAUDE_EXACT)
        result = usage.session_usage("claude", path)
        self.assertEqual(result["coverage"], "exact")
        self.assertEqual(result["tokens"], 10 + 5 + 3 + 2 + 7 + 4)
        self.assertEqual(result["gaps"], [])
        self.assertTrue(result["source"].startswith("claude-jsonl:sha256:"))

    def test_an_invalid_counter_or_malformed_line_is_partial_not_fatal(self):
        path = write(self.root, "session.jsonl", CLAUDE_EXACT + "not json\n" + json.dumps({
            "type": "assistant", "message": {"usage": {
                "input_tokens": None, "output_tokens": 4}}}) + "\n")
        result = usage.session_usage("claude-code", path)
        self.assertEqual(result["coverage"], "partial")
        self.assertEqual(result["tokens"], 31 + 4)
        self.assertIn("invalid_usage_counter", result["gaps"])
        self.assertIn("malformed_record", result["gaps"])

    def test_a_transcript_without_usage_is_unknown_never_zero(self):
        path = write(self.root, "session.jsonl", json.dumps(
            {"type": "user", "message": {"role": "user", "content": "hi"}}) + "\n")
        result = usage.session_usage("claude", path)
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])
        self.assertIn("no_usage_records", result["gaps"])

    def test_an_assistant_record_with_only_invalid_counters_is_unknown(self):
        path = write(self.root, "session.jsonl", json.dumps({
            "type": "assistant", "message": {"usage": {"input_tokens": None}}}) + "\n")
        result = usage.session_usage("claude", path)
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])
        self.assertIn("invalid_usage_counter", result["gaps"])
        self.assertIn("no_usage_records", result["gaps"])

    def test_an_unreadable_record_is_unknown_with_a_gap(self):
        result = usage.session_usage("claude", str(Path(self.root) / "missing.jsonl"))
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])
        self.assertEqual(result["gaps"], ["usage_record_unreadable"])


class CodexRolloutTest(RecordFixture):
    def test_a_complete_rollout_is_exact_with_the_window_total(self):
        path = write(self.root, "rollout.jsonl", CODEX_ROLLOUT)
        result = usage.session_usage("codex", path, session_id="sess-1",
                                     since=SINCE, until=UNTIL)
        self.assertEqual(result["coverage"], "exact")
        self.assertEqual(result["tokens"], 420)

    def test_a_malformed_record_keeps_the_total_but_marks_partial(self):
        path = write(self.root, "rollout.jsonl", CODEX_ROLLOUT + "garbage\n")
        result = usage.session_usage("codex", path, session_id="sess-1",
                                     since=SINCE, until=UNTIL)
        self.assertEqual(result["coverage"], "partial")
        self.assertEqual(result["tokens"], 420)
        self.assertIn("malformed_record", result["gaps"])

    def test_a_missing_window_or_session_is_unknown_with_a_gap(self):
        path = write(self.root, "rollout.jsonl", CODEX_ROLLOUT)
        result = usage.session_usage("codex", path)
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])
        self.assertEqual(result["gaps"], ["usage_window_unspecified"])
        result = usage.session_usage("codex", path, session_id="other",
                                     since=SINCE, until=UNTIL)
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])


class NormalizedRecordTest(RecordFixture):
    def test_an_explicit_total_and_a_counts_object_both_parse(self):
        explicit = write(self.root, "a.json", json.dumps(
            {"provider": "normalized", "total_tokens": 123, "coverage": "exact"}))
        counts = write(self.root, "b.json", json.dumps(
            {"tokens": {"input_tokens": 10, "output_tokens": 5}}))
        self.assertEqual(usage.session_usage("normalized", explicit)["tokens"], 123)
        counts_result = usage.session_usage("normalized", counts)
        self.assertEqual(counts_result["tokens"], 15)
        self.assertEqual(counts_result["coverage"], "exact")

    def test_a_declared_partial_stays_partial_and_garbage_is_unknown(self):
        path = write(self.root, "c.json", json.dumps(
            {"total_tokens": 9, "coverage": "partial"}))
        self.assertEqual(usage.session_usage("normalized", path)["coverage"], "partial")
        bad = write(self.root, "d.json", "{not json")
        result = usage.session_usage("normalized", bad)
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])

    def test_bool_and_negative_counters_are_not_tokens(self):
        path = write(self.root, "e.json", json.dumps({"total_tokens": True}))
        result = usage.session_usage("normalized", path)
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])


class UnsupportedProviderTest(RecordFixture):
    def test_a_provider_without_a_parser_is_unknown_with_a_named_gap(self):
        path = write(self.root, "session.jsonl", CLAUDE_EXACT)
        for provider in ("devin", "trae", "", None):
            result = usage.session_usage(provider, path)
            self.assertEqual(result["coverage"], "unknown")
            self.assertIsNone(result["tokens"])
            self.assertEqual(result["gaps"], ["usage_provider_not_covered"])


class CaptureRecordPathTest(RecordFixture):
    def test_a_configured_record_publishes_a_receipt_with_real_tokens(self):
        record = write(self.root, "session.jsonl", CLAUDE_EXACT)
        output = Path(self.root) / "peer-00.receipt.json"
        result = usage.capture_pre_release(
            run_id="run-1", dispatch_id="d-1", output_path=output,
            config={"provider": "claude", "usageRecord": record})
        self.assertEqual(result["state"], "recorded")
        self.assertEqual(result["coverage"], "exact")
        self.assertEqual(result["tokens"], 31)
        self.assertFalse(result["final"])
        receipt = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(receipt["kind"], "peer_session_usage_record")
        self.assertEqual(receipt["tokens"], 31)
        self.assertFalse(receipt["final"])
        self.assertEqual(result["receipt"]["path"], str(output))

    def test_an_unsupported_provider_record_is_unknown_not_zero(self):
        record = write(self.root, "session.jsonl", CLAUDE_EXACT)
        output = Path(self.root) / "peer-01.receipt.json"
        result = usage.capture_pre_release(
            run_id="run-1", dispatch_id="d-1", output_path=output,
            config={"provider": "devin", "usageRecord": record})
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])
        self.assertIn("usage_provider_not_covered", result["gaps"])

    def test_no_configured_source_stays_unavailable(self):
        output = Path(self.root) / "peer-02.receipt.json"
        result = usage.capture_pre_release(
            run_id="run-1", dispatch_id="d-1", output_path=output, config={})
        self.assertEqual(result["coverage"], "unknown")
        self.assertIsNone(result["tokens"])
        self.assertEqual(result["gaps"], ["usage_source_unavailable"])
        self.assertFalse(output.exists())


class PreserveTokenReadbackTest(RecordFixture):
    def test_the_preserve_receipt_sample_supplies_tokens_when_verified(self):
        record = write(self.root, "session.jsonl", "{}")
        output = Path(self.root) / "peer-00.receipt.json"

        def fake_preserve(config, run_id, dispatch_id, out, timeout):
            out.write_text(json.dumps({"evidence": {"sample": {"tokens": {
                "input_tokens": 10, "output_tokens": 5, "cache_read_tokens": None,
                "cache_write_tokens": None, "reasoning_tokens": None}}}}),
                encoding="utf-8")
            return ({"coverage": "partial", "state": "preserved_partial",
                     "receipt": {"path": str(out), "sha256": "0" * 64},
                     "gaps": [], "observedAt": "2026-01-01T00:00:00+00:00"}, None)

        result = usage.capture_pre_release(
            run_id="run-1", dispatch_id="d-1", output_path=output,
            config={"binding": "b.json", "bindingSha256": "c" * 64,
                    "runtimeId": "rt-1", "provider": "trae",
                    "usageRecord": record}, preserve=fake_preserve)
        self.assertEqual(result["coverage"], "partial")
        self.assertEqual(result["tokens"], 15)

    def test_unverified_sample_counters_stay_none(self):
        output = Path(self.root) / "peer-00.receipt.json"

        def fake_preserve(config, run_id, dispatch_id, out, timeout):
            out.write_text(json.dumps({"evidence": {"sample": {
                "tokens": {}, "raw_usage": {"counter_semantics": "unverified"}}}}),
                encoding="utf-8")
            return ({"coverage": "partial", "state": "preserved_partial",
                     "receipt": {"path": str(out), "sha256": "0" * 64},
                     "gaps": [], "observedAt": "2026-01-01T00:00:00+00:00"}, None)

        result = usage.capture_pre_release(
            run_id="run-1", dispatch_id="d-1", output_path=output,
            config={"binding": "b.json", "bindingSha256": "c" * 64,
                    "runtimeId": "rt-1", "provider": "trae"}, preserve=fake_preserve)
        self.assertEqual(result["coverage"], "partial")
        self.assertIsNone(result["tokens"])


RECEIPT = {"path": "/evidence/receipt.json", "sha256": "0" * 64}


def row(coverage, tokens, gaps=None):
    return {"final": False, "coverage": coverage, "tokens": tokens,
            "receipt": dict(RECEIPT) if coverage != "unknown" else None,
            "gaps": list(gaps or [])}


class AccumulateTest(unittest.TestCase):
    def test_generations_sum_only_when_every_row_is_exact(self):
        result = usage.accumulate([row("exact", 100), row("exact", 50)])
        self.assertEqual(result["tokens"], 150)
        self.assertEqual(result["coverage"], "exact")

    def test_a_partial_or_unknown_generation_makes_the_sum_a_lower_bound(self):
        self.assertEqual(usage.accumulate(
            [row("exact", 100), row("partial", 50)])["coverage"], "partial")
        result = usage.accumulate([row("exact", 100), row("unknown", None, ["gap"])])
        self.assertEqual(result["tokens"], 100)
        self.assertEqual(result["coverage"], "partial")
        self.assertIn("gap", result["gaps"])

    def test_nothing_known_is_unknown_never_zero_and_bools_are_not_counts(self):
        self.assertEqual(usage.accumulate([])["coverage"], "unknown")
        self.assertIsNone(usage.accumulate([])["tokens"])
        self.assertIsNone(usage.accumulate(
            [{"coverage": "exact", "tokens": True, "receipt": RECEIPT}])["tokens"])
        self.assertEqual(usage.accumulate(
            [{"coverage": "exact", "tokens": True, "receipt": RECEIPT}])["coverage"],
            "unknown")

    def test_exact_requires_a_valid_token_count_on_every_row(self):
        result = usage.accumulate([
            {"coverage": "exact", "tokens": 100, "receipt": RECEIPT},
            {"coverage": "exact", "tokens": None, "receipt": RECEIPT}])
        self.assertEqual(result["tokens"], 100)
        self.assertEqual(result["coverage"], "partial")


class SummaryTest(RecordFixture):
    def document(self, usage_block):
        return {
            "schemaVersion": 1, "kind": "peer_trial_summary", "trialId": "trial-1",
            "launchId": "launch-1", "planSha256": "f" * 64, "state": "released",
            "resolved": {"peers": 1, "runs": 1, "worktrees": 1, "workerLimit": 1,
                         "controllerLimit": 1},
            "startedAt": "2026-01-01T00:00:00+00:00",
            "finishedAt": "2026-01-01T00:01:00+00:00",
            "isolationTier": "tier1-cooperative",
            "members": [{"memberId": "peer-1", "runId": "run-1", "dispatchId": "d-1",
                         "dispatchState": "stopped",
                         "usage": {"coverage": "unknown"},
                         "release": {"state": "released"}}],
            "termination": {"reason": "unknown", "slots": {}},
            "gaps": [], "usage": usage_block,
            "archive": {"state": "pending"},
        }

    def test_a_single_record_propagates_a_receipted_token_count(self):
        block = usage.summary({"peer-1": row("exact", 42)})
        member = block["members"]["peer-1"]
        self.assertEqual(member["tokens"], 42)
        self.assertEqual(member["coverage"], "exact")
        summary_module.validate(self.document(block))

    def test_a_number_without_a_receipt_is_still_refused_downstream(self):
        block = usage.summary({"peer-1": {
            "final": False, "coverage": "exact", "tokens": 42, "receipt": None,
            "gaps": []}})
        self.assertIsNone(block["members"]["peer-1"]["tokens"])
        self.assertEqual(block["members"]["peer-1"]["coverage"], "unknown")

    def test_generation_lists_accumulate_and_keep_receipt_evidence(self):
        block = usage.summary({"peer-1": [row("exact", 40), row("partial", 10, ["g"])]})
        member = block["members"]["peer-1"]
        self.assertEqual(member["tokens"], 50)
        self.assertEqual(member["coverage"], "partial")
        self.assertEqual(len(member["receipt"]), 2)
        summary_module.validate(self.document(block))

    def test_all_unknown_generations_stay_null_and_named(self):
        block = usage.summary({"peer-1": [row("unknown", None, ["usage_source_unavailable"])]})
        member = block["members"]["peer-1"]
        self.assertIsNone(member["tokens"])
        self.assertEqual(member["coverage"], "unknown")
        self.assertEqual(block["unknownMembers"], ["peer-1"])
        summary_module.validate(self.document(block))

    def test_an_unreceipted_generation_is_never_summed(self):
        block = usage.summary({"peer-1": [
            {"final": False, "coverage": "exact", "tokens": 50, "receipt": None,
             "gaps": []}]})
        member = block["members"]["peer-1"]
        self.assertIsNone(member["tokens"])
        self.assertEqual(member["coverage"], "unknown")
        self.assertEqual(block["unknownMembers"], ["peer-1"])
        summary_module.validate(self.document(block))


if __name__ == "__main__":
    unittest.main()
