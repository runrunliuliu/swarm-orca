"""Deterministic council-v1 replay fixtures; no native identity or execution."""

import os
import tempfile
import unittest
from pathlib import Path

from coordinator_io import canonical, clear_pin_cache, file_ref, now
import council


DECISION = "notify-progress-visibility-001"
MATERIAL_FILES = {"skill": "SKILL.md", "discussion": "references/discussion.md",
                  "coordinator_loop": "references/coordinator-loop.md",
                  "council_host": "references/council.md"}
STAGE_SPECS = [
    ("blind_drafts", "blind_drafts", "four blind drafts collected via mailbox_only"),
    ("aggregation", "aggregation", "2-4 representative candidates with sources"),
    ("cross_examination", "cross_examination",
     "counterexamples answered or bounded"),
    ("dual_review", "dual_review", "two independent same-version reviews"),
    ("final_ballot", "final_ballot",
     "independent final recommendations on one snapshot"),
    ("decision_record", "decision_record",
     "fixed-shape record with owner and reopen conditions"),
]
EXPERTS = ["A", "B", "C", "D"]


def participant(expert, terminal, session, dispatch, exposed=False):
    return {"expert": expert, "native_task": f"task-{expert}-{dispatch}",
            "dispatch": dispatch, "terminal": terminal, "session": session,
            "visible_inputs": [], "context_exposed": exposed}


def snapshot(sid, seq, prev, stage, mode, participants, drafts, public,
             opens, reason, expected):
    return {"schema_version": 1, "snapshot_id": sid, "seq": seq, "prev": prev,
            "stage": stage, "participants": participants,
            "delivery_mode": mode,
            "records": {"blind_drafts": drafts, "public_snapshot": public,
                        "proposals": [], "open_points": opens},
            "next_action": {"reason": reason, "participants": list(EXPERTS),
                            "expected_change": expected}}


def draft(expert, idea, text):
    return {"schema_version": 1, "expert": expert, "idea_id": idea, "text": text}


def proposal(pid, version, parent, snap, ideas, authors, claims, changes_ev,
             reviews):
    return {"schema_version": 1, "proposal_id": pid, "version": version,
            "parent": parent, "snapshot": snap, "source_ideas": ideas,
            "revision_authors": authors, "claims": claims,
            "counterexamples": [],
            "changes": {"scope": f"{pid} scope", "benefits": f"{pid} benefits",
                        "costs": f"{pid} costs", "evidence": changes_ev},
            "reviews": reviews}


def idea(idea_id, author, snap):
    return {"idea_id": idea_id, "author": author, "snapshot_ref": snap}


def review(reviewer, pid, version, snap_hash, verdict, findings, at):
    return {"reviewer": reviewer, "proposal_id": pid, "version": version,
            "snapshot_sha256": snap_hash, "verdict": verdict,
            "findings": findings, "reviewed_at": at}


def req_row(req_id, stage, specs, status=None, evidence=None, review_ref=None):
    row = {"id": req_id, "stage": stage, "specs": specs, "verification": "record",
           "status": status}
    if evidence is not None:
        row["evidence"] = evidence
    if review_ref is not None:
        row["path_review_ref"] = review_ref
    return row


