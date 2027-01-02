"""Council-v1 through the strict TUI domain dispatch on real checkpoint code.

The fixture reuses the shared Trae/TUI continuation harness and the council
replay record set, re-rooted so materials pins are built dynamically under the
fixture workspace and evidence under the observation roots. No native identity,
execution or network is involved; every receipt is recomputed by council.check.
"""

import copy
from datetime import timedelta
import os
from pathlib import Path
import unittest
from unittest.mock import patch

from coordinator_domain import (checkpoint_projection, selection,
                                validate_domain, validate_startup_binding)
from coordinator_io import canonical, digest, now, parse, pinned, read_json, timestamp
from coordinator_startup import identity, validate as startup_validate
from coordinator_tui_continue import apply_review_clear, validate_config
from coordinator_tui_prepare import prepare
from coordinator_tui_scheduler import schedule
from coordinator_tui_turn_end import turn_end
import council
import operator_monitor as monitor
import coordinator.test_coordinator_tui_continue as continuation
import operators.test_operator_monitor as monitoring
import core.test_council as council_tests


class TuiCouncilCase(council_tests.CouncilCase):
    """CouncilCase re-rooted into the shared TUI fixture's real directories."""

    def __init__(self, f, scenario="insufficient", **policy):
        self.tmp = Path(f.t.f.bootstrap).resolve()
        self.workspace = Path(f.c["workspace"]["path"])
        self.repo = self.workspace
        self.evidence = self.tmp / "council-evidence"
        for directory in (self.workspace, self.repo, self.evidence):
            directory.mkdir(parents=True, exist_ok=True)
        self.refs = {}
        self.fixture = f
        policy.setdefault("deadline", f.config["deadline"])
        self.spec = self._spec(scenario, policy)
        self.materialize()
        self._rebind_actor_reads()

    def _rebind_actor_reads(self):
        """Startup contracts name participants by identity dict, not prose."""
        f = self.fixture
        materials = self.binding["materials"]
        for role, mats in (("operator", [materials["skill"], materials["discussion"]]),
                           ("coordinator", list(materials.values()))):
            self.binding["reads"][role] = self._put(
                f"reads/{role}-tui.json",
                {"actor": f.c[role], "materials": mats,
                 "source_records": [self.refs["raw"]]})


