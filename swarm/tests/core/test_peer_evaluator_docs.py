"""Pin the public evaluator contract, example config and non-claims to their documents.

The failure this guards: the implementation drifts away from the published contract (a refusal code
disappears, the example config stops validating, the isolation tier is described as a sandbox, or
private deployment values leak into a public file). Documents are read by path, so deleting a
marker fails here rather than leaving a silent gap.
"""

import json
from pathlib import Path
import re
import unittest

from peer_swarm import config as config_module
from peer_swarm.adapters.mls_bench import MlsBenchAdapter

SWARM = Path(__file__).resolve().parents[2]

PROTOCOL_DOC = SWARM / "docs" / "peer-swarm" / "evaluator.md"
ADAPTER_DOC = SWARM / "docs" / "peer-swarm" / "mls-bench-adapter.md"
EXAMPLE = SWARM / "examples" / "peer-evaluator-config.example.json"

# Every public refusal code the protocol documents; a renamed code must update the table.
ERROR_CODES = (
    "evaluator_schema_unsupported",
    "evaluator_request_invalid",
    "evaluator_config_invalid",
    "evaluator_config_missing_field",
    "evaluator_config_unknown_field",
    "evaluator_trial_unknown",
    "evaluator_trial_conflict",
    "evaluator_member_mismatch",
    "evaluator_submission_conflict",
    "evaluator_candidate_hash_mismatch",
    "evaluator_candidate_path_unsafe",
    "evaluator_candidate_raced",
    "evaluator_edit_outside_surface",
    "evaluator_member_limit",
    "evaluator_queue_full",
    "evaluator_queue_duplicate",
    "evaluator_baseline_invalid",
    "evaluator_baseline_unsafe",
    "evaluator_cutoff_reached",
    "evaluator_result_pending",
    "evaluator_selection_frozen",
    "evaluator_isolation_tier_unsupported",
    "evaluator_store_corrupt",
    "evaluator_adapter_config_invalid",
)

# The claims that keep the document honest: cooperative isolation, affinity instead of exclusive
# cores, Tier 2 refused, hidden scores after a frozen selection, late results ineligible, and the
# D/I/L split with I and L NOT_RUN.
BOUNDARY_MARKERS = (
    "cooperative same-UID",
    "not exclusive physical-core",
    "`tier2-enforced`",
    "refused",
    "freeze_selection",
    "selectionChanged",
    "finished_after_cutoff",
    "`NOT_RUN`",
)

ADAPTER_MARKERS = (
    "`throughput-v1`",
    "`speedup-v1`",
    "baseline",
    "allowedLineRanges",
    "absolute path",
    "benchmark version",
)


class PublicEvaluatorDocsTests(unittest.TestCase):
    def test_protocol_document_pins_codes_and_boundaries(self):
        text = PROTOCOL_DOC.read_text(encoding="utf-8")
        for code in ERROR_CODES:
            self.assertIn(code, text)
        # Derive the set from the source, so a newly raised code that the table omits fails here
        # instead of drifting silently. `refuse("evaluator_...")` is a refusal code; reason strings
        # such as `evaluator_restarted` are not matched because they are not `refuse` arguments.
        raised = set()
        pattern = re.compile(r'refuse\(\s*"(evaluator_[a-z_]+)"')
        for source in (SWARM / "peer_swarm").rglob("*.py"):
            raised.update(pattern.findall(source.read_text(encoding="utf-8")))
        self.assertEqual(sorted(code for code in raised if code not in text), [])
        for marker in BOUNDARY_MARKERS:
            self.assertIn(marker, text)
        self.assertIn("Protocol version | `1`", text)
        self.assertIn("baseline", text.lower())

    def test_adapter_document_states_ownership_and_formulas(self):
        text = ADAPTER_DOC.read_text(encoding="utf-8")
        for marker in ADAPTER_MARKERS:
            self.assertIn(marker, text)
        self.assertIn("never a shell string", text)
        self.assertIn("no calibration was run", text.lower())

    def test_public_files_carry_no_private_deployment_material(self):
        for path in (PROTOCOL_DOC, ADAPTER_DOC, EXAMPLE):
            text = path.read_text(encoding="utf-8")
            self.assertNotIn("/mnt/", text)
            self.assertNotIn("mlxlab", text)
            self.assertNotIn("/home/", text)
            self.assertNotIn("conda activate", text)

    def test_example_config_validates_for_the_core_and_the_adapter(self):
        value = json.loads(EXAMPLE.read_text(encoding="utf-8"))
        normalized = config_module.validate(value)
        self.assertEqual(normalized["score"]["direction"], "maximize")
        self.assertEqual(normalized["isolation"]["tier"], "tier1-cooperative")
        self.assertRegex(config_module.config_hash(value), r"^[a-f0-9]{64}$")
        adapter = MlsBenchAdapter(normalized["adapterConfig"])
        self.assertEqual(adapter.formula, "throughput-v1")
        self.assertEqual(adapter.direction, "maximize")
        surface = adapter.edit_surface(
            [{"path": "eplb/custom_eplb.py", "sha256": "0" * 64, "size": 1}])
        self.assertEqual(surface["allowedLineRanges"]["eplb/custom_eplb.py"], [[62, 209]])

    def test_tier2_is_refused_rather_than_configured(self):
        value = json.loads(EXAMPLE.read_text(encoding="utf-8"))
        value["isolation"] = {"tier": "tier2-enforced"}
        with self.assertRaises(Exception) as caught:
            config_module.validate(value)
        self.assertEqual(getattr(caught.exception, "code", None),
                         "evaluator_isolation_tier_unsupported")


if __name__ == "__main__":
    unittest.main()