class CouncilCase:
    """Builds one replayable council record set under a temp evidence root."""

    def __init__(self, scenario="decided", tmp=None, **policy_overrides):
        self.tmp = Path(tmp).resolve() if tmp else Path(
            tempfile.mkdtemp()).resolve()
        self.workspace = self.tmp / "workspace"
        self.repo = self.tmp / "repo"
        self.evidence = self.tmp / "evidence"
        for directory in (self.workspace, self.repo, self.evidence):
            directory.mkdir(parents=True, exist_ok=True)
        self.refs = {}
        self.spec = self._spec(scenario, policy_overrides)
        self.materialize()

    # -- spec construction -------------------------------------------------

    def _spec(self, scenario, policy_overrides):
        spec = {"drafts": {}, "snaps": {}, "snap_order": [], "pubs": {},
                "reviews": {}, "proposals": {}, "prop_order": [], "redics": {},
                "opens": {}, "decision": None, "terminal": "decided",
                "selected": {"proposal_id": "AB3", "version": 3},
                "deliverable": "choice", "policy": dict(policy_overrides),
                "contract_outside": False, "unreviewed": None,
                "outside": {}, "prior": None, "draft_subdir": {}}
        d = spec["drafts"]
        for name, record in {
            "a1": draft("A", "A1", "scheduled digest"),
            "b1": draft("B", "B1", "exception instant alert"),
            "c1": draft("C", "C1", "dedupe repeats"),
            "d1": draft("D", "D1", "per-event notify (baseline)"),
            "ce1": draft("C", "CE1", "severity escalation counterexample"),
            "rd1a": draft("D", "RD1a", "learned silence window redivergence"),
        }.items():
            d[name] = record
        s = spec["snaps"]
        s["S1"] = snapshot("S1", 1, None, "blind_drafts", "mailbox_only",
                           [participant(e, f"t{e}1", f"s{e}1", f"d{e}1")
                            for e in EXPERTS],
                           ["@a1", "@b1", "@c1", "@d1"], None, [],
                           "collect blind drafts",
                           "aggregate drafts into candidates")
        s["S2"] = snapshot("S2", 2, "@S1", "cross_examination", "mailbox_only",
                           [participant("A", "tA2", "sA2", "dA2"),
                            participant("B", "tB2", "sB2", "dB2"),
                            participant("C", "tC", "sC1", "dC1")],
                           ["@ce1"], "@pub2", [],
                           "synthesize AB1, answer counterexample",
                           "produce AB2 addressing escalation miss")
        s["S3"] = snapshot("S3", 3, "@S2", "dual_review", "mailbox_only",
                           [participant("C", "tC2", "sC2", "dC3"),
                            participant("D", "tD2", "sD2", "dD3")],
                           [], "@pub3", ["@open1"],
                           "independent dual review of AB2",
                           "confirm or reject AB2@v2")
        s["S4"] = snapshot("S4", 4, "@S3", "cross_examination",
                           "shared_unisolated",
                           [participant("A", "tA3", "sA3", "dA4"),
                            participant("B", "tB3", "sB3", "dB4"),
                            participant("C", "tC3", "sC3", "dC4"),
                            participant("D", "tD4", "sD4", "dD5")],
                           ["@rd1a"], "@pub4", ["@open1"],
                           "active redivergence RD1 on notification budget",
                           "test whether silence window changes ranking")
        s["S5"] = snapshot("S5", 5, "@S4", "dual_review", "mailbox_only",
                           [participant("C", "tC4", "sC4", "dC5"),
                            participant("D", "tD3", "sD3", "dD6")],
                           [], "@pub5", [],
                           "re-review AB3 after redivergence",
                           "confirm AB3@v3 signoffs for decision")
        spec["snap_order"] = ["S1", "S2", "S3", "S4", "S5"]
        for i in range(2, 6):
            spec["pubs"][f"pub{i}"] = {"kind": "public-snapshot", "seq": i}
        spec["opens"]["open1"] = {"kind": "open-point",
                                  "text": "severity escalation may be missed"}
        r = spec["reviews"]
        r["ab1c"] = review("C", "AB1", 1, "@hash:S2", "changes_requested",
                           ["severity-escalation-may-be-missed"],
                           "2027-01-03T10:00:00+00:00")
        r["ab2c"] = review("C", "AB2", 2, "@hash:S3", "approved", [],
                           "2027-01-03T12:00:00+00:00")
        r["ab2d"] = review("D", "AB2", 2, "@hash:S3", "approved", [],
                           "2027-01-03T12:30:00+00:00")
        r["ab3c"] = review("C", "AB3", 3, "@hash:S5", "approved", [],
                           "2027-01-04T09:00:00+00:00")
        r["ab3d"] = review("D", "AB3", 3, "@hash:S5", "approved", [],
                           "2027-01-04T09:30:00+00:00")
        p = spec["proposals"]
        p["AB1"] = proposal("AB1", 1, None, "@S2",
                            [idea("A1", "A", "@S1"), idea("B1", "B", "@S1"),
                             idea("C1", "C", "@S1")],
                            ["A", "B"], ["@ev-ab1-claims"], ["@ev-ab1-changes"],
                            ["@ab1c"])
        p["AB2"] = proposal("AB2", 2, "@AB1", "@S3",
                            [idea("A1", "A", "@S1"), idea("B1", "B", "@S1"),
                             idea("C1", "C", "@S1"), idea("CE1", "C", "@S2")],
                            ["A", "B"], ["@ev-ab2-claims"], ["@ev-ab2-changes"],
                            ["@ab2c", "@ab2d"])
        p["AB3"] = proposal("AB3", 3, "@AB2", "@S5",
                            [idea("A1", "A", "@S1"), idea("B1", "B", "@S1"),
                             idea("C1", "C", "@S1"), idea("CE1", "C", "@S2"),
                             idea("RD1a", "D", "@S4")],
                            ["A", "B"], ["@ev-ab3-claims"], ["@ev-ab3-changes"],
                            ["@ab3c", "@ab3d"])
        spec["prop_order"] = ["AB1", "AB2", "AB3"]
        spec["redics"]["RD1"] = {
            "schema_version": 1, "id": "RD1", "seq": 4, "consumed": 1,
            "max_active_redivergences": 1, "scope": ["AB2"], "proposer": "D",
            "falsifiable_check": "learned silence window ranking effect",
            "invalidated_signoffs": ["@ab2c", "@ab2d"]}
        spec["decision"] = {
            "schema_version": 1, "decision_id": DECISION, "terminal": "@terminal",
            "selected": "@selected", "reasons": ["AB3 resolved the counterexample"],
            "owner": "operator-1",
            "reopen_conditions": ["notification ranking flips"],
            "recorded_at": "2027-01-04T10:00:00+00:00"}
        spec["evidence"] = {f"ev-{pid.lower()}-{kind}": {"kind": kind,
                                                        "proposal": pid}
                            for pid in ("AB1", "AB2", "AB3")
                            for kind in ("claims", "changes")}
        self._scenario(spec, scenario)
        return spec

    def _scenario(self, spec, scenario):
        met = {"blind_drafts": (1, "@S1"), "aggregation": (2, "@S2"),
               "cross_examination": (2, "@S2"), "dual_review": (3, "@S3"),
               "final_ballot": (5, "@S5"), "decision_record": (5, "@decision")}
        spec["milestones"] = {stage: {"met_at_seq": seq, "evidence": ev}
                              for stage, (seq, ev) in met.items()}
        all_met = [req_row(rid, stage, specs, "met",
                           [met[stage][1]] if stage != "dual_review"
                           else [met[stage][1], "@S5"])
                   for rid, stage, specs in STAGE_SPECS]
        spec["projection"] = {"requirements": all_met, "paths": [],
                              "barriers": [], "decision": "complete",
                              "next_action": None}
        spec["signoff_validity"] = [
            {"proposal_id": "AB1", "version": 1, "reviewers": ["C"],
             "valid_for_current": False, "reason": "superseded-by-version"},
            {"proposal_id": "AB2", "version": 2, "reviewers": ["C", "D"],
             "valid_for_current": False,
             "reason": "redivergence-RD1-invalidated"},
            {"proposal_id": "AB3", "version": 3, "reviewers": ["C", "D"],
             "valid_for_current": True,
             "reason": "current-version-same-snapshot"}]
        if scenario == "decided":
            return
        if scenario == "insufficient":
            spec["terminal"] = "insufficient-evidence"
            spec["selected"] = None
            del spec["milestones"]["final_ballot"]
            rows = []
            for row in all_met:
                if row["id"] == "final_ballot":
                    row = req_row("final_ballot", "final_ballot",
                                  row["specs"], "waiting")
                rows.append(row)
            spec["projection"] = {
                "requirements": rows,
                "paths": [{"id": "p-replay", "requirement_id": "final_ballot",
                           "operation": "record", "status": "waiting",
                           "barrier_id": "b-replay"}],
                "barriers": [{"id": "b-replay", "path_ids": ["p-replay"],
                              "evidence_refs": ["open-replay-evidence"],
                              "condition": "replay dataset judged"}],
                "decision": "wait",
                "next_action": {"id": "wait-replay-evidence",
                                "owner": "coordinator", "kind": "wait",
                                "path_ids": ["p-replay"],
                                "deliverables": ["replay-dataset"],
                                "validation": "compare miss counts"}}
            return
        if scenario == "escalate":
            spec["terminal"] = "escalate-value-choice"
            spec["selected"] = None
            del spec["milestones"]["decision_record"]
            rows = []
            for row in all_met:
                if row["id"] == "decision_record":
                    row = req_row("decision_record", "decision_record",
                                  row["specs"], "blocked",
                                  review_ref="review/value-choice-owner")
                rows.append(row)
            spec["projection"] = {"requirements": rows, "paths": [],
                                  "barriers": [], "decision": "blocked",
                                  "next_action": None}
            return
        if scenario == "inprogress":
            # Unfinished round: no terminal, no decision record; the control
            # chain still has actionable work so the projection is `continue`.
            spec["terminal"] = None
            spec["selected"] = None
            spec["decision"] = None
            del spec["milestones"]["final_ballot"]
            del spec["milestones"]["decision_record"]
            rows = []
            for row in all_met:
                if row["id"] in ("final_ballot", "decision_record"):
                    row = req_row(row["id"], row["stage"], row["specs"],
                                  "actionable")
                rows.append(row)
            spec["projection"] = {
                "requirements": rows, "paths": [
                    {"id": "p-ballot", "requirement_id": "final_ballot",
                     "operation": "record", "status": "actionable"},
                    {"id": "p-record", "requirement_id": "decision_record",
                     "operation": "record", "status": "actionable"}],
                "barriers": [], "decision": "continue",
                "next_action": {"id": "collect-final-ballot",
                                "owner": "coordinator", "kind": "collect",
                                "path_ids": ["p-ballot"],
                                "deliverables": ["final-ballot-snapshot"],
                                "validation": "compare candidates to baseline"}}
            return
        if scenario == "inprogress-wait":
            # Same unfinished round parked on a real dependency: `wait`.
            spec["terminal"] = None
            spec["selected"] = None
            spec["decision"] = None
            del spec["milestones"]["final_ballot"]
            del spec["milestones"]["decision_record"]
            rows = []
            for row in all_met:
                if row["id"] == "final_ballot":
                    row = req_row("final_ballot", "final_ballot",
                                  row["specs"], "waiting")
                elif row["id"] == "decision_record":
                    row = req_row("decision_record", "decision_record",
                                  row["specs"], "waiting")
                rows.append(row)
            spec["projection"] = {
                "requirements": rows,
                "paths": [
                    {"id": "p-replay", "requirement_id": "final_ballot",
                     "operation": "record", "status": "waiting",
                     "barrier_id": "b-replay"},
                    {"id": "p-record", "requirement_id": "decision_record",
                     "operation": "record", "status": "waiting",
                     "barrier_id": "b-record"}],
                "barriers": [
                    {"id": "b-replay", "path_ids": ["p-replay"],
                     "evidence_refs": ["open-replay-evidence"],
                     "condition": "replay dataset judged"},
                    {"id": "b-record", "path_ids": ["p-record"],
                     "evidence_refs": ["open-replay-evidence"],
                     "condition": "decision owner reachable"}],
                "decision": "wait",
                "next_action": {"id": "wait-replay-evidence",
                                "owner": "coordinator", "kind": "wait",
                                "path_ids": ["p-replay"],
                                "deliverables": ["replay-dataset"],
                                "validation": "compare miss counts"}}
            return
        if scenario == "stopped":
            spec["terminal"] = "stopped-budget"
            spec["selected"] = None
            spec["policy"].setdefault("expert_net_token_budget", 100)
            del spec["proposals"]["AB3"]
            del spec["reviews"]["ab3c"], spec["reviews"]["ab3d"]
            spec["prop_order"] = ["AB1", "AB2"]
            spec["signoff_validity"] = spec["signoff_validity"][:2]
            spec["unreviewed"] = [{"proposal_id": "AB2", "version": 2,
                                  "missing": ["C", "D"]}]
            spec["snaps"]["S5"]["stage"] = "decision_record"
            del spec["milestones"]["final_ballot"]
            rows = []
            for row in all_met:
                if row["id"] == "dual_review":
                    row = req_row("dual_review", "dual_review", row["specs"],
                                  "blocked", review_ref="review/missing-D")
                elif row["id"] == "final_ballot":
                    row = req_row("final_ballot", "final_ballot", row["specs"],
                                  "blocked", review_ref="review/deadline-stop")
                rows.append(row)
            spec["projection"] = {"requirements": rows, "paths": [],
                                  "barriers": [], "decision": "blocked",
                                  "next_action": None}
            return
        raise ValueError(scenario)

    # -- materialization ----------------------------------------------------

    def _resolve(self, value):
        if isinstance(value, str) and value.startswith("@"):
            name = value[1:]
            if name.startswith("hash:"):
                return council.snapshot_hash(self.refs[name[5:]])
            if name in ("terminal", "selected"):
                return self.spec[name]
            return self.refs[name]
        if isinstance(value, list):
            return [self._resolve(v) for v in value]
        if isinstance(value, dict):
            return {k: self._resolve(v) for k, v in value.items()}
        return value

    def _put(self, name, record):
        target = self.evidence / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(canonical(self._resolve(record)) + b"\n")
        return file_ref(target)

    def materialize(self):
        clear_pin_cache()
        self.refs = {}
        spec = self.spec
        for key, record in council.MATERIALS and {
                "skill": "SKILL.md", "discussion": "references/discussion.md",
                "coordinator_loop": "references/coordinator-loop.md",
                "council_host": "references/council.md"}.items():
            target = self.workspace / "swarm/skills/swarm-orchestration" / record
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(f"material {key}\n".encode())
        materials = {key: file_ref(self.workspace / "swarm/skills/swarm-orchestration"
                                   / MATERIAL_FILES[key])
                     for key in council.MATERIALS}
        self.refs["raw"] = self._put("raw.json",
                                     {"tool_record": "offline fixture"})
        self.refs["baseline"] = self._put("baseline.json",
                                          {"kind": "baseline",
                                           "summary": "minimal per-event notify"})
        self.refs["authority"] = self._put("authority.json",
                                           {"actor": "operator-1",
                                            "scope": "decide notification trade-off"})
        self.refs["acceptance"] = self._put("acceptance.json",
                                            {"requirements": [
                                                {k: v for k, v in row.items()
                                                 if k != "status"}
                                                for row in
                                                [{"id": r, "stage": s, "specs": p,
                                                  "verification": "record"}
                                                 for r, s, p in STAGE_SPECS]]})
        for name, record in spec["evidence"].items():
            self.refs[name] = self._put(f"evidence/{name}.json", record)
        for name, record in spec["opens"].items():
            self.refs[name] = self._put(f"opens/{name}.json", record)
        for name, record in spec["outside"].items():
            target = self.repo / f"{name}.json"
            target.write_bytes(canonical(self._resolve(record)) + b"\n")
            self.refs[name] = file_ref(target)
        for name in spec["drafts"]:
            sub = spec["draft_subdir"].get(name)
            rel = f"drafts/{sub}/{name}.json" if sub else f"drafts/{name}.json"
            self.refs[name] = self._put(rel, spec["drafts"][name])
        for name, record in spec["pubs"].items():
            self.refs[name] = self._put(f"public/{name}.json", record)
        for name in spec["snap_order"]:
            record = spec["snaps"][name]
            self.refs[name] = self._put(f"snapshots/{name}.json", record)
        for name, record in spec["reviews"].items():
            self.refs[name] = self._put(f"reviews/{name}.json", record)
        for name in spec["prop_order"]:
            self.refs[name] = self._put(f"proposals/{name}.json",
                                        spec["proposals"][name])
        for name, record in spec["redics"].items():
            self.refs[name] = self._put(f"rediv/{name}.json", record)
        self.refs["decision"] = self._put("decision.json", spec["decision"])
        if spec["prior"] is not None:
            self.refs["prior"] = self._put("prior.json", spec["prior"])
        policy = {"spec": "standard", "max_workers": 4,
                  "expert_net_token_budget": None, "system_total_token_budget": None,
                  "cost_budget": None, "deadline": "2027-01-09T00:00:00+00:00",
                  "max_active_redivergences": 1}
        policy.update(spec["policy"])
        experts = [{"id": e, "intent": f"{e} view", "independence": {
            "author_isolation": True, "draft_visibility": False,
            "context_exposure": False, "model_diversity": True}}
            for e in EXPERTS]
        contract = {
            "schema_version": 1, "decision_id": DECISION,
            "topic": {"question": "progress visibility vs alert noise",
                      "default_plan": "per-event notify baseline",
                      "known_evidence": [],
                      "hypotheses": ["digest reduces noise"],
                      "hard_constraints": ["no missed severity escalation"],
                      "out_of_scope": ["implementation"]},
            "baseline": "@baseline", "evidence_root": str(self.evidence),
            "acceptance": "@acceptance",
            "criteria": ["miss count", "volume", "complexity"],
            "decider": {"actor": "operator-1", "authority_ref": "@authority"},
            "deliverable": spec["deliverable"], "experts": experts,
            "repository": {"root": str(self.repo), "worktree": str(self.repo),
                           "branch": "main", "base_commit": "a" * 40},
            "scope": {"read_roots": [str(self.evidence), str(self.repo)],
                      "write_roots": [str(self.evidence)],
                      "exclude_paths": [], "operations": ["read", "record"]},
            "policy": policy}
        contract_target = (self.workspace if spec["contract_outside"]
                           else self.evidence) / "contract.json"
        if spec["contract_outside"]:
            contract_target.parent.mkdir(parents=True, exist_ok=True)
        contract_target.write_bytes(canonical(self._resolve(contract)) + b"\n")
        self.refs["contract"] = file_ref(contract_target)
        reads = {}
        for role, actor, mats in (
                ("operator", "operator-1", [materials["skill"],
                                            materials["discussion"]]),
                ("coordinator", "coord-1", list(materials.values()))):
            reads[role] = self._put(f"reads/{role}.json",
                                    {"actor": actor, "materials": mats,
                                     "source_records": ["@raw"]})
        self.binding = {
            "schema_version": 1, "adapter": "council-v1",
            "contract": self.refs["contract"],
            "checker": file_ref(Path(council.__file__).resolve()),
            "materials": materials, "reads": reads}
        self.context = {"schema_version": 1,
                        "observation": {"roots": [str(self.evidence),
                                                  str(self.workspace)]},
                        "workspace": {"path": str(self.workspace)},
                        "operator": "operator-1", "coordinator": "coord-1",
                        "domain_binding": self.binding}
        self.source_ref = self._put("source.json", self.source_record())

    def source_record(self):
        """The unresolved source template; _put resolves the @refs."""
        spec = self.spec
        snaps = spec.get("source_snaps", spec["snap_order"])
        props = spec.get("source_props", spec["prop_order"])
        redics = spec.get("source_redics", list(spec["redics"]))
        source = {
            "schema_version": 1, "adapter": "council-v1",
            "decision_id": DECISION,
            "contract_sha256": self.binding["contract"]["sha256"],
            "observed_at": now(), "terminal": spec["terminal"],
            "deliverable": spec["deliverable"],
            "snapshots": [f"@{n}" for n in snaps],
            "proposals": [f"@{n}" for n in props],
            "redivergences": [f"@{n}" for n in redics],
            "usage": {"expert_net_tokens": {"A": 21400, "B": 20800,
                                            "C": 19100, "D": 17300},
                      "system_total_tokens": {"coordinator": 52300,
                                              "ledger_total": 130900},
                      "unknown": []},
            "decision_record": "@decision" if spec["decision"] else None,
            "open_points": ["@open1"] if spec["opens"] else [],
            "milestone_history": spec["milestones"],
            "signoff_validity": spec["signoff_validity"],
            "checkpoint_projection": spec["projection"],
            "counts": {"round_trips": len(snaps),
                       "active_redivergences": sum(
                           spec["redics"][n]["consumed"] for n in redics)},
            "prior_source": "@prior" if spec["prior"] else None}
        if spec["unreviewed"] is not None:
            source["unreviewed_versions"] = spec["unreviewed"]
        return source

    def check(self):
        return council.check(self.binding, self.context, self.source_ref)