class CouncilDomain:
    """Bind council-v1 into the shared strict-TUI continuation fixture."""

    def __init__(self, f, scenario="insufficient", scheduler=None, **policy):
        self.f = f
        self.case = TuiCouncilCase(f, scenario, **policy)
        self.binding = copy.deepcopy(self.case.binding)
        f.c["domain_binding"] = copy.deepcopy(self.binding)
        f.c["handoff"] = self.case._put(
            "handoff.json",
            {"domain_binding": self.binding,
             "objective": "council fixture objective"})
        f.config.update(schema_version=2,
                        domain_binding=copy.deepcopy(self.binding),
                        acceptance=self.case.refs["acceptance"])
        if scheduler is not None:
            f.config["scheduler"] = scheduler
        elif "scheduler" not in f.config:
            f.config["scheduler"] = dict(terminal="term_sender",
                incarnation="inc_sender", workspace="ws_sender")
        f.config["contract"] = f.t.ref("council-contract.json", f.c)
        gate = read_json(f.config["dispatch_gate"]["path"])
        gate.update(contract_sha256=f.config["contract"]["sha256"],
                    identity_sha256=digest(canonical(identity(f.c))))
        f.config["dispatch_gate"] = f.t.ref("council-gate.json", gate)
        f.config_ref = f.t.ref("council-config.json", f.config)
        self.rounds = 0
        self.last_source = None

    def projection(self, action_id=None, prerequisite=None):
        """Wait projection plus the native prerequisite the strict journal needs."""
        projection = copy.deepcopy(self.case.spec["projection"])
        action = projection["next_action"]
        if action is not None:
            action["id"] = action_id or f"council-wait-{self.rounds}"
            action["prerequisites"] = [
                f"orca-dispatch:{prerequisite or f'council-d{self.rounds}'}"]
        return projection

    def source_doc(self, *, projection=None, prior=None, **updates):
        doc = copy.deepcopy(parse(pinned(self.case.source_ref)))
        doc["observed_at"] = now()
        doc["prior_source"] = prior
        if projection is not None:
            doc["checkpoint_projection"] = projection
        doc.update(updates)
        return doc

    def decided_doc(self, prior=None):
        """A complete council terminal: every milestone met, decision recorded."""
        doc = self.source_doc(prior=prior)
        decision_ref = self.case._put("decision-decided.json", {
            "schema_version": 1, "decision_id": council_tests.DECISION,
            "terminal": "decided",
            "selected": {"proposal_id": "AB3", "version": 3},
            "reasons": ["AB3 resolved the counterexample"],
            "owner": "operator-1",
            "reopen_conditions": ["notification ranking flips"],
            "recorded_at": "2027-01-04T10:00:00+00:00"})
        snaps = {name: self.case.refs[name]
                 for name in self.case.spec["snap_order"]}
        met_ref = {"blind_drafts": snaps["S1"], "aggregation": snaps["S2"],
                   "cross_examination": snaps["S2"], "dual_review": snaps["S3"],
                   "final_ballot": snaps["S5"], "decision_record": decision_ref}
        met_seq = {"blind_drafts": 1, "aggregation": 2, "cross_examination": 2,
                   "dual_review": 3, "final_ballot": 5, "decision_record": 5}
        acceptance = read_json(self.case.refs["acceptance"]["path"])
        rows = []
        for row in acceptance["requirements"]:
            stage = row["stage"]
            evidence = [met_ref[stage]]
            if stage == "dual_review":
                evidence.append(snaps["S5"])
            rows.append(dict(row, status="met", evidence=evidence))
        doc.update(terminal="decided", decision_record=decision_ref,
                   milestone_history={stage: {"met_at_seq": met_seq[stage],
                                              "evidence": met_ref[stage]}
                                      for stage in met_seq},
                   checkpoint_projection={"requirements": rows, "paths": [],
                                         "barriers": [], "decision": "complete",
                                         "next_action": None})
        return doc

    def publish(self, doc):
        resolved = self.case._resolve(doc)
        source_ref = self.case._put(f"domain-source-{self.rounds}.json", resolved)
        receipt = council.check(self.binding, self.f.c, source_ref, current=True)
        receipt_ref = self.case._put(f"domain-receipt-{self.rounds}.json", receipt)
        self.f.domain_version += 1
        self.f.record.update(
            requirements=read_json(self.case.refs["acceptance"]["path"])["requirements"],
            checkpoint=resolved["checkpoint_projection"],
            domain_check=dict(adapter=council.ADAPTER, source=source_ref,
                              receipt=receipt_ref))
        self.f.record_path = (Path(self.f.t.f.bootstrap)
                              / f"council-checkpoint-{self.rounds}.json")
        self.f.rewrite_record(rebind=False)
        self.rounds += 1
        return source_ref, receipt_ref

    def next_checkpoint(self, *, decided=False, action_id=None, prerequisite=None):
        doc = (self.decided_doc(prior=self.last_source) if decided else
               self.source_doc(projection=self.projection(action_id, prerequisite),
                               prior=self.last_source))
        source_ref, _ = self.publish(doc)
        self.last_source = source_ref
        return source_ref


