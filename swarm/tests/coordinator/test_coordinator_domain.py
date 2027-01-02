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
from coordinator_io import canonical, digest, file_ref, now, parse, pinned, read_json, timestamp
from coordinator_startup import identity, validate as startup_validate
from coordinator_tui_continue import apply_review_clear, validate_config
from coordinator_tui_prepare import prepare
from coordinator_tui_scheduler import schedule
from coordinator_tui_turn_end import turn_end
from coordinator_worker_plan import build_plan
from coordinator_worker_profiles import PROFILES
import council
import offline_env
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

    def spec_checkpoint(self, *, prior=None):
        """Publish the case spec's source template as the next checkpoint."""
        doc = self.case.source_record()
        doc["prior_source"] = self.last_source if prior is None else prior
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


class CouncilSchedulerHarness:
    """Shared Monitor→mailbox→Coordinator fixture; not a TestCase itself so
    scenario subclasses do not inherit the insufficient-scenario tests."""

    scenario = "insufficient"
    initial_turn = True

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
        self.cf = CouncilDomain(self.f, self.scenario, scheduler=self.m.sender)
        self.base_spec = copy.deepcopy(self.cf.case.spec)
        self.m.data["continuation"] = self.f.config_ref
        self.cli_patch = patch.object(monitor.watch, "CLI", c["cli"]["path"])
        self.cli_patch.start()
        self.addCleanup(self.cli_patch.stop)
        self.m.config = self.m.configure()
        self.snapshot = dict(workers=[], jobs={})
        self.ended = None
        if self.initial_turn:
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

    def source(self):
        return parse(pinned(self.f.record["domain_check"]["source"]))

    def observe(self):
        """Align the fake completed turn with the latest published head,
        without publishing another checkpoint (restart observation)."""
        source = self.source()
        self.ended = dict(thread_id=self.f.c["coordinator"]["session"],
            completed_turn=dict(turn_id=f"turn-p3-{self.cf.rounds}",
                context_at=(timestamp(source["observed_at"])
                            - timedelta(milliseconds=1)).isoformat(),
                completed_at=now(), prefix_bytes=self.cf.rounds,
                prefix_sha256="a" * 64))

    def settled_cycles(self, count, prefix):
        for index in range(count):
            self.tick()
            self.execute()
            self.new_turn(action_id=f"{prefix}-{index}")


class CouncilSchedulerTests(CouncilSchedulerHarness, unittest.TestCase):
    """Monitor→mailbox→Coordinator cycles bound to council-v1 wait checkpoints."""

    def test_wait_rounds_then_three_step_no_progress_breaker(self):
        self.assertEqual(self.tick()["state"], "waiting_dependencies")
        self.snapshot["workers"][0]["dispatch_status"] = "completed"
        self.settled_cycles(3, "council-step")
        stop = self.tick()
        self.assertEqual(stop["reason"], "tui_scheduler_no_acceptance_progress")
        self.assertEqual(stop["progress"]["consecutive_without_acceptance_advance"], 3)
        self.assertEqual(len(self.m.messages), 3)

        # insufficient-evidence receipts can only project wait/blocked/complete,
        # never continue, so every clear binding is still rejected and nothing is
        # released. The positive continue path is covered by CouncilContinueTests.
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


class CouncilContinueTests(CouncilSchedulerHarness, unittest.TestCase):
    """An in-progress council checkpoint projects `continue`; its receipt can
    clear the no-progress stop once, then the fuse refires on the next settle."""

    scenario = "inprogress"

    def test_continue_clear_releases_once_then_refires(self):
        self.settled_cycles(3, "council-continue")
        stop = self.tick()
        self.assertEqual(stop["reason"], "tui_scheduler_no_acceptance_progress")
        self.assertEqual(stop["progress"]["consecutive_without_acceptance_advance"], 3)
        wait_ref, _ = self.f.scheduler_review_clear_ref(
            stop, "clear-wait.json", decision="wait")
        with self.assertRaisesRegex(ValueError,
                                    "tui_scheduler_review_clear_binding_mismatch"):
            apply_review_clear(self.f.config_ref, wait_ref)
        clear_ref, _ = self.f.scheduler_review_clear_ref(
            stop, "clear-continue.json", decision="continue")
        applied = apply_review_clear(self.f.config_ref, clear_ref)
        self.assertEqual(applied["state"], "scheduler_review_clear_applied")
        self.assertEqual(self.tick()["state"], "continuation_enqueued")
        self.execute()
        self.new_turn(action_id="council-continue-3")
        again = self.tick()
        self.assertEqual(again["reason"], "tui_scheduler_no_acceptance_progress")
        self.assertEqual(
            again["progress"]["consecutive_without_acceptance_advance"], 4)
        self.assertNotIn("review_clear", read_json(self.f.state / "scheduler.json"))
        with self.assertRaisesRegex(ValueError, "tui_scheduler_review_clear_invalid"):
            apply_review_clear(self.f.config_ref, clear_ref)