class CouncilTests(unittest.TestCase):
    def case(self, scenario="decided", **policy):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        return CouncilCase(scenario, tmp.name, **policy)

    def assert_code(self, case, code):
        with self.assertRaisesRegex(ValueError, code):
            case.check()

    # -- positive replays ---------------------------------------------------

    def test_decided_replay_and_determinism(self):
        case = self.case()
        first = case.check()
        self.assertTrue(first["check"]["consistent"])
        self.assertFalse(first["grants_authority"])
        self.assertEqual(first["terminal"], "decided")
        self.assertEqual(first["checkpoint_projection"]["decision"], "complete")
        self.assertEqual(set(first["checkpoint_projection"]),
                         {"requirements", "paths", "barriers", "decision",
                          "next_action"})
        self.assertEqual(canonical(first), canonical(case.check()))
        met = {r["id"]: r["status"] for r in
               first["checkpoint_projection"]["requirements"]}
        self.assertTrue(all(v == "met" for v in met.values()))

    def test_three_non_decided_terminals(self):
        insufficient = self.case("insufficient").check()
        self.assertEqual(insufficient["terminal"], "insufficient-evidence")
        self.assertEqual(insufficient["checkpoint_projection"]["decision"],
                         "wait")
        escalate = self.case("escalate").check()
        self.assertEqual(escalate["terminal"], "escalate-value-choice")
        self.assertEqual(escalate["checkpoint_projection"]["decision"],
                         "blocked")
        stopped = self.case("stopped").check()
        self.assertEqual(stopped["terminal"], "stopped-budget")
        self.assertEqual(stopped["checkpoint_projection"]["decision"],
                         "blocked")

    # -- in-progress (terminal: null) sources -------------------------------

    def test_inprogress_continue_and_wait_replays(self):
        for scenario, decision in (("inprogress", "continue"),
                                   ("inprogress-wait", "wait")):
            with self.subTest(scenario=scenario):
                receipt = self.case(scenario).check()
                self.assertIsNone(receipt["terminal"])
                self.assertIsNone(receipt["decision_record"])
                self.assertEqual(receipt["checkpoint_projection"]["decision"],
                                 decision)
                self.assertFalse(receipt["grants_authority"])

    def test_inprogress_rejects_decision_record(self):
        case = self.case("decided")
        src = council.parse(council.pinned(case.source_ref))
        src["terminal"] = None
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_in_progress_decision_record")

    def test_inprogress_rejects_complete_and_blocked_projections(self):
        complete = self.case("decided")
        src = council.parse(council.pinned(complete.source_ref))
        src["terminal"] = None
        src["decision_record"] = None
        complete.source_ref = complete._put("source.json", src)
        self.assert_code(complete, "council_in_progress_projection")

        blocked = self.case("escalate")
        src = council.parse(council.pinned(blocked.source_ref))
        src["terminal"] = None
        src["decision_record"] = None
        blocked.source_ref = blocked._put("source.json", src)
        self.assert_code(blocked, "council_in_progress_projection")

    def test_inprogress_record_deliverable_also_rejects_complete(self):
        case = self.case("decided")
        contract = council.parse(council.pinned(case.refs["contract"]))
        contract["deliverable"] = "record"
        case.evidence.joinpath("contract.json").write_bytes(
            canonical(contract) + b"\n")
        case.refs["contract"] = file_ref(case.evidence / "contract.json")
        case.binding["contract"] = case.refs["contract"]
        case.context["domain_binding"] = case.binding
        src = council.parse(council.pinned(case.source_ref))
        src["contract_sha256"] = case.refs["contract"]["sha256"]
        src["deliverable"] = "record"
        src["terminal"] = None
        src["decision_record"] = None
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_in_progress_projection")

    def test_unknown_terminal_value_rejected(self):
        case = self.case("inprogress")
        src = council.parse(council.pinned(case.source_ref))
        src["terminal"] = "paused"
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_source_binding_mismatch")

    def test_empty_proposals_only_allowed_in_progress(self):
        case = self.case("inprogress")
        src = council.parse(council.pinned(case.source_ref))
        src["proposals"] = []
        src["signoff_validity"] = []
        src["redivergences"] = []
        src["counts"]["active_redivergences"] = 0
        case.source_ref = case._put("source.json", src)
        self.assertTrue(case.check()["check"]["consistent"])

        terminal = self.case("decided")
        src = council.parse(council.pinned(terminal.source_ref))
        src["proposals"] = []
        terminal.source_ref = terminal._put("source.json", src)
        self.assert_code(terminal, "council_proposals_required")

    def test_materials_pin_the_four_real_repository_files(self):
        case = self.case()
        root = Path(council.__file__).resolve().parents[1]
        base = root / "swarm/skills/swarm-orchestration"
        materials = {key: file_ref(base / name)
                     for key, name in MATERIAL_FILES.items()}
        for key, ref in materials.items():
            self.assertEqual(ref["path"],
                             str(base / MATERIAL_FILES[key]))
        case.context["workspace"]["path"] = str(root)
        case.binding["materials"] = materials
        for role, keys in (("operator", ("skill", "discussion")),
                           ("coordinator", council.MATERIALS)):
            case.binding["reads"][role] = case._put(
                f"reads/{role}-real.json",
                {"actor": case.context[role],
                 "materials": [materials[key] for key in keys],
                 "source_records": [case.refs["raw"]]})
        case.context["domain_binding"] = case.binding
        self.assertTrue(case.check()["check"]["consistent"])

    def test_main_publishes_receipt(self):
        case = self.case()
        startup = case.evidence / "startup.json"
        startup.write_bytes(canonical(case.context) + b"\n")
        source = case.evidence / "source-run.json"
        source.write_bytes(Path(case.source_ref["path"]).read_bytes())
        out = case.evidence / "receipt.json"
        rc = council.main([
            "--startup", str(startup), "--startup-sha256",
            file_ref(startup)["sha256"], "--source", str(source),
            "--source-sha256", case.source_ref["sha256"],
            "--output", str(out)])
        self.assertEqual(rc, 0)
        self.assertTrue(out.exists())

    # -- binding and contract ----------------------------------------------

    def test_write_scope_escape_rejected(self):
        case = self.case()
        # rewrite contract with write_roots pointing at the repo
        contract = council.parse(council.pinned(case.refs["contract"]))
        contract["scope"]["write_roots"] = [str(case.repo)]
        target = case.evidence / "contract.json"
        target.write_bytes(canonical(contract) + b"\n")
        case.refs["contract"] = file_ref(target)
        case.binding["contract"] = case.refs["contract"]
        case.context["domain_binding"] = case.binding
        src = council.parse(council.pinned(case.source_ref))
        src["contract_sha256"] = case.refs["contract"]["sha256"]
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_write_scope_invalid")

    def test_contract_outside_evidence_root_rejected(self):
        case = self.case()
        case.spec["contract_outside"] = True
        case.materialize()
        self.assert_code(case, "council_contract_outside_evidence_root")

    # -- snapshot chain, isolation and exposure -----------------------------

    def test_blind_stage_shared_unisolated_rejected(self):
        case = self.case()
        case.spec["snaps"]["S1"]["delivery_mode"] = "shared_unisolated"
        case.materialize()
        self.assert_code(case, "council_blind_delivery_unisolated")

    def test_late_stage_shared_unisolated_allowed(self):
        case = self.case()
        case.spec["snaps"]["S3"]["delivery_mode"] = "shared_unisolated"
        case.materialize()
        self.assertTrue(case.check()["check"]["consistent"])

    def test_exposed_participant_cannot_count_as_blind_draft(self):
        case = self.case()
        case.spec["snaps"]["S1"]["participants"][0]["context_exposed"] = True
        case.materialize()
        self.assert_code(case, "council_independent_draft_required")

    def test_exposed_reviewer_breaks_signoff_claim(self):
        case = self.case()
        for row in case.spec["snaps"]["S3"]["participants"]:
            if row["expert"] == "D":
                row["context_exposed"] = True
        case.materialize()
        self.assert_code(case, "council_signoff_validity_mismatch")

    def test_terminal_reuse_across_dispatch_requires_exposure(self):
        case = self.case()
        for row in case.spec["snaps"]["S4"]["participants"]:
            if row["expert"] == "D":
                row["terminal"] = "tA3"  # reuse A's terminal, new dispatch
        case.materialize()
        self.assert_code(case, "council_context_exposure_underreported")

    def test_reviewer_sharing_terminal_rejected(self):
        case = self.case()
        rows = case.spec["snaps"]["S3"]["participants"]
        rows[1]["terminal"] = rows[0]["terminal"]
        case.materialize()
        self.assert_code(case, "council_context_exposure_underreported")

    def test_blind_input_leak_rejected(self):
        case = self.case()
        case.spec["snaps"]["S1"]["participants"][0]["visible_inputs"] = ["@b1"]
        case.materialize()
        self.assert_code(case, "council_blind_input_leak")

    def test_isolated_file_shared_dirs_rejected(self):
        case = self.case()
        case.spec["snaps"]["S1"]["delivery_mode"] = "isolated_file"
        case.materialize()
        self.assert_code(case, "council_isolated_file_not_private")

    def test_duplicate_draft_reply_rejected(self):
        case = self.case()
        case.spec["snaps"]["S2"]["records"]["blind_drafts"].append("@a1")
        case.materialize()
        self.assert_code(case, "council_duplicate_draft")

    def test_no_increment_next_action_rejected(self):
        case = self.case()
        case.spec["snaps"]["S4"]["next_action"]["expected_change"] = ""
        case.materialize()
        self.assert_code(case, "council_next_action_invalid")

    def test_evidence_outside_root_rejected(self):
        case = self.case()
        case.spec["snaps"]["S1"]["records"]["open_points"] = ["@escape"]
        case.spec["outside"]["escape"] = {"kind": "open-point"}
        case.materialize()
        self.assert_code(case, "council_evidence_outside_root")

    # -- proposals, reviews, redivergences -------------------------------

    def test_author_self_review_rejected(self):
        case = self.case()
        case.spec["snaps"]["S5"]["participants"].append(
            participant("A", "tA4", "sA4", "dA7"))
        case.spec["proposals"]["AB3"]["reviews"].append(
            {"reviewer": "A", "proposal_id": "AB3", "version": 3,
             "snapshot_sha256": "@hash:S5", "verdict": "approved",
             "findings": [], "reviewed_at": "2027-01-04T09:45:00+00:00"})
        case.materialize()
        self.assert_code(case, "council_author_self_review")

    def test_reviewer_not_participant_rejected(self):
        case = self.case()
        case.spec["reviews"]["ab1d"] = review(
            "D", "AB1", 1, "@hash:S2", "approved", [],
            "2027-01-03T11:00:00+00:00")
        case.spec["proposals"]["AB1"]["reviews"].append("@ab1d")
        case.materialize()
        self.assert_code(case, "council_reviewer_not_participant")

    def test_forged_review_snapshot_rejected(self):
        case = self.case()
        case.spec["reviews"]["ab2c"]["snapshot_sha256"] = "0" * 64
        case.materialize()
        self.assert_code(case, "council_review_snapshot_mismatch")

    def test_cross_version_review_rejected(self):
        case = self.case()
        case.spec["reviews"]["ab2c"]["version"] = 1
        case.materialize()
        self.assert_code(case, "council_review_version_mismatch")

    def test_duplicate_review_rejected(self):
        case = self.case()
        case.spec["reviews"]["ab2c2"] = dict(case.spec["reviews"]["ab2c"])
        case.spec["proposals"]["AB2"]["reviews"].append("@ab2c2")
        case.materialize()
        self.assert_code(case, "council_duplicate_review")

    def test_redivergence_budget_exceeded_rejected(self):
        case = self.case()
        case.spec["redics"]["RD2"] = {
            "schema_version": 1, "id": "RD2", "seq": 5, "consumed": 1,
            "max_active_redivergences": 1, "scope": ["AB3"], "proposer": "D",
            "falsifiable_check": "second divergence attempt",
            "invalidated_signoffs": []}
        case.materialize()
        self.assert_code(case, "council_redivergence_budget_exceeded")

    def test_signoff_validity_tamper_rejected(self):
        case = self.case()
        case.spec["signoff_validity"][1]["valid_for_current"] = True
        case.materialize()
        self.assert_code(case, "council_signoff_validity_mismatch")

    def test_unreviewed_revision_selected_rejected(self):
        case = self.case()
        case.spec["selected"] = {"proposal_id": "AB2", "version": 2}
        case.materialize()
        self.assert_code(case, "council_unreviewed_revision_selected")

    def test_missing_milestone_evidence_rejected(self):
        case = self.case()
        del case.spec["milestones"]["final_ballot"]
        case.materialize()
        self.assert_code(case, "council_milestone_evidence_mismatch")

    def test_terminal_projection_mismatch_rejected(self):
        case = self.case("insufficient")
        case.spec["terminal"] = "decided"
        case.spec["selected"] = {"proposal_id": "AB3", "version": 3}
        case.materialize()
        self.assert_code(case, "council_decided_requires_complete_projection")

    # -- usage and budget ---------------------------------------------------

    def test_usage_missing_must_be_unknown(self):
        case = self.case()
        src = council.parse(council.pinned(case.source_ref))
        del src["usage"]["expert_net_tokens"]["D"]
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_usage_unknown_unrecorded")
        src["usage"]["unknown"] = ["expert_net_tokens.D.tail"]
        case.source_ref = case._put("source.json", src)
        self.assertTrue(case.check()["check"]["consistent"])

    def test_budget_stop_requires_evidence(self):
        case = self.case("stopped", expert_net_token_budget=None,
                         system_total_token_budget=None)
        # deadline still in the future and no budget exceeded -> reject
        contract = council.parse(council.pinned(case.refs["contract"]))
        contract["policy"]["deadline"] = "2999-01-01T00:00:00+00:00"
        case.evidence.joinpath("contract.json").write_bytes(
            canonical(contract) + b"\n")
        case.refs["contract"] = file_ref(case.evidence / "contract.json")
        case.binding["contract"] = case.refs["contract"]
        src = council.parse(council.pinned(case.source_ref))
        src["contract_sha256"] = case.refs["contract"]["sha256"]
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_budget_stop_unsubstantiated")

    def test_unknown_field_fails_closed(self):
        case = self.case()
        src = council.parse(council.pinned(case.source_ref))
        src["extra"] = True
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_source_invalid")

    # -- milestone r1 additions ----------------------------------------------

    def _isolated_case(self, readable):
        case = self.case()
        case.spec["snaps"]["S1"]["delivery_mode"] = "isolated_file"
        case.spec["draft_subdir"] = {"a1": "A", "b1": "B", "c1": "C",
                                     "d1": "D"}
        case.materialize()
        for expert in ("A", "B", "C", "D"):
            directory = case.evidence / "drafts" / expert
            os.chmod(directory, 0o700 if readable else 0o755)
            for item in directory.iterdir():
                os.chmod(item, 0o600 if readable else 0o644)
        return case

    def test_isolated_file_private_perms_pass(self):
        case = self._isolated_case(readable=True)
        self.assertTrue(case.check()["check"]["consistent"])

    def test_isolated_file_shared_readable_rejected(self):
        case = self._isolated_case(readable=False)
        self.assert_code(case, "council_isolated_file_not_private")

    def test_duplicate_idea_id_rejected(self):
        case = self.case()
        case.spec["drafts"]["a1dup"] = draft("B", "A1", "duplicate idea id")
        case.spec["snaps"]["S2"]["records"]["blind_drafts"].append("@a1dup")
        case.materialize()
        self.assert_code(case, "council_duplicate_idea")

    def test_stale_reviewer_session_rejected(self):
        case = self.case()
        for row in case.spec["snaps"]["S5"]["participants"]:
            if row["expert"] == "D":
                # same (terminal, session, dispatch) context as S3: no exposure
                # required, but the session is not fresh for an independent signoff
                row["terminal"], row["session"], row["dispatch"] = \
                    "tD2", "sD2", "dD3"
        case.materialize()
        self.assert_code(case, "council_signoff_validity_mismatch")

    def test_counts_mismatch_rejected(self):
        case = self.case()
        src = council.parse(council.pinned(case.source_ref))
        src["counts"]["round_trips"] = 4
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_counts_invalid")

    def _prior(self, expert_tokens=None, **overrides):
        record = {"schema_version": 1, "adapter": "council-v1",
                  "decision_id": DECISION,
                  "usage": {"expert_net_tokens": expert_tokens or {
                      "A": 20000, "B": 20000, "C": 18000, "D": 16000},
                      "system_total_tokens": {"coordinator": 40000,
                                              "ledger_total": 100000},
                      "unknown": []},
                  "counts": {"round_trips": 3, "active_redivergences": 0},
                  "milestone_history": {
                      "blind_drafts": {"met_at_seq": 1, "evidence": "@S1"},
                      "aggregation": {"met_at_seq": 2, "evidence": "@S2"}}}
        record.update(overrides)
        return record

    def test_prior_source_continue_passes(self):
        case = self.case()
        case.spec["prior"] = self._prior()
        case.materialize()
        self.assertTrue(case.check()["check"]["consistent"])

    def test_prior_source_budget_reset_rejected(self):
        case = self.case()
        case.spec["prior"] = self._prior(
            expert_tokens={"A": 30000, "B": 20000, "C": 18000, "D": 16000})
        case.materialize()
        self.assert_code(case, "council_budget_reset")

    def test_ledger_below_expert_sum_rejected(self):
        case = self.case()
        src = council.parse(council.pinned(case.source_ref))
        src["usage"]["system_total_tokens"]["ledger_total"] = 1000
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_budget_reset")

    def test_zero_active_expert_rejected(self):
        case = self.case()
        src = council.parse(council.pinned(case.source_ref))
        src["usage"]["expert_net_tokens"]["D"] = 0
        case.source_ref = case._put("source.json", src)
        self.assert_code(case, "council_budget_reset")
        src["usage"]["unknown"] = ["expert_net_tokens.D.idle"]
        case.source_ref = case._put("source.json", src)
        self.assertTrue(case.check()["check"]["consistent"])

    def test_spec_redivergence_cap_rejected(self):
        case = self.case(spec="quick")
        self.assert_code(case, "council_policy_invalid")


if __name__ == "__main__":
    unittest.main()