class CouncilDispatchTests(unittest.TestCase):
    """Adapter dispatch, binding shape and receipt/projection agreement."""

    def setUp(self):
        self.f = continuation.ContinuationTests()
        self.f.setUp()
        self.addCleanup(self.f.doCleanups)
        self.cf = CouncilDomain(self.f, "insufficient")
        self.cf.next_checkpoint(prerequisite="council-d0")

    def test_startup_config_and_domain_validation_dispatch_to_council(self):
        domain = validate_startup_binding(self.cf.binding, self.f.c)
        self.assertEqual(domain["decision_id"], council_tests.DECISION)
        startup_validate(self.f.c)
        contract = validate_config(self.f.config)
        self.assertEqual(contract["run"]["id"], "run_test")
        record = read_json(self.f.record_ref["path"])
        self.assertEqual(validate_domain(record, self.f.c, self.f.config,
                                         current=True), record["domain_check"])
        self.assertEqual(record["domain_check"]["adapter"], council.ADAPTER)
        self.assertEqual(checkpoint_projection(
            parse(pinned(record["domain_check"]["source"])), council.ADAPTER),
            record["checkpoint"])

    def test_unsupported_adapter_rejected_before_any_check(self):
        bad = copy.deepcopy(self.cf.binding)
        bad["adapter"] = "council-v2"
        with self.assertRaisesRegex(ValueError, "tui_domain_adapter_unsupported"):
            validate_startup_binding(bad, self.f.c)
        tampered = copy.deepcopy(self.cf.binding)
        tampered["reads"] = {}
        config = copy.deepcopy(self.f.config)
        config["domain_binding"] = tampered
        with self.assertRaisesRegex(ValueError, "tui_domain_binding_changed"):
            selection(config, self.f.c)
        contract = copy.deepcopy(self.f.c)
        contract["domain_binding"] = tampered
        config["domain_binding"] = copy.deepcopy(tampered)
        config["domain_binding"]["adapter"] = "council-v2"
        contract["domain_binding"]["adapter"] = "council-v2"
        with self.assertRaisesRegex(ValueError, "tui_domain_adapter_unsupported"):
            selection(config, contract)

    def test_missing_reads_and_stale_source_pin_rejected(self):
        bad = copy.deepcopy(self.cf.binding)
        del bad["reads"]["coordinator"]
        with self.assertRaisesRegex(ValueError, "council_schema_invalid"):
            validate_startup_binding(bad, self.f.c)
        record = read_json(self.f.record_ref["path"])
        Path(record["domain_check"]["source"]["path"]).write_bytes(b"{}")
        with self.assertRaisesRegex(ValueError, "file_pin_changed"):
            validate_domain(record, self.f.c, self.f.config, current=True)

    def test_receipt_mismatch_and_projection_mismatch_rejected(self):
        record = read_json(self.f.record_ref["path"])
        receipt = parse(pinned(record["domain_check"]["receipt"]))
        bad_receipt = self.cf.case._put("bad-receipt.json",
                                        dict(receipt, terminal="decided"))
        tampered = dict(record, domain_check=dict(record["domain_check"],
                                                  receipt=bad_receipt))
        with self.assertRaisesRegex(ValueError, "council_receipt_mismatch"):
            validate_domain(tampered, self.f.c, self.f.config, current=True)
        bad_projection = dict(record, checkpoint=dict(record["checkpoint"],
                                                      decision="complete"))
        with self.assertRaisesRegex(ValueError, "tui_domain_projection_mismatch"):
            validate_domain(bad_projection, self.f.c, self.f.config, current=True)
        outside = self.f.t.ref("outside-source.json",
                               parse(pinned(record["domain_check"]["source"])))
        out_of_scope = dict(record, domain_check=dict(
            record["domain_check"], source=outside))
        with self.assertRaisesRegex(ValueError, "tui_domain_evidence_outside_roots"):
            validate_domain(out_of_scope, self.f.c, self.f.config, current=True)