class CouncilP3ReplayTests(CouncilSchedulerHarness, unittest.TestCase):
    """P3 replay: directed delivery modes, exposure downgrade, mailbox-batch
    recovery and budget/deadline stop, all on real council.check receipts.

    The replay builds its own monotone prior chain from the first stage, so the
    setUp turn (a full in-progress head) is skipped: prior_source enforces
    non-decreasing milestones, redivergences and usage.
    """

    scenario = "inprogress"
    initial_turn = False

    def setUp(self):
        super().setUp()
        # Targeted dispatch is part of the replayed record set: the
        # aggregation snapshot plans only its two revisers and the dual
        # review snapshot only its two reviewers. Narrowing lives in the
        # base spec so every later stage keeps byte-identical snapshot pins.
        self.base_spec["snaps"]["S2"]["next_action"]["participants"] = ["A", "B"]
        self.base_spec["snaps"]["S3"]["next_action"]["participants"] = ["C", "D"]

    # -- stage helpers ----------------------------------------------------

    def stage(self, mutate):
        """Rebuild the record set from the in-progress base, apply `mutate`,
        materialize and publish as the next checkpoint."""
        case = self.cf.case
        case.spec = copy.deepcopy(self.base_spec)
        mutate(case.spec)
        case.materialize()
        return self.cf.spec_checkpoint()

    @staticmethod
    def projection(met, unmet="actionable"):
        """met: {requirement_id: evidence "@ref"}; every other row shares `unmet`."""
        rows, paths, barriers = [], [], []
        path_ids = []
        for rid, stage_name, specs in council_tests.STAGE_SPECS:
            if rid in met:
                rows.append(council_tests.req_row(rid, stage_name, specs, "met",
                                                  [met[rid]]))
            else:
                rows.append(council_tests.req_row(rid, stage_name, specs, unmet))
                pid = f"p-{rid}"
                row = {"id": pid, "requirement_id": rid,
                       "operation": "record", "status": unmet}
                if unmet == "waiting":
                    row["barrier_id"] = f"b-{rid}"
                    barriers.append({"id": f"b-{rid}", "path_ids": [pid],
                                     "evidence_refs": [f"note-{rid}"],
                                     "condition": f"{rid} dependency met"})
                paths.append(row)
                path_ids.append(pid)
        decision = "wait" if unmet == "waiting" else "continue"
        return {"requirements": rows, "paths": paths, "barriers": barriers,
                "decision": decision,
                "next_action": {"id": "next-stage", "owner": "coordinator",
                                "kind": "wait" if unmet == "waiting" else "collect",
                                "path_ids": path_ids,
                                "deliverables": ["stage-output"],
                                "validation": "verify stage evidence"}}

    @staticmethod
    def blocked_projection(met):
        """met rows keep evidence; every unmet row is blocked + review ref,
        projecting decision `blocked` with no next_action (terminal stops)."""
        rows = []
        for rid, stage_name, specs in council_tests.STAGE_SPECS:
            if rid in met:
                rows.append(council_tests.req_row(rid, stage_name, specs,
                                                  "met", [met[rid]]))
            else:
                rows.append(council_tests.req_row(
                    rid, stage_name, specs, "blocked",
                    review_ref=f"review/{rid}-stop"))
        return {"requirements": rows, "paths": [], "barriers": [],
                "decision": "blocked", "next_action": None}

    def milestones(self, *pairs):
        return {stage: {"met_at_seq": seq, "evidence": ev}
                for stage, seq, ev in pairs}

    # -- stages -----------------------------------------------------------

    def blind_stage(self, mutate_snap=None):
        def apply(spec):
            spec.update(source_snaps=["S1"], source_props=[], source_redics=[],
                        milestones=self.milestones(
                            ("blind_drafts", 1, "@S1")),
                        signoff_validity=[], unreviewed=None,
                        projection=self.projection({"blind_drafts": "@S1"}))
            if mutate_snap:
                mutate_snap(spec["snaps"]["S1"])
        return self.stage(apply)

    def aggregation_stage(self, mutate_snap=None):
        def apply(spec):
            spec.update(source_snaps=["S1", "S2"], source_props=["AB1"],
                        source_redics=[],
                        milestones=self.milestones(
                            ("blind_drafts", 1, "@S1"),
                            ("aggregation", 2, "@S2")),
                        signoff_validity=[
                            {"proposal_id": "AB1", "version": 1,
                             "reviewers": ["C"], "valid_for_current": False,
                             "reason": "insufficient-independent-reviews"}],
                        unreviewed=None,
                        projection=self.projection(
                            {"blind_drafts": "@S1", "aggregation": "@S2"}))
            if mutate_snap:
                mutate_snap(spec["snaps"]["S2"])
        return self.stage(apply)

    def review_stage(self, mutate=None):
        """C reviewed AB2@v2; D's review is still outstanding (AB2 awaiting D)."""
        def apply(spec):
            spec["proposals"]["AB2"]["reviews"] = ["@ab2c"]
            spec.update(source_snaps=["S1", "S2", "S3"],
                        source_props=["AB1", "AB2"], source_redics=[],
                        milestones=self.milestones(
                            ("blind_drafts", 1, "@S1"),
                            ("aggregation", 2, "@S2"),
                            ("cross_examination", 2, "@S2")),
                        signoff_validity=[
                            {"proposal_id": "AB1", "version": 1,
                             "reviewers": ["C"], "valid_for_current": False,
                             "reason": "superseded-by-version"},
                            {"proposal_id": "AB2", "version": 2,
                             "reviewers": ["C"], "valid_for_current": False,
                             "reason": "insufficient-independent-reviews"}],
                        unreviewed=[{"proposal_id": "AB2", "version": 2,
                                     "missing": ["D"]}],
                        projection=self.projection(
                            {"blind_drafts": "@S1", "aggregation": "@S2",
                             "cross_examination": "@S2"}))
            if mutate:
                mutate(spec)
        return self.stage(apply)

    # -- tests ------------------------------------------------------------

    def test_blind_stage_delivery_modes_and_exposure(self):
        # mailbox_only blind round: consistent receipt, no proposal yet.
        self.blind_stage()
        self.assertEqual(self.source()["terminal"], None)
        self.assertEqual(self.source()["proposals"], [])

        # shared_unisolated can never carry blind drafts.
        with self.assertRaisesRegex(ValueError, "council_blind_delivery_unisolated"):
            self.blind_stage(lambda s: s.update(delivery_mode="shared_unisolated"))

        # isolated_file requires private draft files; chmod makes it pass,
        # world-readable drafts are rejected.
        case = self.cf.case
        case.spec = copy.deepcopy(self.base_spec)

        def apply(spec):
            spec.update(source_snaps=["S1"], source_props=[], source_redics=[],
                        milestones=self.milestones(("blind_drafts", 1, "@S1")),
                        signoff_validity=[], unreviewed=None,
                        projection=self.projection({"blind_drafts": "@S1"}),
                        draft_subdir={"a1": "a", "b1": "b",
                                      "c1": "c", "d1": "d"})
            spec["snaps"]["S1"].update(delivery_mode="isolated_file")
        apply(case.spec)
        case.materialize()
        for letter in ("a", "b", "c", "d"):
            draft_dir = case.evidence / "drafts" / letter
            draft_dir.chmod(0o700)
            for path in draft_dir.iterdir():
                path.chmod(0o600)
        self.cf.spec_checkpoint()
        (case.evidence / "drafts" / "a").chmod(0o755)
        with self.assertRaisesRegex(ValueError, "council_isolated_file_not_private"):
            self.cf.spec_checkpoint()

        # A visible input or an exposed participant breaks blind independence
        # before any proposal exists.
        with self.assertRaisesRegex(ValueError, "council_blind_input_leak"):
            self.blind_stage(lambda s: s["participants"][0].update(
                visible_inputs=["@b1"]))
        with self.assertRaisesRegex(ValueError,
                                    "council_independent_draft_required"):
            self.blind_stage(lambda s: s["participants"][1].update(
                context_exposed=True))

    def test_aggregation_targeted_dispatch_and_worker_plan(self):
        self.blind_stage()
        self.aggregation_stage()
        source = self.source()
        self.assertEqual(len(source["proposals"]), 1)
        self.assertEqual(source["proposals"][0]["path"],
                         self.cf.case.refs["AB1"]["path"])

        # next_action may only name declared experts: an unrelated dispatch
        # target is rejected before any send.
        with self.assertRaisesRegex(ValueError, "council_next_action_invalid"):
            self.aggregation_stage(lambda s: s["next_action"].update(
                participants=council_tests.EXPERTS + ["Z"]))

        # Fresh dispatch plans carry no --terminal; reusing a live terminal does.
        base = dict(schema_version=2, cli="/verified/orca-server-cli",
                    run="run_test", task="task_review",
                    placement={"kind": "existing",
                               "worktree": "id:repo::/worker space"})
        with offline_env.cleared():
            fresh = build_plan(dict(base, model="deepseek/deepseek-flash",
                profiles_sha256=file_ref(PROFILES)["sha256"]))
            reuse = build_plan(dict(base, terminal="term_reused_session"))
        self.assertNotIn("--terminal", fresh["argv"])
        self.assertIn("--terminal", reuse["argv"])
        self.assertIn("term_reused_session", reuse["argv"])

    def test_review_stage_targeted_dispatch_and_exposure(self):
        self.review_stage()
        # Dispatch plans are derived from the snapshot's declared
        # next_action.participants: dual review plans only C and D, so the
        # revisers A/B are not re-planned.
        snap2 = parse(pinned(self.source()["snapshots"][1]))
        snap3 = parse(pinned(self.source()["snapshots"][2]))
        self.assertEqual(snap2["next_action"]["participants"], ["A", "B"])
        self.assertEqual(snap3["next_action"]["participants"], ["C", "D"])
        base = dict(schema_version=2, cli="/verified/orca-server-cli",
                    run="run_test",
                    placement={"kind": "existing",
                               "worktree": "id:repo::/worker space"})
        plans = {}
        with offline_env.cleared():
            for expert in snap3["next_action"]["participants"]:
                plans[expert] = build_plan(dict(
                    base, task=f"task_{expert}",
                    model="deepseek/deepseek-flash",
                    profiles_sha256=file_ref(PROFILES)["sha256"]))
        self.assertEqual(sorted(plans), ["C", "D"])
        for expert in ("A", "B"):
            self.assertNotIn(expert, plans)

        # Reusing a terminal under a different dispatch must admit context
        # exposure; admitting it downgrades the reviewer's independence and
        # breaks the derived signoff set.
        with self.assertRaisesRegex(ValueError,
                                    "council_context_exposure_underreported"):
            self.review_stage(lambda s: s["snaps"]["S3"]["participants"][0]
                              .update(terminal="tC"))
        with self.assertRaisesRegex(ValueError,
                                    "council_signoff_validity_mismatch"):
            self.review_stage(lambda s: s["snaps"]["S3"]["participants"][0]
                              .update(terminal="tC", context_exposed=True))

    def test_recovery_replay_and_budget_stop(self):
        self.review_stage()
        source = self.source()
        self.assertEqual(source["unreviewed_versions"],
                         [{"proposal_id": "AB2", "version": 2, "missing": ["D"]}])
        self.assertEqual(source["signoff_validity"][1]["reason"],
                         "insufficient-independent-reviews")

        # Host restart: republishing the identical stage is consistent; AB2 is
        # still awaiting D and nothing is re-dispatched blindly.
        self.review_stage()
        self.observe()

        # A real pending-mailbox batch (duplicate C reply + stale AB1-era
        # opinion) blocks dispatch until the host processes it.
        for mid in ("msg-dup-c-reply", "msg-stale-ab1-opinion"):
            self.m.messages.append(dict(
                id=mid, run_id="run_test", from_handle="term_worker",
                to_handle="run:run_test", read=0,
                delivery_contract="current_delivery", type="status",
                subject=mid, body="replayed delivery"))
        parked = self.tick()
        self.assertEqual(parked["state"], "awaiting_native_mail_processing")
        self.assertEqual(len(self.m.messages), 2)
        for message in self.m.messages:
            message["read"] = 1  # host consumed the batch
        self.assertEqual(self.tick()["state"], "continuation_enqueued")
        self.execute()

        # Duplicate review delivery is rejected, never double-counted.
        with self.assertRaisesRegex(ValueError, "council_duplicate_review"):
            self.review_stage(lambda s: s["proposals"]["AB2"].update(
                reviews=["@ab2c", "@ab2c"]))
        # A stale AB1-snapshot opinion on AB2@v2 is intercepted.
        with self.assertRaisesRegex(ValueError, "council_review_snapshot_mismatch"):
            def stale(spec):
                spec["reviews"]["ab2d-old"] = council_tests.review(
                    "D", "AB2", 2, "@hash:S2", "approved", [],
                    "2027-01-03T11:00:00+00:00")
                spec["proposals"]["AB2"]["reviews"] = ["@ab2c", "@ab2d-old"]
            self.review_stage(stale)
        # Unknown usage is not silently zero.
        case = self.cf.case
        case.spec = copy.deepcopy(self.base_spec)
        def usage_stage(spec):
            spec["proposals"]["AB2"]["reviews"] = ["@ab2c"]
            spec.update(source_snaps=["S1", "S2", "S3"],
                        source_props=["AB1", "AB2"], source_redics=[],
                        milestones=self.milestones(
                            ("blind_drafts", 1, "@S1"),
                            ("aggregation", 2, "@S2"),
                            ("cross_examination", 2, "@S2")),
                        signoff_validity=[
                            {"proposal_id": "AB1", "version": 1,
                             "reviewers": ["C"], "valid_for_current": False,
                             "reason": "superseded-by-version"},
                            {"proposal_id": "AB2", "version": 2,
                             "reviewers": ["C"], "valid_for_current": False,
                             "reason": "insufficient-independent-reviews"}],
                        unreviewed=[{"proposal_id": "AB2", "version": 2,
                                     "missing": ["D"]}],
                        projection=self.projection(
                            {"blind_drafts": "@S1", "aggregation": "@S2",
                             "cross_examination": "@S2"}))
        usage_stage(case.spec)
        case.materialize()
        doc = case.source_record()
        doc["prior_source"] = self.cf.last_source
        del doc["usage"]["expert_net_tokens"]["D"]
        with self.assertRaisesRegex(ValueError, "council_usage"):
            self.cf.publish(doc)

        # A stopped-budget claim needs budget/deadline evidence: a wait
        # projection mismatches the terminal's expected `blocked` route first,
        # and a blocked projection without exhausted budget hits the dedicated
        # rejection (policy budgets/deadline are all unset in this fixture).
        with self.assertRaisesRegex(ValueError,
                                    "council_terminal_projection_mismatch"):
            self.review_stage(lambda s: s.update(
                terminal="stopped-budget", selected=None, decision=None,
                projection=self.projection(
                    {"blind_drafts": "@S1", "aggregation": "@S2",
                     "cross_examination": "@S2"}, unmet="waiting")))
        with self.assertRaisesRegex(ValueError,
                                    "council_budget_stop_unsubstantiated"):
            self.review_stage(lambda s: s.update(
                terminal="stopped-budget", selected=None, decision=None,
                projection=self.blocked_projection(
                    {"blind_drafts": "@S1", "aggregation": "@S2",
                     "cross_examination": "@S2"})))

        # A terminal blocked projection parks the scheduler at review with no
        # new send, and the stop is stable across ticks.
        def escalate(spec):
            # Keep AB2's proposal file byte-identical to the settled head: the
            # scheduler re-validates settled history pins on every tick.
            spec["proposals"]["AB2"]["reviews"] = ["@ab2c"]
            spec.update(terminal="escalate-value-choice", selected=None,
                        source_redics=[], unreviewed=[
                            {"proposal_id": "AB2", "version": 2,
                             "missing": ["D"]}],
                        signoff_validity=[
                            spec["signoff_validity"][0],
                            {"proposal_id": "AB2", "version": 2,
                             "reviewers": ["C"], "valid_for_current": False,
                             "reason": "superseded-by-version"},
                            spec["signoff_validity"][2]],
                        decision={"schema_version": 1,
                                  "decision_id": council_tests.DECISION,
                                  "terminal": "@terminal", "selected": "@selected",
                                  "reasons": ["value choice needs owner"],
                                  "owner": "operator-1",
                                  "reopen_conditions": ["ranking flips"],
                                  "recorded_at": "2027-01-04T10:00:00+00:00"},
                        source_snaps=["S1", "S2", "S3", "S4", "S5"],
                        source_props=["AB1", "AB2", "AB3"],
                        milestones=self.milestones(
                            ("blind_drafts", 1, "@S1"),
                            ("aggregation", 2, "@S2"),
                            ("cross_examination", 2, "@S2"),
                            ("dual_review", 3, "@S3"),
                            ("final_ballot", 5, "@S5")))
            evidence = {"blind_drafts": "@S1", "aggregation": "@S2",
                        "cross_examination": "@S2", "dual_review": "@S3",
                        "final_ballot": "@S5"}
            met_rows = [council_tests.req_row(
                rid, stage_name, specs, "met",
                ["@S3", "@S5"] if rid == "dual_review" else [evidence[rid]])
                for rid, stage_name, specs in council_tests.STAGE_SPECS
                if rid != "decision_record"]
            met_rows.append(council_tests.req_row(
                "decision_record", "decision_record",
                council_tests.STAGE_SPECS[-1][2], "blocked",
                review_ref="review/value-choice-owner"))
            spec["projection"] = {"requirements": met_rows, "paths": [],
                                  "barriers": [], "decision": "blocked",
                                  "next_action": None}
        self.stage(escalate)
        self.observe()
        stop = self.tick()
        self.assertEqual(stop["state"], "review_required")
        self.assertEqual(stop["route"], "alternatives_review")
        sends_parked = len(self.m.messages)
        self.assertEqual(self.tick(), stop)
        self.assertEqual(len(self.m.messages), sends_parked)

        # Restoring the full in-progress record set (final_ballot milestone kept
        # so the prior chain stays monotone) re-derives the redivergence
        # invalidation on AB2's old signoffs.
        def restore(spec):
            spec["milestones"]["final_ballot"] = {"met_at_seq": 5,
                                                  "evidence": "@S5"}
            evidence = {"blind_drafts": "@S1", "aggregation": "@S2",
                        "cross_examination": "@S2", "dual_review": "@S3",
                        "final_ballot": "@S5"}
            rows = []
            for rid, stage_name, specs_ in council_tests.STAGE_SPECS:
                if rid == "decision_record":
                    rows.append(council_tests.req_row(rid, stage_name, specs_,
                                                      "actionable"))
                else:
                    rows.append(council_tests.req_row(
                        rid, stage_name, specs_, "met",
                        ["@S3", "@S5"] if rid == "dual_review"
                        else [evidence[rid]]))
            spec["projection"] = {
                "requirements": rows,
                "paths": [{"id": "p-record",
                           "requirement_id": "decision_record",
                           "operation": "record", "status": "actionable"}],
                "barriers": [], "decision": "continue",
                "next_action": {"id": "record-decision",
                                "owner": "coordinator", "kind": "collect",
                                "path_ids": ["p-record"],
                                "deliverables": ["decision-record"],
                                "validation": "verify fixed shape"}}
        self.stage(restore)
        source = self.source()
        self.assertEqual(source["terminal"], None)
        reasons = {row["proposal_id"]: row["reason"]
                   for row in source["signoff_validity"]}
        self.assertEqual(reasons["AB2"], "redivergence-RD1-invalidated")
        self.assertEqual(reasons["AB3"], "current-version-same-snapshot")


class CouncilStoppedBudgetTests(CouncilSchedulerHarness, unittest.TestCase):
    """A substantiated stopped-budget terminal (budget exhausted while AB2
    still awaits D) parks the scheduler at review with no new send."""

    scenario = "stopped"
    initial_turn = False

    def test_stopped_budget_parks_scheduler_without_send(self):
        self.cf.spec_checkpoint()
        source = self.source()
        self.assertEqual(source["terminal"], "stopped-budget")
        self.assertTrue(source["unreviewed_versions"])
        self.observe()
        stop = self.tick()
        self.assertEqual(stop["state"], "review_required")
        self.assertEqual(stop["route"], "alternatives_review")
        self.assertEqual(self.tick(), stop)
        self.assertEqual(self.m.messages, [])


if __name__ == "__main__":
    unittest.main()