class CouncilPrepareTests(unittest.TestCase):
    """prepare() initializes schema2 continuation state from council evidence."""

    def setUp(self):
        self.f = continuation.ContinuationTests()
        self.f.setUp()
        self.addCleanup(self.f.doCleanups)
        self.cf = CouncilDomain(self.f, "insufficient")
        self.output = self.f.t.f.bootstrap / "prepared-council"
        self.f.t.f.bootstrap.chmod(0o700)

    def prepare(self):
        source_ref = self.cf.next_checkpoint(prerequisite="council-d0")
        receipt_ref = self.f.record["domain_check"]["receipt"]
        inputs = {k: self.f.config[k]
                  for k in ("contract", "dispatch_gate", "acceptance", "deadline")}
        inputs.update(schema_version=2,
                      domain_binding=copy.deepcopy(self.cf.binding),
                      source=source_ref, receipt=receipt_ref,
                      output_dir=str(self.output),
                      scheduler=dict(terminal="term_sender", incarnation="inc_sender",
                                     workspace="ws_sender"))
        ref = self.f.t.ref("bootstrap/council-init-inputs.json", inputs)
        return prepare(ref, call=self.f.query)

    def test_prepare_initializes_council_domain_without_send(self):
        result = self.prepare()
        self.assertEqual(result["state"], "initialized")
        self.assertFalse(result["execution_authorized"])
        config = read_json(result["config"]["path"])
        self.assertEqual(config["schema_version"], 2)
        self.assertEqual(config["domain_binding"]["adapter"], council.ADAPTER)
        record = read_json(result["checkpoint"]["path"])
        self.assertEqual(record["domain_check"]["adapter"], council.ADAPTER)
        self.assertEqual(record["checkpoint"]["decision"], "wait")
        self.assertEqual(self.f.sends, [])
        readiness = result["continuation_readiness"]
        self.assertEqual(readiness["domain_binding"]["adapter"], council.ADAPTER)

    def test_prepare_rejects_receipt_from_other_adapter(self):
        source_ref = self.cf.next_checkpoint(prerequisite="council-d0")
        rsi_source = dict(schema_version=2, run_id="run_test",
                          contract_sha256="a" * 64,
                          **self.f.record["checkpoint"])
        rsi_receipt = dict(ok=True, result=dict(consistent=True,
            decision=rsi_source["decision"], authority_sha256="b" * 64,
            context_sha256="c" * 64,
            contract_sha256=rsi_source["contract_sha256"]),
            authority_check=dict(run_id="run_test",
                checkpoint_sha256=digest(canonical(rsi_source)),
                schema_version=1, grants_authority=False,
                authority_sha256="b" * 64, context_sha256="c" * 64,
                status="consistent", error_code=None))
        inputs = {k: self.f.config[k]
                  for k in ("contract", "dispatch_gate", "acceptance", "deadline")}
        inputs.update(schema_version=2,
                      domain_binding=copy.deepcopy(self.cf.binding),
                      source=source_ref,
                      receipt=self.cf.case._put("rsi-receipt.json", rsi_receipt),
                      output_dir=str(self.output),
                      scheduler=dict(terminal="term_sender", incarnation="inc_sender",
                                     workspace="ws_sender"))
        ref = self.f.t.ref("bootstrap/council-init-inputs.json", inputs)
        with self.assertRaisesRegex(ValueError, "council_receipt_mismatch"):
            prepare(ref, call=self.f.query)
        self.assertFalse(self.output.exists())


class CouncilSchedulerTests(unittest.TestCase):
    """Monitor→mailbox→Coordinator cycles bound to council-v1 wait checkpoints."""

    def setUp(self):
        self.f = continuation.ContinuationTests()
        self.f.setUp()
        self.addCleanup(self.f.doCleanups)
        self.m = monitoring.MonitorTests()
        self.m.setUp()
        self.addCleanup(self.m.doCleanups)
        c = self.f.c
        self.m.binding = dict(runtime=c["runtime"], run=c["run"]["id"],
            generation=c["run"]["generation"], terminal=c["coordinator"]["terminal"],
            incarnation=c["coordinator"]["incarnation"], workspace=c["workspace"]["id"])
        self.m.data.update(binding=self.m.binding, watch_file=None, rpc_timeout_seconds=12)
        self.m.terminal = copy.deepcopy(self.f.t.term)
        self.m.run = dict(id=c["run"]["id"], coordinator_handle=c["coordinator"]["terminal"],
                          consumer_generation=c["run"]["generation"])
        self.cf = CouncilDomain(self.f, scheduler=self.m.sender)
        self.m.data["continuation"] = self.f.config_ref
        self.cli_patch = patch.object(monitor.watch, "CLI", c["cli"]["path"])
        self.cli_patch.start()
        self.addCleanup(self.cli_patch.stop)
        self.m.config = self.m.configure()
        self.snapshot = dict(workers=[], jobs={})
        self.ended = None
        self.new_turn(prerequisite="council-d0", worker_status="dispatched")

    def new_turn(self, *, decided=False, action_id=None, prerequisite=None,
                 worker_status="completed"):
        if decided:
            self.cf.next_checkpoint(decided=True)
        else:
            dispatch = prerequisite or f"council-d{self.cf.rounds}"
            self.cf.next_checkpoint(action_id=action_id, prerequisite=dispatch)
            self.snapshot["workers"] = [w for w in self.snapshot["workers"]
                                        if w.get("dispatch") != dispatch]
            self.snapshot["workers"].append(dict(dispatch=dispatch,
                dispatch_status=worker_status, state="working"))
        source = parse(pinned(self.f.record["domain_check"]["source"]))
        self.ended = dict(thread_id=self.f.c["coordinator"]["session"],
            completed_turn=dict(turn_id=f"turn-council-{self.cf.rounds}",
                context_at=(timestamp(source["observed_at"])
                            - timedelta(milliseconds=1)).isoformat(),
                completed_at=now(), prefix_bytes=self.cf.rounds,
                prefix_sha256="a" * 64))

    def tick(self, **kwargs):
        return schedule(self.m.config, self.snapshot,
                        kwargs.pop("call", self.m.fake),
                        observe_turn=kwargs.pop("observe_turn",
                            lambda *_: copy.deepcopy(self.ended)), **kwargs)

    def execute(self):
        with patch.dict(os.environ, ORCA_TERMINAL_HANDLE="term_test"):
            self.f.observer_mock.return_value["observed_at"] = now()
            self.assertTrue(self.f.step("claim")["execute_action"])
            self.assertFalse(self.f.step("claim")["execute_action"])
            proof = self.f.t.ref(f"bootstrap/proof-{self.f.domain_version}.json",
                                 {"actual": self.f.domain_version})
            result = self.f.t.ref(f"bootstrap/result-{self.f.domain_version}.json",
                dict(action_id=self.f.record["checkpoint"]["next_action"]["id"],
                     checkpoint=self.f.record_ref, status="executed",
                     evidence=[proof]))
            self.assertEqual(self.f.step("settle", result_ref=result)["state"], "settled")
        for message in self.m.messages:
            message["read"] = 1  # native ACK fixture, NOT a scheduler operation

    def audit(self):
        def query(cli, runtime, args):
            if args[:2] == ["orchestration", "check"]:
                return dict(runId="run_test", count=0, messages=[],
                            hasOutstandingDelivery=False)
            return self.f.query(cli, runtime, args)
        with patch.dict(os.environ, ORCA_TERMINAL_HANDLE="term_test"):
            return turn_end(self.f.config_ref, call=query)

    def settled_cycles(self, count, prefix):
        for index in range(count):
            self.tick()
            self.execute()
            self.new_turn(action_id=f"{prefix}-{index}")

    def test_wait_rounds_then_three_step_no_progress_breaker(self):
        self.assertEqual(self.tick()["state"], "waiting_dependencies")
        self.snapshot["workers"][0]["dispatch_status"] = "completed"
        self.settled_cycles(3, "council-step")
        stop = self.tick()
        self.assertEqual(stop["reason"], "tui_scheduler_no_acceptance_progress")
        self.assertEqual(stop["progress"]["consecutive_without_acceptance_advance"], 3)
        self.assertEqual(len(self.m.messages), 3)

        # council-v1 receipts can only project wait/blocked/complete, never
        # continue, so every clear binding is rejected and nothing is released.
        # The positive release path is covered by the RSI scheduler regressions.
        outbox_before = (self.f.state / "outbox.json").read_bytes()
        journal_before = read_json(self.f.state / "scheduler.json")
        for decision in ("wait", "continue"):
            clear_ref, _ = self.f.scheduler_review_clear_ref(
                stop, f"clear-{decision}.json", decision=decision)
            with self.subTest(decision=decision), self.assertRaisesRegex(
                    ValueError, "tui_scheduler_review_clear_binding_mismatch"):
                apply_review_clear(self.f.config_ref, clear_ref)
        self.assertEqual((self.f.state / "outbox.json").read_bytes(), outbox_before)
        self.assertEqual(read_json(self.f.state / "scheduler.json"), journal_before)
        self.assertEqual(self.tick(), stop)
        self.assertEqual(len(self.m.messages), 3)

    def test_decided_checkpoint_routes_to_terminal_review(self):
        self.new_turn(decided=True)
        audit = self.audit()
        self.assertTrue(audit["ok"])
        self.assertEqual(audit["decision"], "complete")
        stop = self.tick()
        self.assertEqual(stop["state"], "review_required")
        self.assertEqual(stop["route"], "acceptance_review")
        self.assertEqual(self.tick(), stop)
        self.assertEqual(self.m.messages, [])


if __name__ == "__main__":
    unittest.main()
